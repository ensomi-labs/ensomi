import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import {
  DagScheduler,
  type JournalEntry,
  KernelError,
  type SignalTrigger,
  buildRangeReadStamp,
  collectKeptRegions,
  createKernelSession,
  entityId,
  extractRecentEdits,
  foldKernelJournal,
  isStampStale,
  rangeUs,
  resolveBarSnap,
  resolveSemanticBarSnaps,
  sampleIndex,
  sampleToUs,
  us,
  usToNearestSample,
} from "../src/index.ts";

const makeAudio = (audioHash = "song", durationUs = 1_000_000, sampleRateHz = 48_000) => ({
  audioHash,
  sampleRateHz,
  sampleCount: sampleIndex(Math.round((durationUs / 1_000_000) * sampleRateHz)),
  durationUs: us(durationUs),
});

describe("Ensomi v2 4-Pillar Calculation Kernel (Stage 1)", () => {
  it("round-trips sampleToUs and usToNearestSample to the exact sample across 4 hours at 44.1, 48, and 96 kHz", () => {
    for (const rate of [44_100, 48_000, 96_000]) {
      for (const base of [0, 1, 2, 44_099, 48_001, 123_456_789, rate * 3600 * 4, rate * 3600 * 4 + 137]) {
        const tUs = sampleToUs(base, rate);
        assert.equal(usToNearestSample(tUs, rate), base, `1-sample roundtrip failed at ${rate}Hz sample ${base}`);
      }
    }
  });

  it("enforces decoupled layer revisions, alien-signals memoization, parameter-free ConstraintIR, and Sound field clearing without SoundClass", () => {
    const s = createKernelSession({ audio: makeAudio("decoupled", 10_000_000) });
    assert.deepEqual(s.getState().layerRevisions, { sounds: 0, segmentation: 0, pulse: 0, offers: 0 });
    assert.equal("soundClasses" in s.getState(), false);
    assert.equal("placeSoundClass" in s, false);
    assert.equal("snapBeat" in s, false);

    // Prime reactive signals
    s.compileConstraints();
    s.offerStates();
    s.proposalStates();
    const baseStats = { ...s.computeStats };

    // 1. Segmentation edits ONLY increment segmentation revision
    const split = s.placeBoundary({ atUs: us(4_000_000) });
    s.setRegime({ segmentId: split.leftSegmentId, regime: "free", kinematics: "rubato" });
    s.setRegime({ segmentId: split.rightSegmentId, regime: "break", kinematics: "unknown" });
    const freeSpan = s.free({ kind: "span", startUs: us(500_000), endUs: us(1_500_000) });

    assert.deepEqual(s.getState().layerRevisions, { sounds: 0, segmentation: 4, pulse: 0, offers: 0 });
    assert.deepEqual(s.getState().segments.map((g) => [g.startUs, g.endUs]), [[0, 4_000_000], [4_000_000, 10_000_000]]);

    // offerStates and proposalStates have 0 entries -> untouched and memoized!
    s.offerStates();
    s.proposalStates();
    assert.equal(s.computeStats.offerStates - baseStats.offerStates, 0);

    // 2. Sounds edits ONLY increment sounds revision + support null-clearing optional fields cleanly
    const snd = s.placeSound({
      startUs: us(1_000_000),
      endUs: us(1_200_000),
      characteristics: { pitchHz: 440, brightness: 0.7 },
      voiceGroupId: "lead_synth",
      intent: "clamp",
      facetIntents: { voice: "clamp" },
    });
    assert.equal(s.getState().sounds.get(snd.id)?.voiceGroupId, "lead_synth");
    assert.equal(s.compileConstraints().some((c) => c.sourceId === snd.id && c.form === "clamp" && c.variable === "level" && c.value === "lead_synth"), true);

    s.commitCustomUserDelta({
      label: "clearSoundMetadata",
      prereqIds: [snd.id],
      delta: {
        ops: [{
          kind: "upsert_sound",
          id: snd.id,
          startUs: us(1_000_000),
          endUs: us(1_200_000),
          endKind: "estimated",
          anchors: [{ role: "transient_attack", atUs: us(1_000_000) }],
          characteristics: null,
          voiceGroupId: null,
        }],
      },
    });
    assert.equal(s.getState().sounds.get(snd.id)?.characteristics, undefined);
    assert.equal(s.getState().sounds.get(snd.id)?.voiceGroupId, undefined);
    assert.equal(s.compileConstraints().some((c) => c.sourceId === snd.id && c.form === "clamp" && c.variable === "level" && c.value === "voice"), true);
    assert.deepEqual(s.getState().layerRevisions, { sounds: 2, segmentation: 4, pulse: 0, offers: 0 });

    // 3. Pulse edits ONLY increment pulse revision
    const bTap = s.placeBeat({ atUs: us(1_000_000), intent: "observe" });
    const bClamp = s.placeBeat({ atUs: us(2_000_000) });
    const ub = s.placeUnbeat({ atUs: us(2_500_000) });
    assert.deepEqual(s.getState().layerRevisions, { sounds: 2, segmentation: 4, pulse: 3, offers: 0 });

    const ir = s.compileConstraints();
    const prevConstraintComputes = s.computeStats.constraints;
    for (const item of ir) {
      assert.equal("sigmaUs" in item, false, "ConstraintIR must contain zero sigmaUs constants");
    }
    assert.ok(ir.some((c) => c.form === "observe" && c.variable === "period" && c.value === "free" && c.sourceId === split.leftSegmentId));
    assert.ok(ir.some((c) => c.form === "observe" && c.variable === "period" && c.value === "free" && c.sourceId === freeSpan.id));
    assert.ok(ir.some((c) => c.form === "forbid" && c.variable === "pulse_exists" && c.sourceId === split.rightSegmentId));
    assert.ok(ir.some((c) => c.form === "forbid" && c.variable === "pulse_exists" && c.sourceId === ub.id));
    assert.ok(ir.some((c) => c.form === "observe" && c.variable === "offset" && c.sourceId === bTap.id));
    assert.ok(ir.some((c) => c.form === "clamp" && c.variable === "offset" && c.sourceId === bClamp.id));

    // 4. Publishing/rejecting offers ONLY increments offers revision and NEVER recomputes compileConstraints!
    const { stamp } = s.withReadTracking((r) => r.beat(bTap.id));
    const [o1] = s.publishOffers([{
      scope: { kind: "span", range: rangeUs(900_000, 1_100_000) },
      delta: { ops: [{ kind: "upsert_beat", id: bTap.id, atUs: us(1_010_000) }] },
      readStamp: stamp,
    }]);
    assert.deepEqual(s.getState().layerRevisions, { sounds: 2, segmentation: 4, pulse: 3, offers: 1 });
    s.compileConstraints();
    assert.equal(s.computeStats.constraints, prevConstraintComputes);

    s.rejectOffer(o1!.id);
    assert.deepEqual(s.getState().layerRevisions, { sounds: 2, segmentation: 4, pulse: 3, offers: 2 });
  });

  it("distinguishes observe vs clamp, surfaces requires_challenge in actionableOffers, and forbids clamp escalation", () => {
    const s = createKernelSession({ audio: makeAudio("intents", 2_000_000) });
    const split = s.placeBoundary({ atUs: us(1_200_000) });
    s.keep({ kind: "segment", segmentId: split.rightSegmentId });

    const bObserve = s.placeBeat({ atUs: us(250_000), intent: "observe" });
    const bClamp = s.placeBeat({ atUs: us(500_000), intent: "clamp" });
    const snd = s.placeSound({ startUs: us(700_000), endUs: us(900_000), endKind: "estimated", intent: "clamp" });
    s.setIntent({ kind: "sound", id: snd.id, facet: "voice", intent: "clamp" });

    const { stamp: stampObs } = s.withReadTracking((r) => r.beat(bObserve.id));
    const { stamp: stampClamp } = s.withReadTracking((r) => r.beat(bClamp.id));
    const { stamp: stampSnd } = s.withReadTracking((r) => r.sound(snd.id));
    const { stamp: stampSeg } = s.withReadTracking((r) => r.segment(split.rightSegmentId));

    const offers = s.publishOffers([
      {
        id: entityId("offer", "o_soft"),
        scope: { kind: "span", range: rangeUs(200_000, 300_000) },
        readStamp: stampObs,
        delta: { ops: [{ kind: "upsert_beat", id: bObserve.id, atUs: us(262_000) }] },
      },
      {
        id: entityId("offer", "o_clamp_ch"),
        scope: { kind: "span", range: rangeUs(450_000, 550_000) },
        readStamp: stampClamp,
        challenges: [{ kind: "override_clamp", entityId: bClamp.id, reason: "Grid alignment" }],
        delta: { ops: [{ kind: "upsert_beat", id: bClamp.id, atUs: us(515_000) }] },
      },
      {
        id: entityId("offer", "o_clamp_unch"),
        scope: { kind: "span", range: rangeUs(450_000, 550_000) },
        readStamp: stampClamp,
        delta: { ops: [{ kind: "upsert_beat", id: bClamp.id, atUs: us(525_000) }] },
      },
      {
        id: entityId("offer", "o_keep_blocked"),
        scope: { kind: "segment", range: rangeUs(1_200_000, 2_000_000) },
        readStamp: stampSeg,
        delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "b_in_keep"), atUs: us(1_500_000) }] },
      },
      {
        id: entityId("offer", "o_keep_reopen"),
        scope: { kind: "segment", range: rangeUs(1_200_000, 2_000_000) },
        readStamp: stampSeg,
        challenges: [{ kind: "reopen_keep", entityId: split.rightSegmentId }],
        delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "b_reopen"), atUs: us(1_600_000) }] },
      },
      {
        id: entityId("offer", "o_escalate"),
        scope: { kind: "span", range: rangeUs(200_000, 300_000) },
        readStamp: stampObs,
        delta: { ops: [{ kind: "upsert_beat", id: bObserve.id, atUs: us(265_000), intent: "clamp" }] },
      },
      {
        id: entityId("offer", "o_snd_span"),
        scope: { kind: "span", range: rangeUs(700_000, 900_000) },
        readStamp: stampSnd,
        delta: {
          ops: [{
            kind: "upsert_sound",
            id: snd.id,
            startUs: us(700_000),
            endUs: us(850_000),
            endKind: "observed",
            anchors: [{ role: "transient_attack", atUs: us(700_000) }],
          }],
        },
      },
    ]);

    const states = s.offerStates();
    assert.equal(states.get(offers[0]!.id)?.status, "ready");
    assert.equal(states.get(offers[1]!.id)?.status, "requires_challenge");
    assert.equal(states.get(offers[1]!.id)?.requiresChallengeConfirm, true);
    assert.equal(states.get(offers[2]!.id)?.status, "blocked_by_clamp");
    assert.equal(states.get(offers[3]!.id)?.status, "blocked_by_keep");
    assert.equal(states.get(offers[4]!.id)?.status, "requires_challenge");
    assert.equal(states.get(offers[5]!.id)?.status, "invalid");
    assert.equal(states.get(offers[6]!.id)?.status, "ready");

    assert.deepEqual(s.actionableOffers().map((x) => x.offerId), ["o_soft", "o_clamp_ch", "o_keep_reopen", "o_snd_span"]);
    assert.throws(() => s.acceptOffer(offers[5]!.id), (e: unknown) => e instanceof KernelError && e.code === "INVALID_OPERATION");

    const softPreview = s.previewOffer(offers[0]!.id);
    assert.deepEqual(softPreview.targetOfferIds, [offers[0]!.id]);
    assert.deepEqual(softPreview.touchedObserveIds, [bObserve.id]);
    s.acceptOffer(offers[0]!.id);

    assert.throws(() => s.acceptOffer(offers[1]!.id), (e: unknown) => e instanceof KernelError && e.code === "PROTECTED_CLAMP");
    assert.throws(() => s.acceptOffer(offers[4]!.id), (e: unknown) => e instanceof KernelError && e.code === "PROTECTED_KEEP");

    s.acceptOffer(offers[1]!.id, [{ kind: "override_clamp", entityId: bClamp.id }]);
    s.acceptOffer(offers[4]!.id, [{ kind: "reopen_keep", entityId: split.rightSegmentId }]);
    assert.equal(s.getState().beats.get(entityId("beat", "b_reopen"))?.intent, undefined);
    assert.equal(s.getState().segments.find((g) => g.id === split.rightSegmentId)?.approval, undefined);
  });

  it("supports multi-phrase OfferProposals with localized buildRangeReadStamp batch subset acceptance without siblings going STALE_OFFER", () => {
    const s = createKernelSession({ audio: makeAudio("multi_phrase", 6_000_000) });
    // Seed existing beats in each phrase
    s.placeBeat({ atUs: us(200_000), intent: "observe" });
    s.placeBeat({ atUs: us(2_200_000), intent: "observe" });
    s.placeBeat({ atUs: us(4_200_000), intent: "observe" });

    const st0 = s.getState();
    const r1 = rangeUs(0, 1_800_000);
    const r2 = rangeUs(2_000_000, 3_800_000);
    const r3 = rangeUs(4_000_000, 5_800_000);

    const stamp1 = buildRangeReadStamp(st0, r1, ["beats", "sounds"]);
    const stamp2 = buildRangeReadStamp(st0, r2, ["beats", "sounds"]);
    const stamp3 = buildRangeReadStamp(st0, r3, ["beats", "sounds"]);

    const prop = s.publishProposal({
      id: entityId("offer_proposal", "prop_phrases"),
      lane: "heavy_recompute",
      scope: { kind: "song", range: rangeUs(0, 6_000_000) },
      summary: "3-phrase beat fill",
      groups: [
        {
          id: entityId("offer_group", "grp_p1"),
          kind: "phrase",
          label: "Phrase 1",
          scope: { kind: "span", range: r1 },
          offers: [
            { id: entityId("offer", "p1_a"), readStamp: stamp1, delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "b_p1_a"), atUs: us(600_000) }] } },
            { id: entityId("offer", "p1_b"), readStamp: stamp1, delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "b_p1_b"), atUs: us(1_000_000) }] } },
          ],
        },
        {
          id: entityId("offer_group", "grp_p2"),
          kind: "phrase",
          label: "Phrase 2",
          scope: { kind: "span", range: r2 },
          offers: [
            { id: entityId("offer", "p2_a"), readStamp: stamp2, delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "b_p2_a"), atUs: us(2_600_000) }] } },
            { id: entityId("offer", "p2_b"), readStamp: stamp2, delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "b_p2_b"), atUs: us(3_000_000) }] } },
          ],
        },
        {
          id: entityId("offer_group", "grp_p3"),
          kind: "phrase",
          label: "Phrase 3",
          scope: { kind: "span", range: r3 },
          offers: [
            { id: entityId("offer", "p3_a"), readStamp: stamp3, delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "b_p3_a"), atUs: us(4_600_000) }] } },
          ],
        },
      ],
    });
    assert.ok(prop !== undefined);

    const evalBefore = s.proposalStates().get(prop.id)!;
    assert.equal(evalBefore.status, "ready");
    assert.equal(evalBefore.canBatchAccept, true);
    assert.equal(evalBefore.partiallyAccepted, false);
    assert.equal(evalBefore.allOfferIds.length, 5);
    assert.equal(s.actionableProposals().length, 1);

    // Accept ONLY Phrase 1's group batch!
    const phrase1Ids = evalBefore.groups[0]!.actionableOfferIds;
    const prevUndoLen = s.getState().undoStack.length;
    const acc1 = s.acceptOffers(phrase1Ids);
    assert.deepEqual(acc1.acceptedOfferIds, ["p1_a", "p1_b"]);
    assert.equal(s.getState().undoStack.length, prevUndoLen + 1, "Batch accept commits 1 atomic TraceTransaction");

    // Sibling phrases 2 & 3 MUST remain ready despite pulse layerRevision advancing!
    const evalMid = s.proposalStates().get(prop.id)!;
    assert.equal(evalMid.partiallyAccepted, true);
    assert.equal(evalMid.status, "ready");
    assert.equal(evalMid.canBatchAccept, true);
    assert.equal(evalMid.groups[0]!.status, "accepted");
    assert.equal(evalMid.groups[1]!.status, "ready");
    assert.equal(evalMid.groups[2]!.status, "ready");
    assert.deepEqual(evalMid.actionableOfferIds, ["p2_a", "p2_b", "p3_a"]);

    // User edits a beat inside Phrase 3 -> Phrase 3 goes stale, while Phrase 2 STILL stays ready!
    const userInP3 = s.placeBeat({ atUs: us(4_500_000) });
    const evalAfterP3Edit = s.proposalStates().get(prop.id)!;
    assert.equal(evalAfterP3Edit.groups[1]!.status, "ready");
    assert.equal(evalAfterP3Edit.groups[2]!.status, "stale");
    assert.deepEqual(evalAfterP3Edit.actionableOfferIds, ["p2_a", "p2_b"]);

    // Retract user edit in Phrase 3 + undo Phrase 1 batch accept -> all 3 phrases return to ready & partiallyAccepted: false!
    s.retract(userInP3.txId);
    assert.equal(s.proposalStates().get(prop.id)!.groups[2]!.status, "ready");
    assert.equal(s.undo().txId, acc1.txId);
    const evalRestored = s.proposalStates().get(prop.id)!;
    assert.equal(evalRestored.partiallyAccepted, false);
    assert.equal(evalRestored.status, "ready");
    assert.deepEqual(evalRestored.actionableOfferIds, ["p1_a", "p1_b", "p2_a", "p2_b", "p3_a"]);
  });

  it("compiles Proposal/Group alternativeGroup conflicts across competing multi-voice Sound proposals while keeping chord voices non-conflicting", () => {
    const s = createKernelSession({ audio: makeAudio("competing_chords", 3_000_000) });

    // Competing multi-voice Sound proposals at exact same [1.0s, 1.4s] timestamp!
    const [propTriad, propDyad] = s.publishProposals([
      {
        id: entityId("offer_proposal", "prop_triad"),
        lane: "micro_assist",
        scope: { kind: "span", range: rangeUs(1_000_000, 1_400_000) },
        alternativeGroup: "chord_at_1s",
        offers: [
          {
            id: entityId("offer", "v_root"),
            delta: { ops: [{ kind: "upsert_sound", id: entityId("sound", "s_root"), startUs: us(1_000_000), endUs: us(1_400_000), endKind: "observed", anchors: [{ role: "transient_attack", atUs: us(1_000_000) }], voiceGroupId: "bass" }] },
          },
          {
            id: entityId("offer", "v_third"),
            delta: { ops: [{ kind: "upsert_sound", id: entityId("sound", "s_third"), startUs: us(1_000_000), endUs: us(1_400_000), endKind: "observed", anchors: [{ role: "transient_attack", atUs: us(1_000_000) }], voiceGroupId: "mid" }] },
          },
          {
            id: entityId("offer", "v_fifth"),
            delta: { ops: [{ kind: "upsert_sound", id: entityId("sound", "s_fifth"), startUs: us(1_000_000), endUs: us(1_400_000), endKind: "observed", anchors: [{ role: "transient_attack", atUs: us(1_000_000) }], voiceGroupId: "lead" }] },
          },
        ],
      },
      {
        id: entityId("offer_proposal", "prop_dyad"),
        lane: "micro_assist",
        scope: { kind: "span", range: rangeUs(1_000_000, 1_400_000) },
        alternativeGroup: "chord_at_1s",
        offers: [
          {
            id: entityId("offer", "w_low"),
            delta: { ops: [{ kind: "upsert_sound", id: entityId("sound", "s_wlow"), startUs: us(1_000_000), endUs: us(1_400_000), endKind: "observed", anchors: [{ role: "transient_attack", atUs: us(1_000_000) }], voiceGroupId: "pad_lo" }] },
          },
          {
            id: entityId("offer", "w_high"),
            delta: { ops: [{ kind: "upsert_sound", id: entityId("sound", "s_whigh"), startUs: us(1_000_000), endUs: us(1_400_000), endKind: "observed", anchors: [{ role: "transient_attack", atUs: us(1_000_000) }], voiceGroupId: "pad_hi" }] },
          },
        ],
      },
    ]);

    // Voices inside propTriad do NOT conflict; each proposal is individually batch-acceptable!
    assert.equal(s.proposalStates().get(propTriad!.id)!.status, "ready");
    assert.equal(s.proposalStates().get(propTriad!.id)!.canBatchAccept, true);
    assert.equal(s.proposalStates().get(propDyad!.id)!.status, "ready");
    assert.equal(s.proposalStates().get(propDyad!.id)!.canBatchAccept, true);

    // Trying to accept voices from BOTH competing proposals together fails with CONFLICTING_OFFERS!
    assert.equal(s.validateOffers([entityId("offer", "v_root"), entityId("offer", "w_low")]).code, "CONFLICTING_OFFERS");
    assert.throws(
      () => s.acceptOffers([entityId("offer", "v_root"), entityId("offer", "w_low")]),
      (e: unknown) => e instanceof KernelError && e.code === "CONFLICTING_OFFERS",
    );

    // Partial voice selection [v_root, v_third] keeps v_fifth ready while invalidating competing propDyad!
    s.acceptOffers([entityId("offer", "v_root"), entityId("offer", "v_third")]);
    assert.equal(s.proposalStates().get(propTriad!.id)!.partiallyAccepted, true);
    assert.equal(s.proposalStates().get(propTriad!.id)!.status, "ready");
    assert.deepEqual(s.proposalStates().get(propTriad!.id)!.actionableOfferIds, ["v_fifth"]);
    assert.equal(s.proposalStates().get(propDyad!.id)!.status, "invalidated");

    // Undo revives competing propDyad cleanly!
    s.undo();
    assert.equal(s.proposalStates().get(propDyad!.id)!.status, "ready");
    assert.equal(s.proposalStates().get(propTriad!.id)!.partiallyAccepted, false);

    // Also verify OfferGroup.alternativeGroup inside a single proposal surfaces status: "needs_selection", actionable: true, canBatchAccept: false!
    const subdivProp = s.publishProposal({
      id: entityId("offer_proposal", "prop_subdiv"),
      scope: { kind: "span", range: rangeUs(2_000_000, 2_800_000) },
      groups: [
        {
          id: entityId("offer_group", "g_binary"),
          alternativeGroup: "subdiv_2s",
          offers: [{ id: entityId("offer", "o_bin_1"), delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "b_bin"), atUs: us(2_400_000) }] } }],
        },
        {
          id: entityId("offer_group", "g_ternary"),
          alternativeGroup: "subdiv_2s",
          offers: [{ id: entityId("offer", "o_ter_1"), delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "b_ter"), atUs: us(2_266_667) }] } }],
        },
      ],
    });
    const subdivEval = s.proposalStates().get(subdivProp!.id)!;
    assert.equal(subdivEval.status, "needs_selection");
    assert.equal(subdivEval.actionable, true);
    assert.equal(subdivEval.canBatchAccept, false);
    assert.equal(subdivEval.groups[0]!.status, "ready");
    assert.equal(subdivEval.groups[0]!.canBatchAccept, true);
  });

  it("supports cross-song non-contiguous propagation with dependsOn boundary prerequisite auto-closure and batch rejection", () => {
    const s = createKernelSession({ audio: makeAudio("propagation_dag", 10_000_000) });
    const rootId = s.getState().segments[0]!.id;
    const { stamp: segStamp } = s.withReadTracking((r) => r.segment(rootId));

    // Boundary prerequisite splits [0, 10s] at 4s and 7s so Chorus 1 [0, 4s] and Chorus 2 [7s, 10s] are distinct segments
    const [segBnd1, segBnd2] = s.publishOffers([
      {
        id: entityId("offer", "bnd_4s"),
        scope: { kind: "song", range: rangeUs(0, 10_000_000) },
        readStamp: segStamp,
        delta: {
          ops: [{
            kind: "place_boundary",
            id: entityId("boundary", "b_cut_4s"),
            atUs: us(4_000_000),
            leftSegmentId: entityId("segment", "seg_chorus1"),
            rightSegmentId: entityId("segment", "seg_tail"),
          }],
        },
      },
      {
        id: entityId("offer", "bnd_7s"),
        scope: { kind: "song", range: rangeUs(0, 10_000_000) },
        dependsOn: [entityId("offer", "bnd_4s")],
        readStamp: { layers: {}, entities: {} },
        delta: {
          ops: [{
            kind: "place_boundary",
            id: entityId("boundary", "b_cut_7s"),
            atUs: us(7_000_000),
            leftSegmentId: entityId("segment", "seg_bridge"),
            rightSegmentId: entityId("segment", "seg_chorus2"),
          }],
        },
      },
    ]);

    const prop = s.publishProposal({
      id: entityId("offer_proposal", "prop_chorus_echo"),
      lane: "heavy_recompute",
      scope: { kind: "song", range: rangeUs(0, 10_000_000) },
      groups: [
        {
          id: entityId("offer_group", "echo_c1"),
          scope: { kind: "segment", range: rangeUs(0, 4_000_000) },
          offers: [{
            id: entityId("offer", "c1_fill"),
            dependsOn: [segBnd1!.id],
            delta: {
              ops: [
                { kind: "update_segment", id: entityId("segment", "seg_chorus1"), kinematics: "steady" },
                { kind: "upsert_beat", id: entityId("beat", "b_c1_1"), atUs: us(1_000_000) },
              ],
            },
          }],
        },
        {
          id: entityId("offer_group", "echo_c2"),
          scope: { kind: "segment", range: rangeUs(7_000_000, 10_000_000) },
          offers: [{
            id: entityId("offer", "c2_fill"),
            dependsOn: [segBnd2!.id],
            delta: {
              ops: [
                { kind: "update_segment", id: entityId("segment", "seg_chorus2"), kinematics: "steady" },
                { kind: "upsert_beat", id: entityId("beat", "b_c2_1"), atUs: us(8_000_000) },
              ],
            },
          }],
        },
      ],
    });

    const preview = s.previewOffers([entityId("offer", "c1_fill"), entityId("offer", "c2_fill")]);
    assert.equal(preview.validation.valid, true);
    assert.deepEqual(preview.targetOfferIds, ["c1_fill", "c2_fill"]);
    assert.deepEqual(preview.includedOfferIds, ["bnd_4s", "c1_fill", "bnd_7s", "c2_fill"]);
    assert.equal(preview.afterSegments.length, 3);

    const acc = s.acceptOffers(s.proposalStates().get(prop!.id)!.actionableOfferIds);
    assert.deepEqual(acc.acceptedOfferIds, ["bnd_4s", "c1_fill", "bnd_7s", "c2_fill"]);
    assert.equal(s.getState().segments.length, 3);
    assert.equal(s.proposalStates().get(prop!.id)!.status, "accepted");

    // Batch rejectOffers marks all targets rejected, cascades invalidations once, and writes 1 reject_offers journal entry
    const [r1, r2, rDep] = s.publishOffers([
      { id: entityId("offer", "rej_1"), readStamp: { layers: {}, entities: {} }, delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "br_1"), atUs: us(5_000_000) }] } },
      { id: entityId("offer", "rej_2"), readStamp: { layers: {}, entities: {} }, delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "br_2"), atUs: us(5_500_000) }] } },
      { id: entityId("offer", "rej_dep"), dependsOn: [entityId("offer", "rej_2")], readStamp: { layers: {}, entities: {} }, delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "br_3"), atUs: us(6_000_000) }] } },
    ]);
    const cursorBeforeRej = s.getJournalCursor();
    s.rejectOffers([r1!.id, r2!.id]);
    assert.equal(s.getState().offers.get(r1!.id)!.status, "rejected");
    assert.equal(s.getState().offers.get(r2!.id)!.status, "rejected");
    assert.equal(s.getState().offers.get(rDep!.id)!.status, "invalidated");
    assert.equal(s.getJournalSlice(cursorBeforeRej).length, 1);
    assert.equal(s.getJournalSlice(cursorBeforeRej)[0]!.kind, "reject_offers");
  });

  it("supports independent Sound start/end bar moves, enforces Sound.anchors bounds law, and unifies 4-kind bar snap", () => {
    const dur = 2_000_000;
    const s = createKernelSession({ audio: makeAudio("bars_and_snap", dur) });
    const observedTriggers: SignalTrigger[] = [];
    const unsubTrig = s.onTrigger((t) => observedTriggers.push(t));

    // 1. Sound.anchors law guard: reject anchor outside [startUs, endUs]
    assert.throws(
      () =>
        s.placeSound({
          startUs: us(200_000),
          endUs: us(400_000),
          anchors: [{ role: "transient_attack", atUs: us(150_000) }],
        }),
      (e: unknown) => e instanceof KernelError && e.code === "OUT_OF_BOUNDS",
    );

    // 2. Independent Sound start bar / end bar moves vs uniform shift
    const snd = s.placeSound({
      startUs: us(200_000),
      endUs: us(600_000),
      endKind: "estimated",
      intent: null,
      anchors: [
        { role: "transient_attack", atUs: us(200_000) },
        { role: "p_center", atUs: us(320_000) },
        { role: "release", atUs: us(600_000) },
      ],
    });

    // Uniform shift (+50ms): shifts all anchors, preserves endKind: "estimated", sets anchor clamp
    s.move({ kind: "sound", id: snd.id, startUs: us(250_000), endUs: us(650_000) });
    let curSnd = s.getState().sounds.get(snd.id)!;
    assert.deepEqual(curSnd.anchors.map((a) => a.atUs), [250_000, 370_000, 650_000]);
    assert.equal(curSnd.endKind, "estimated");
    assert.equal(curSnd.intents?.anchor, "clamp");
    assert.equal(curSnd.intents?.span, undefined);

    // Start-bar-only edit (250ms -> 400ms): moves start-coincident attack to 400k, clamps interior 370k -> 400k, keeps release at 650k
    s.move({ kind: "sound", id: snd.id, startUs: us(400_000) });
    curSnd = s.getState().sounds.get(snd.id)!;
    assert.deepEqual(curSnd.anchors.map((a) => a.atUs), [400_000, 400_000, 650_000]);
    assert.equal(curSnd.endKind, "estimated");

    // End-bar-only edit (650ms -> 520ms): moves end-coincident release to 520k, upgrades endKind to "observed", sets span clamp
    const endMove = s.move({ kind: "sound", id: snd.id, endUs: us(520_000) });
    curSnd = s.getState().sounds.get(snd.id)!;
    assert.deepEqual(curSnd.anchors.map((a) => a.atUs), [400_000, 400_000, 520_000]);
    assert.equal(curSnd.endKind, "observed");
    assert.equal(curSnd.intents?.span, "clamp");
    assert.deepEqual(endMove.trigger?.scope, rangeUs(400_000, 650_000));

    // 3. Unified 4-kind bar snap (`beat`, `boundary`, `sound_start`, `sound_end`)
    // 3a. Beat snap to unpersisted candidate materializes Sound (including atUs === dur!)
    const b1 = s.placeBeat({ atUs: us(980_000) });
    const snapBeat1 = s.snap({
      bar: { kind: "beat", id: b1.id },
      candidate: { role: "p_center", atUs: us(990_000), confidence: 0.95 },
    });
    assert.equal(snapBeat1.snapped, true);
    assert.equal(snapBeat1.createdSound, true);
    assert.ok(snapBeat1.soundId !== undefined && s.getState().sounds.has(snapBeat1.soundId));

    const bEnd = s.placeBeat({ atUs: us(dur - 5_000) });
    const snapBeatEnd = s.snap({
      bar: { kind: "beat", id: bEnd.id },
      candidate: { role: "transient_attack", atUs: us(dur), confidence: 0.9 },
    });
    assert.equal(snapBeatEnd.createdSound, true);
    assert.equal(s.getState().sounds.get(snapBeatEnd.soundId!)!.startUs, dur - 1);
    assert.equal(s.getState().sounds.get(snapBeatEnd.soundId!)!.endUs, dur);

    // 3b. Boundary snap clamps between neighbor segments [leftSeg.startUs + 1, rightSeg.endUs - 1] and creates NO stray Sound!
    const bndLeft = s.placeBoundary({ atUs: us(300_000) });
    const bndMid = s.placeBoundary({ atUs: us(800_000) });
    const soundsBeforeBndSnap = s.getState().sounds.size;
    // Candidate at 200_000 is outside [300_001, 1_999_999] -> resolveBarSnap skips 200_000 and picks 780_000!
    const resBnd = resolveBarSnap(s.getState(), { kind: "boundary", id: bndMid.id }, {
      maxDistanceUs: 1_000_000,
      candidates: [
        { role: "transient_attack", atUs: us(200_000), confidence: 0.99 },
        { role: "harmonic_change", atUs: us(780_000), confidence: 0.85 },
      ],
    });
    assert.equal(resBnd?.atUs, 780_000);
    const snapBnd = s.snap({
      bar: { kind: "boundary", id: bndMid.id },
      candidate: { role: "transient_attack", atUs: us(200_000), confidence: 0.99 },
    });
    assert.equal(snapBnd.atUs, bndLeft.id ? 300_001 : 1);
    assert.equal(snapBnd.createdSound, false);
    assert.equal(s.getState().sounds.size, soundsBeforeBndSnap);

    // 3c. sound_start and sound_end snap exclude own anchors (no self-snap) and move only target bar!
    const refSound = s.placeSound({
      startUs: us(350_000),
      endUs: us(700_000),
      anchors: [
        { role: "transient_attack", atUs: us(350_000) },
        { role: "release", atUs: us(700_000) },
      ],
    });
    assert.throws(
      () => s.snap({ bar: { kind: "sound_end", id: snd.id }, soundId: snd.id }),
      (e: unknown) => e instanceof KernelError && e.code === "INVALID_OPERATION",
    );
    // Proximity snap on snd's sound_start [400k, 520k]: ignores snd's own anchor at 400k (0 distance!) and snaps to refSound's 350k!
    const snapStart = s.snap({ bar: { kind: "sound_start", id: snd.id }, maxDistanceUs: 60_000 });
    assert.equal(snapStart.snapped, true);
    assert.equal(snapStart.atUs, 350_000);
    assert.equal(snapStart.createdSound, false);

    const snapEndBar = s.snap({ bar: { kind: "sound_end", id: snd.id }, maxDistanceUs: 200_000, roles: ["release"] });
    assert.equal(snapEndBar.snapped, true);
    assert.equal(snapEndBar.atUs, 700_000);
    assert.equal(s.getState().sounds.get(snd.id)!.endUs, 700_000);

    // Verify complete SignalTrigger coverage on keep, free, freeRange, setIntent, clearIntent, acceptOffers, rejectOffers
    const keepRes = s.keep({ kind: "span", startUs: us(100_000), endUs: us(250_000) });
    assert.equal(keepRes.trigger.reason, "keep_span");
    const freeRes = s.free({ kind: "span", spanId: keepRes.id });
    assert.equal(freeRes.trigger.reason, "free_span");
    const keep2 = s.keep({ kind: "span", startUs: us(100_000), endUs: us(250_000) });
    const frRes = s.freeRange({ startUs: us(150_000), endUs: us(200_000) });
    assert.equal(frRes.trigger?.reason, "free_range");
    assert.ok(keep2.id);
    assert.equal(s.setIntent({ kind: "beat", id: b1.id, intent: "observe" }).trigger.reason, "set_intent");
    assert.equal(s.clearIntent({ kind: "beat", id: b1.id }).trigger.reason, "clear_intent");

    const [trigOffer1, trigOffer2, trigOfferMicro] = s.publishOffers([
      { id: entityId("offer", "to1"), readStamp: { layers: {}, entities: {} }, delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "bt1"), atUs: us(160_000) }] } },
      { id: entityId("offer", "to2"), readStamp: { layers: {}, entities: {} }, delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "bt2"), atUs: us(180_000) }] } },
      { id: entityId("offer", "to_micro"), lane: "micro_assist", readStamp: { layers: {}, entities: {} }, delta: { ops: [{ kind: "upsert_sound", id: entityId("sound", "s_micro_rej"), startUs: us(190_000), endUs: us(210_000), endKind: "estimated", anchors: [{ role: "transient_attack", atUs: us(190_000) }] }] } },
    ]);
    assert.equal(s.acceptOffers([trigOffer1!.id]).trigger.reason, "accept_offers");
    const rejHeavy = s.rejectOffers([trigOffer2!.id]);
    assert.equal(rejHeavy.trigger.reason, "reject_offers");
    assert.equal(rejHeavy.trigger.lane, "heavy_recompute");
    const rejMicro = s.rejectOffers([trigOfferMicro!.id]);
    assert.equal(rejMicro.trigger.lane, "micro_assist", "rejecting micro_assist offers must emit micro_assist trigger lane");

    // Transitive suppression pruning: if prerequisite o_sup_prereq matches suppressedRejections (bt2 at 180_000), dependent o_sup_dep is cleanly pruned without crashing verifyOfferDag!
    const prunedProps = s.publishProposals([{
      id: entityId("offer_proposal", "prop_sup_chain"),
      scope: { kind: "span", range: rangeUs(170_000, 220_000) },
      offers: [
        { id: entityId("offer", "o_sup_prereq"), delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "bt2"), atUs: us(180_000) }] } },
        { id: entityId("offer", "o_sup_dep"), dependsOn: [entityId("offer", "o_sup_prereq")], delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "bt_dep"), atUs: us(205_000) }] } },
      ],
    }]);
    assert.equal(prunedProps.length, 0);
    assert.ok(observedTriggers.some((t) => t.reason === "accept_offers") && observedTriggers.some((t) => t.reason === "reject_offers"));
    unsubTrig();
  });

  it("extracts counterfactual recentEdits (erasing undone/retracted txs) and tracks narrow kept regions via collectKeptRegions", () => {
    const s = createKernelSession({ audio: makeAudio("edits_and_kept", 10_000_000) });
    const split = s.placeBoundary({ atUs: us(3_000_000) });
    const bKept = s.placeBeat({ atUs: us(1_000_000) });
    s.keep({ kind: "segment", segmentId: split.leftSegmentId });

    // collectKeptRegions records range signatures ONLY over kept [0, 3s], NOT [3s, 10s]!
    const { result: kept, stamp: keptStamp } = s.withReadTracking((r) => collectKeptRegions(r));
    assert.equal(kept.length, 1);
    assert.equal(kept[0]!.sourceId, split.leftSegmentId);
    assert.equal(kept[0]!.beats.length, 1);
    assert.equal(kept[0]!.beats[0]!.id, bKept.id);

    // Editing a beat or sound OUTSIDE kept [0, 3s] does NOT invalidate keptStamp!
    const bOutside = s.placeBeat({ atUs: us(6_000_000), intent: "observe" });
    s.placeSound({ startUs: us(7_000_000), endUs: us(7_500_000) });
    assert.equal(isStampStale(keptStamp, s.getState()), false, "collectKeptRegions stamp must ignore edits outside Kept regions");

    // Editing a beat INSIDE kept [0, 3s] immediately invalidates keptStamp!
    const inKeptMove = s.move({ kind: "beat", id: bKept.id, atUs: us(1_050_000) });
    assert.equal(isStampStale(keptStamp, s.getState()), true);

    // Publish 2 offers: accept one, reject one -> inspect recentEdits!
    const [oAccept, oReject] = s.publishOffers([
      {
        id: entityId("offer", "re_acc"),
        scope: { kind: "span", range: rangeUs(5_900_000, 6_100_000) },
        readStamp: buildRangeReadStamp(s.getState(), rangeUs(5_800_000, 6_200_000), ["beats"]),
        delta: { ops: [{ kind: "upsert_beat", id: bOutside.id, atUs: us(6_025_000) }] },
      },
      {
        id: entityId("offer", "re_rej"),
        scope: { kind: "span", range: rangeUs(8_000_000, 8_500_000) },
        readStamp: { layers: {}, entities: {} },
        delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "b_counterfactual"), atUs: us(8_200_000) }] },
      },
    ]);
    const accRes = s.acceptOffer(oAccept!.id);
    s.rejectOffer(oReject!.id);

    const edits = s.recentEdits();
    const accEdit = edits.find((e) => e.kind === "accept_offers");
    const rejEdit = edits.find((e) => e.kind === "reject_offers");
    assert.ok(accEdit !== undefined && accEdit.kind === "accept_offers");
    assert.deepEqual(accEdit.acceptedOfferIds, ["re_acc"]);
    assert.equal(accEdit.diffs[0]?.kind, "beat");
    if (accEdit.diffs[0]?.kind === "beat") {
      assert.equal(accEdit.diffs[0].before?.atUs, 6_000_000);
      assert.equal(accEdit.diffs[0].after?.atUs, 6_025_000);
    }
    assert.ok(rejEdit !== undefined && rejEdit.kind === "reject_offers");
    assert.equal(rejEdit.rejectedOffers[0]?.id, "re_rej");
    assert.equal(rejEdit.rejectedOffers[0]?.delta.ops.length, 1);

    // Undo acceptOffer + retract inKeptMove -> both disappear from recentEdits, and redo restores accept_offers!
    s.undo();
    s.retract(inKeptMove.txId);
    assert.equal(s.recentEdits().some((e) => e.kind === "accept_offers" && e.txId === accRes.txId), false);
    assert.equal(s.recentEdits().some((e) => e.kind === "user_tx" && e.txId === inKeptMove.txId), false);
    s.redo();
    assert.equal(s.recentEdits().some((e) => e.kind === "accept_offers" && e.txId === accRes.txId), true);
    assert.equal(extractRecentEdits(foldKernelJournal(s.getState().audio, []), s.getState(), 2).length, 2);
  });

  it("runs tempo-free sounds DAG, filters targets, preserves sounds cache across Beat/Boundary edits, busts proposal caches on rejectOffers, and aborts on dispose()", async () => {
    let evidenceRuns = 0;
    let landmarksRuns = 0;
    let soundsRuns = 0;
    let segmentationRuns = 0;
    let progressionRuns = 0;
    let seenReason: string | undefined;
    let seenKeptCount = -1;
    let seenRecentRejectionCount = 0;

    const s = createKernelSession({
      audio: makeAudio("dag_stage1", 60_000_000),
      specialists: {
        evidence: () => {
          evidenceRuns += 1;
          return { audioHash: "dag_stage1", durationUs: us(60_000_000), frameCount: 600 };
        },
        landmarks: ({ reason }) => {
          landmarksRuns += 1;
          seenReason = reason;
          return [{ role: "transient_attack", atUs: us(12_000_000), confidence: 0.99 }];
        },
        sounds: ({ scope, recentEdits }) => {
          soundsRuns += 1;
          seenRecentRejectionCount = recentEdits.filter((e) => e.kind === "reject_offers").length;
          return [{
            summary: `sounds_${soundsRuns}`,
            scope: { kind: "span", range: scope },
            offers: [{
              delta: {
                ops: [{
                  kind: "upsert_sound",
                  id: entityId("sound", `s_guess_${soundsRuns}`),
                  startUs: us(scope.startUs + 100_000),
                  endUs: us(scope.startUs + 300_000),
                  endKind: "estimated",
                  anchors: [{ role: "transient_attack", atUs: us(scope.startUs + 100_000) }],
                }],
              },
            }],
          }];
        },
        segmentation: ({ upstream, kept }) => {
          segmentationRuns += 1;
          assert.ok(upstream.sounds !== undefined, "segmentation must receive upstream tempo-free sounds output");
          seenKeptCount = kept.length;
          return [];
        },
        progression: ({ scope, constraints }) => {
          progressionRuns += 1;
          const clampedCount = constraints.filter((c) => c.form === "clamp").length;
          return [{
            scope: { kind: "span", range: scope },
            offers: [{
              delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", `p_${progressionRuns}`), atUs: us(scope.startUs + 500_000 + clampedCount * 10_000) }] },
            }],
          }];
        },
      },
    });

    const scopeA = rangeUs(10_000_000, 20_000_000);
    const scopeB = rangeUs(30_000_000, 40_000_000);

    // 1. Beat/Boundary hover snap schedules micro_assist with targets: ["landmarks"] -> does NOT run sounds!
    const snapSched = await s.scheduler.schedule({
      lane: "micro_assist",
      scope: scopeA,
      scopeKey: "10-20",
      targets: ["landmarks"],
      reason: "beat_snap_hover",
    });
    assert.equal(evidenceRuns, 1);
    assert.equal(landmarksRuns, 1);
    assert.equal(soundsRuns, 0);
    assert.equal(seenReason, "beat_snap_hover");
    assert.equal(snapSched.outputs.sounds, undefined);

    // 2. Sound click schedules micro_assist (default targets ["evidence", "landmarks", "sounds"]) -> reuses evidence & landmarks, runs sounds!
    const soundClick = await s.scheduler.schedule({ lane: "micro_assist", scope: scopeA, scopeKey: "10-20", reason: "sound_click" });
    assert.equal(evidenceRuns, 1);
    assert.equal(landmarksRuns, 1);
    assert.equal(soundsRuns, 1);
    assert.equal(soundClick.outputs.sounds?.length, 1);

    // 3. Partition [0, 25s] and [25s, 60s], then run heavy_recompute on scopeA [10s, 20s] & scopeB [30s, 40s]!
    s.placeBoundary({ atUs: us(25_000_000) });
    s.keep({ kind: "span", startUs: us(1_000_000), endUs: us(3_000_000) });
    await s.scheduler.schedule({ lane: "heavy_recompute", scope: scopeA, scopeKey: "10-20" });
    await s.scheduler.schedule({ lane: "heavy_recompute", scope: scopeB, scopeKey: "30-40" });
    assert.equal(soundsRuns, 2, "scopeA reused cached sounds; scopeB ran once");
    assert.equal(segmentationRuns, 2);
    assert.equal(progressionRuns, 2);
    assert.equal(seenKeptCount, 1);

    // 4. Beat & Boundary edits inside scopeA [10s, 20s] NEVER invalidate cached tempo-free sounds (or disjoint [30s, 40s])!
    s.placeBeat({ atUs: us(15_000_000) });
    s.placeBoundary({ atUs: us(16_000_000) });
    assert.equal(s.scheduler.hasCachedNode("evidence"), true);
    assert.equal(s.scheduler.hasCachedNode("landmarks", "10-20"), true);
    assert.equal(s.scheduler.hasCachedNode("sounds", "10-20"), true, "Beat/Boundary edits must leave sounds cache warm");
    assert.equal(s.scheduler.hasCachedNode("segmentation", "10-20"), false);
    assert.equal(s.scheduler.hasCachedNode("progression", "10-20"), false);
    assert.equal(s.scheduler.hasCachedNode("segmentation", "30-40"), true, "un-kept boundary split at 16s must NOT invalidate disjoint segmentation cache via ctx.kept");
    assert.equal(s.scheduler.hasCachedNode("progression", "30-40"), true);
    const extraKeep = s.keep({ kind: "span", startUs: us(4_000_000), endUs: us(5_000_000) });
    assert.equal(s.scheduler.hasCachedNode("segmentation", "30-40"), false, "adding a new Keep region must invalidate cached nodes that read ctx.kept");
    s.free({ kind: "span", spanId: extraKeep.id });

    const rerunA = await s.scheduler.schedule({ lane: "heavy_recompute", scope: scopeA, scopeKey: "10-20" });
    assert.equal(soundsRuns, 2, "sounds was NOT re-executed after Beat/Boundary edits");
    assert.equal(progressionRuns, 3);
    const publishedProps = s.publishProposals(rerunA.outputs.progression!, rerunA.readStamp);
    assert.equal(s.proposalStates().get(publishedProps[0]!.id)?.status, "ready");
    assert.equal("offers" in rerunA.readStamp.layers, false, "Offer readStamp must NOT depend on offersRev");

    // 5. Rejecting an offer busts cached proposal nodes (including sounds!) without touching evidence/landmarks!
    const [toRej] = s.publishOffers([{
      id: entityId("offer", "bust_rej"),
      scope: { kind: "span", range: scopeA },
      readStamp: { layers: {}, entities: {} },
      delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "b_rej_x"), atUs: us(14_000_000) }] },
    }]);
    s.rejectOffer(toRej!.id);
    assert.equal(s.scheduler.hasCachedNode("evidence"), true);
    assert.equal(s.scheduler.hasCachedNode("landmarks", "10-20"), true);
    assert.equal(s.scheduler.hasCachedNode("sounds", "10-20"), false, "rejectOffers must invalidate cached sounds node");
    // Meanwhile publishedProps[0] in scopeA stays ready because readStamp has no offersRev!
    assert.equal(s.proposalStates().get(publishedProps[0]!.id)?.status, "ready");

    await s.scheduler.schedule({ lane: "micro_assist", scope: scopeA, scopeKey: "10-20", targets: ["sounds"] });
    assert.equal(soundsRuns, 3);
    assert.equal(seenRecentRejectionCount, 1);

    // 6. Shared in-flight evidence survival + dispose() abort
    let resolveSlowEv!: () => void;
    let abortedInFlight = false;
    const sched2 = new DagScheduler({
      audioHash: "slow",
      getCurrentState: () => s.getState(),
      withReadTracking: (fn) => s.withReadTracking(fn),
      handlers: {
        evidence: ({ signal }) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => { abortedInFlight = true; });
            resolveSlowEv = () => resolve({ audioHash: "slow", durationUs: us(60_000_000), frameCount: 10 });
          }),
      },
    });
    const pHeavy = sched2.schedule({ lane: "heavy_recompute", scope: rangeUs(0, 60_000_000), scopeKey: "g" });
    const pMicro = sched2.schedule({ lane: "micro_assist", scope: scopeA, scopeKey: "m", targets: ["landmarks"] });
    sched2.cancelLane("heavy_recompute", "g");
    assert.equal(abortedInFlight, false);
    sched2.dispose();
    assert.equal(abortedInFlight, true);
    resolveSlowEv();
    const [rH, rM] = await Promise.all([pHeavy, pMicro]);
    assert.equal(rH.cancelled, true);
    assert.equal(rM.cancelled, true);
  });

  it("serializes .jsonl JournalEntry lines (including Proposals & batch reject_offers), hydrates in < 50ms, and preserves ABA revisions", () => {
    const audio = makeAudio("journal_song", 5_000_000);
    const ndjsonLines: string[] = [];
    const s1 = createKernelSession({ audio });
    const unsub = s1.onJournalEntry((entry) => ndjsonLines.push(JSON.stringify(entry)));

    const b1 = s1.placeBeat({ atUs: us(500_000) });
    const b2 = s1.placeBeat({ atUs: us(1_000_000), intent: "observe" });
    s1.move({ kind: "beat", id: b1.id, atUs: us(520_000) });
    const abaMove = s1.move({ kind: "beat", id: b1.id, atUs: us(500_000) });
    const split = s1.placeBoundary({ atUs: us(2_500_000) });

    const stamp = buildRangeReadStamp(s1.getState(), rangeUs(900_000, 1_100_000), ["beats"]);
    const [propA, propB] = s1.publishProposals([
      {
        id: entityId("offer_proposal", "jp_a"),
        scope: { kind: "span", range: rangeUs(900_000, 1_100_000) },
        alternativeGroup: "jp_alt",
        readStamp: stamp,
        offers: [{ id: entityId("offer", "jo_a"), delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "jb_a"), atUs: us(1_050_000) }] } }],
      },
      {
        id: entityId("offer_proposal", "jp_b"),
        scope: { kind: "span", range: rangeUs(900_000, 1_100_000) },
        alternativeGroup: "jp_alt",
        readStamp: stamp,
        offers: [{ id: entityId("offer", "jo_b"), delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "jb_b"), atUs: us(950_000) }] } }],
      },
    ]);
    assert.ok(b2.id);
    s1.acceptOffers(propA!.offerIds);
    assert.equal(s1.proposalStates().get(propB!.id)!.status, "invalidated");

    s1.undo();
    assert.equal(s1.proposalStates().get(propA!.id)!.status, "ready");
    assert.equal(s1.proposalStates().get(propB!.id)!.status, "ready");
    unsub();
    s1.dispose();

    const t0 = performance.now();
    const parsedEntries = ndjsonLines.map((line) => JSON.parse(line) as JournalEntry);
    const s2 = createKernelSession({ audio, journal: parsedEntries });
    const hydrateMs = performance.now() - t0;
    assert.ok(hydrateMs < 50, `Expected journal hydration < 50ms, got ${hydrateMs.toFixed(2)}ms`);

    assert.deepEqual(s2.getState().undoStack, s1.getState().undoStack);
    assert.deepEqual(s2.getState().redoStack, s1.getState().redoStack);
    assert.equal(s2.getState().boundaries.has(split.id), true);
    assert.equal(s2.redo().changed, true);
    assert.equal(s2.proposalStates().get(propA!.id)!.status, "accepted");
    assert.equal(s2.proposalStates().get(propB!.id)!.status, "invalidated");

    const b1RevBeforeRetract = s2.getState().beats.get(b1.id)!.revision;
    s2.retract(abaMove.txId);
    const b1RevAt520 = s2.getState().beats.get(b1.id)!.revision;
    assert.equal(s2.getState().beats.get(b1.id)!.atUs, 520_000);
    assert.ok(b1RevAt520 > b1RevBeforeRetract);
    s2.unretract(abaMove.txId);
    assert.equal(s2.getState().beats.get(b1.id)!.atUs, 500_000);
    assert.ok(s2.getState().beats.get(b1.id)!.revision > b1RevAt520);
  });

  it("sustains < 5ms single-beat move + offerStates + proposalStates + compileConstraints latency on a 10-minute track (1,500 beats, 3,000 sounds, structured proposals)", () => {
    const tenMinUs = 600_000_000;
    const s = createKernelSession({ audio: makeAudio("perf10m", tenMinUs) });

    const draftBeats = Array.from({ length: 1_500 }, (_, i) => ({ atUs: us(i * 400_000) }));
    const draftSounds = Array.from({ length: 3_000 }, (_, i) => ({
      startUs: us(i * 200_000 + 5_000),
      endUs: us(i * 200_000 + 120_000),
    }));
    s.applyDraft({ beats: draftBeats, sounds: draftSounds });

    const allBeats = Array.from(s.getState().beats.values());
    // Publish 5 structured proposals x 4 phrase groups = 20 atomic offers across the 10-minute track
    const proposalDrafts = Array.from({ length: 5 }, (_, pIdx) => ({
      id: entityId("offer_proposal", `perf_prop_${pIdx}`),
      scope: { kind: "song" as const, range: rangeUs(0, tenMinUs) },
      groups: Array.from({ length: 4 }, (_, gIdx) => {
        const idx = pIdx * 4 + gIdx;
        const targetBeat = allBeats[idx * 50]!;
        const r = rangeUs(targetBeat.atUs, targetBeat.atUs + 100_000);
        return {
          id: entityId("offer_group", `perf_grp_${idx}`),
          scope: { kind: "span" as const, range: r },
          offers: [{
            id: entityId("offer", `perf_off_${idx}`),
            readStamp: buildRangeReadStamp(s.getState(), r, ["beats"], [targetBeat.id]),
            delta: { ops: [{ kind: "upsert_beat" as const, id: targetBeat.id, atUs: us(targetBeat.atUs + 5_000) }] },
          }],
        };
      }),
    }));
    s.publishProposals(proposalDrafts);

    const sampleBeat = allBeats[751]!;
    for (let w = 0; w < 5; w++) {
      s.move({ kind: "beat", id: sampleBeat.id, atUs: us(sampleBeat.atUs + (w + 1) * 1_000) });
      s.offerStates();
      s.proposalStates();
      s.compileConstraints();
    }

    const samples: number[] = [];
    for (let iter = 0; iter < 7; iter++) {
      const t0 = performance.now();
      s.move({ kind: "beat", id: sampleBeat.id, atUs: us(sampleBeat.atUs + 10_000 + iter * 1_000) });
      const os = s.offerStates();
      const ps = s.proposalStates();
      const ir = s.compileConstraints();
      samples.push(performance.now() - t0);
      assert.equal(os.size, 20);
      assert.equal(ps.size, 5);
      assert.ok(ir.length >= 1);
    }
    samples.sort((a, b) => a - b);
    const medianMs = samples[Math.floor(samples.length / 2)]!;
    // Shared CI virtual runners are ~3-5x slower than local developer machines; keep strict < 5ms locally.
    const budgetMs = process.env.CI ? 25 : 5;
    assert.ok(medianMs < budgetMs, `Expected < ${budgetMs}ms, got median ${medianMs.toFixed(3)}ms (samples: ${samples.map((x) => x.toFixed(3)).join(", ")})`);
    console.log(`  [perf] 10-min track (1,500 beats, 3,000 sounds, 5 proposals / 20 offers) move + offerStates + proposalStates + compileConstraints: ${medianMs.toFixed(3)} ms`);
  });

  it("provides role-filtered resolveSemanticBarSnaps / session.suggestBarSnaps (<=2 before/after, >=15ms separation) and enforces Sound.anchors hygiene", () => {
    const dur = 3_000_000;
    const s = createKernelSession({ audio: makeAudio("semantic_snaps", dur) });

    // 1. Anchor hygiene in placeSound, applyDraft, move (buildSoundBarEditOp), and commitCustomUserDelta
    s.applyDraft({
      sounds: [
        {
          id: entityId("sound", "s_draft"),
          startUs: us(200_000),
          endUs: us(800_000),
          anchors: [
            { role: "transient_attack", atUs: us(200_000), confidence: 0.6 },
            { role: "transient_attack", atUs: us(200_000), confidence: 0.95 },
            { role: "release", atUs: us(800_000), confidence: 0.8 },
            { role: "release", atUs: us(800_000), confidence: 0.5 },
          ],
        },
      ],
    });
    const draftSnd = s.getState().sounds.get(entityId("sound", "s_draft"))!;
    assert.equal(draftSnd.anchors.length, 2, "applyDraft must deduplicate identical-role anchors at the same timestamp");
    assert.equal(draftSnd.anchors[0]?.confidence, 0.95);
    assert.equal(draftSnd.anchors[1]?.confidence, 0.8);

    const targetSnd = s.placeSound({
      startUs: us(900_000),
      endUs: us(1_500_000),
      anchors: [
        { role: "transient_attack", atUs: us(900_000), confidence: 0.7 },
        { role: "transient_attack", atUs: us(900_000), confidence: 0.92 },
        { role: "transient_attack", atUs: us(1_050_000), confidence: 0.85 },
        { role: "p_center", atUs: us(1_050_000), confidence: 0.88 },
        { role: "release", atUs: us(1_400_000), confidence: 0.65 },
        { role: "release", atUs: us(1_500_000), confidence: 0.9 },
      ],
    });
    assert.equal(
      s.getState().sounds.get(targetSnd.id)!.anchors.filter((a) => a.role === "transient_attack" && a.atUs === 900_000).length,
      1,
      "placeSound must deduplicate identical-role anchors at 900_000",
    );

    // Move startUs forward past 1_050_000 -> both transient_attack anchors collapse to 1_100_000 and must deduplicate into 1 transient_attack (while keeping distinct p_center at 1_100_000!)
    s.move({ kind: "sound", id: targetSnd.id, startUs: us(1_100_000) });
    // Move endUs backward before 1_400_000 -> both release anchors collapse to 1_350_000 and must deduplicate into 1 release!
    s.move({ kind: "sound", id: targetSnd.id, endUs: us(1_350_000) });
    const movedAnchors = s.getState().sounds.get(targetSnd.id)!.anchors;
    assert.deepEqual(
      movedAnchors.map((a) => `${a.role}@${a.atUs}`),
      ["transient_attack@1100000", "p_center@1100000", "release@1350000"],
    );

    // 2. Semantic bar snaps across sound_start, sound_end, beat, and boundary
    const bndLeft = s.placeBoundary({ atUs: us(700_000) });
    const bndMid = s.placeBoundary({ atUs: us(1_200_000) });
    const bndRight = s.placeBoundary({ atUs: us(1_800_000) });
    assert.ok(bndLeft.id && bndRight.id);
    const beat = s.placeBeat({ atUs: us(1_100_000) });

    const candidatePool = [
      // Self-sound candidate (must be excluded for targetSnd bars)
      { role: "transient_attack" as const, atUs: us(1_090_000), confidence: 0.99, soundId: targetSnd.id },
      // Before 1_100_000:
      { role: "release" as const, atUs: us(1_080_000), confidence: 0.98 }, // excluded for sound_start & beat!
      { role: "transient_attack" as const, atUs: us(1_060_000), confidence: 0.94 },
      { role: "p_center" as const, atUs: us(1_052_000), confidence: 0.85 }, // < 15ms from 1_060_000 -> suppressed!
      { role: "harmonic_change" as const, atUs: us(990_000), confidence: 0.89 },
      { role: "transient_attack" as const, atUs: us(920_000), confidence: 0.80 }, // 3rd valid before -> capped at maxBefore=2!
      // After 1_100_000:
      { role: "transient_attack" as const, atUs: us(1_130_000), confidence: 0.91 },
      { role: "transient_attack" as const, atUs: us(1_138_000), confidence: 0.70 }, // < 15ms from 1_130_000 -> suppressed!
      { role: "p_center" as const, atUs: us(1_210_000), confidence: 0.87 },
      { role: "harmonic_change" as const, atUs: us(1_280_000), confidence: 0.82 },
      // >= targetSnd.endUs (1_350_000): illegal for sound_start, valid for sound_end!
      { role: "release" as const, atUs: us(1_390_000), confidence: 0.95 },
      { role: "transient_attack" as const, atUs: us(1_440_000), confidence: 0.88 },
    ];

    const startSnaps = s.suggestBarSnaps({ kind: "sound_start", id: targetSnd.id }, { candidates: candidatePool });
    assert.equal(startSnaps.before.length, 2);
    assert.deepEqual(startSnaps.before.map((x) => x.atUs), [1_060_000, 990_000]);
    assert.equal(startSnaps.after.length, 2);
    assert.deepEqual(startSnaps.after.map((x) => x.atUs), [1_130_000, 1_210_000]);
    assert.ok(startSnaps.before.every((x) => x.candidate.role !== "release" && x.candidate.soundId !== targetSnd.id));
    assert.ok(startSnaps.after.every((x) => x.atUs < 1_350_000));

    // sound_end at 1_350_000: excludes p_center (1_210_000) and <= startUs (1_100_000), surfaces harmonic_change/transient_attack before and release/transient_attack after!
    const endSnaps = resolveSemanticBarSnaps(
      s.getState(),
      { kind: "sound_end", id: targetSnd.id },
      { candidates: candidatePool },
    );
    assert.deepEqual(endSnaps.before.map((x) => x.atUs), [1_280_000, 1_130_000]);
    assert.deepEqual(endSnaps.after.map((x) => x.atUs), [1_390_000, 1_440_000]);

    // beat at 1_100_000: excludes release at 1_080_000, includes self-unrelated sound candidate at 1_090_000!
    const beatSnaps = s.suggestBarSnaps({ kind: "beat", id: beat.id }, { candidates: candidatePool });
    assert.deepEqual(beatSnaps.before.map((x) => x.atUs), [1_090_000, 1_060_000]);
    assert.deepEqual(beatSnaps.after.map((x) => x.atUs), [1_130_000, 1_210_000]);

    // boundary at 1_200_000 (between 700_000 and 1_800_000): excludes out-of-segment candidates (e.g. <= 700_000 or >= 1_800_000)
    const bndSnaps = s.suggestBarSnaps(
      { kind: "boundary", id: bndMid.id },
      {
        candidates: [
          { role: "transient_attack", atUs: us(680_000), confidence: 0.99 },
          { role: "harmonic_change", atUs: us(1_150_000), confidence: 0.90 },
          { role: "release", atUs: us(1_260_000), confidence: 0.88 },
          { role: "transient_attack", atUs: us(1_850_000), confidence: 0.99 },
        ],
        maxDistanceUs: 600_000,
      },
    );
    assert.deepEqual(bndSnaps.before.map((x) => x.atUs), [1_150_000]);
    assert.deepEqual(bndSnaps.after.map((x) => x.atUs), [1_260_000]);
  });
});
