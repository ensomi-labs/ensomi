import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import {
  DagScheduler,
  type JournalEntry,
  KernelError,
  createKernelSession,
  entityId,
  foldKernelJournal,
  isStampStale,
  rangeUs,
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

describe("Ensomi v2 4-Pillar Calculation Kernel", () => {
  it("round-trips sampleToUs and usToNearestSample to the exact sample across 4 hours at 44.1, 48, and 96 kHz", () => {
    for (const rate of [44_100, 48_000, 96_000]) {
      for (const base of [0, 1, 2, 44_099, 48_001, 123_456_789, rate * 3600 * 4, rate * 3600 * 4 + 137]) {
        const tUs = sampleToUs(base, rate);
        assert.equal(usToNearestSample(tUs, rate), base, `1-sample roundtrip failed at ${rate}Hz sample ${base}`);
      }
    }
  });

  it("enforces decoupled layer revisions, alien-signals untouched-signal memoization, and parameter-free ConstraintIR", () => {
    const s = createKernelSession({ audio: makeAudio("decoupled", 10_000_000) });
    assert.deepEqual(s.getState().layerRevisions, { sounds: 0, segmentation: 0, pulse: 0, offers: 0 });
    assert.equal(s.getState().segments.length, 1);

    // Prime reactive signals
    s.compileConstraints();
    s.offerStates();
    const baseStats = { ...s.computeStats };

    // 1. Segmentation edits ONLY increment segmentation revision (pulse, sounds, offers stay 0!)
    const split = s.placeBoundary({ atUs: us(4_000_000) });
    s.setRegime({ segmentId: split.leftSegmentId, regime: "free", kinematics: "rubato" });
    s.setRegime({ segmentId: split.rightSegmentId, regime: "break", kinematics: "unknown" });
    const freeSpan = s.free({ kind: "span", startUs: us(500_000), endUs: us(1_500_000) });

    assert.deepEqual(s.getState().layerRevisions, { sounds: 0, segmentation: 4, pulse: 0, offers: 0 });
    assert.deepEqual(s.getState().segments.map((g) => [g.startUs, g.endUs]), [[0, 4_000_000], [4_000_000, 10_000_000]]);

    // offerStates has 0 offers -> untouched and memoized!
    s.offerStates();
    assert.equal(s.computeStats.offerStates - baseStats.offerStates, 0);

    // 2. Sounds edits ONLY increment sounds revision
    const snd = s.placeSound({ startUs: us(1_000_000), endUs: us(1_200_000), intent: "clamp" });
    assert.deepEqual(s.getState().layerRevisions, { sounds: 1, segmentation: 4, pulse: 0, offers: 0 });

    // 3. Pulse edits ONLY increment pulse revision
    const bTap = s.placeBeat({ atUs: us(1_000_000), intent: "observe" });
    const bClamp = s.placeBeat({ atUs: us(2_000_000) });
    const ub = s.placeUnbeat({ atUs: us(2_500_000) });
    assert.deepEqual(s.getState().layerRevisions, { sounds: 1, segmentation: 4, pulse: 3, offers: 0 });

    const ir = s.compileConstraints();
    const prevConstraintComputes = s.computeStats.constraints;

    // Verify parameter-free ConstraintIR: zero sigmaUs, pure point Unbeat forbid, free segment + free span reflected
    for (const item of ir) {
      assert.equal("sigmaUs" in item, false, "ConstraintIR must contain zero sigmaUs constants");
    }
    assert.ok(ir.some((c) => c.form === "observe" && c.variable === "period" && c.value === "free" && c.sourceId === split.leftSegmentId));
    assert.ok(ir.some((c) => c.form === "observe" && c.variable === "period" && c.value === "free" && c.sourceId === freeSpan.id));
    assert.ok(ir.some((c) => c.form === "forbid" && c.variable === "pulse_exists" && c.sourceId === split.rightSegmentId && c.range.startUs === 4_000_000 && c.range.endUs === 10_000_000));
    assert.ok(ir.some((c) => c.form === "forbid" && c.variable === "pulse_exists" && c.sourceId === ub.id && c.range.startUs === 2_500_000 && c.range.endUs === 2_500_000));
    assert.ok(ir.some((c) => c.form === "observe" && c.variable === "offset" && c.sourceId === bTap.id));
    assert.ok(ir.some((c) => c.form === "clamp" && c.variable === "offset" && c.sourceId === bClamp.id));
    assert.ok(ir.some((c) => c.form === "clamp" && c.sourceId === snd.id));

    // 4. Publishing/rejecting offers ONLY increments offers revision and NEVER recomputes compileConstraints!
    const { stamp } = s.withReadTracking((r) => r.beat(bTap.id));
    const [o1] = s.publishOffers([{
      batchId: "b1",
      scope: { kind: "span", range: rangeUs(900_000, 1_100_000) },
      delta: { ops: [{ kind: "upsert_beat", id: bTap.id, atUs: us(1_010_000) }] },
      readStamp: stamp,
    }]);
    assert.deepEqual(s.getState().layerRevisions, { sounds: 1, segmentation: 4, pulse: 3, offers: 1 });
    s.compileConstraints();
    assert.equal(s.computeStats.constraints, prevConstraintComputes, "compileConstraints must stay memoized on offer publish");

    s.rejectOffer(o1!.id);
    assert.deepEqual(s.getState().layerRevisions, { sounds: 1, segmentation: 4, pulse: 3, offers: 2 });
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
        // 0: Refines soft "observe" cue without challenge -> ready!
        id: entityId("offer", "o_soft"),
        scope: { kind: "span", range: rangeUs(200_000, 300_000) },
        readStamp: stampObs,
        delta: { ops: [{ kind: "upsert_beat", id: bObserve.id, atUs: us(262_000) }] },
      },
      {
        // 1: Modifies "clamp" beat WITH declared override_clamp challenge -> requires_challenge (actionable!)
        id: entityId("offer", "o_clamp_ch"),
        scope: { kind: "span", range: rangeUs(450_000, 550_000) },
        readStamp: stampClamp,
        challenges: [{ kind: "override_clamp", entityId: bClamp.id, reason: "Grid alignment" }],
        delta: { ops: [{ kind: "upsert_beat", id: bClamp.id, atUs: us(515_000) }] },
      },
      {
        // 2: Modifies "clamp" beat WITHOUT declaring challenge -> blocked_by_clamp (non-actionable)
        id: entityId("offer", "o_clamp_unch"),
        scope: { kind: "span", range: rangeUs(450_000, 550_000) },
        readStamp: stampClamp,
        delta: { ops: [{ kind: "upsert_beat", id: bClamp.id, atUs: us(525_000) }] },
      },
      {
        // 3: Modifies Keep segment WITHOUT reopen_keep -> blocked_by_keep
        id: entityId("offer", "o_keep_blocked"),
        scope: { kind: "segment", range: rangeUs(1_200_000, 2_000_000) },
        readStamp: stampSeg,
        delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "b_in_keep"), atUs: us(1_500_000) }] },
      },
      {
        // 4: Modifies Keep segment WITH reopen_keep challenge -> requires_challenge (actionable!)
        id: entityId("offer", "o_keep_reopen"),
        scope: { kind: "segment", range: rangeUs(1_200_000, 2_000_000) },
        readStamp: stampSeg,
        challenges: [{ kind: "reopen_keep", entityId: split.rightSegmentId }],
        delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "b_reopen"), atUs: us(1_600_000) }] },
      },
      {
        // 5: Illegal clamp escalation on soft "observe" cue -> invalid (INVALID_OPERATION)
        id: entityId("offer", "o_escalate"),
        scope: { kind: "span", range: rangeUs(200_000, 300_000) },
        readStamp: stampObs,
        delta: { ops: [{ kind: "upsert_beat", id: bObserve.id, atUs: us(265_000), intent: "clamp" }] },
      },
      {
        // 6: Sound span refinement when only anchor & voice are clamped -> ready!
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

    // actionableOffers NEVER drops requires_challenge offers!
    const actionableIds = s.actionableOffers().map((x) => x.offerId);
    assert.deepEqual(actionableIds, ["o_soft", "o_clamp_ch", "o_keep_reopen", "o_snd_span"]);

    // Escalation throws INVALID_OPERATION
    assert.throws(() => s.acceptOffer(offers[5]!.id), (e: unknown) => e instanceof KernelError && e.code === "INVALID_OPERATION");

    // Preview of o_soft surfaces touchedObserveIds
    const softPreview = s.previewOffer(offers[0]!.id);
    assert.deepEqual(softPreview.touchedObserveIds, [bObserve.id]);
    s.acceptOffer(offers[0]!.id);
    const updatedObs = s.getState().beats.get(bObserve.id)!;
    assert.equal(updatedObs.atUs, 262_000);
    assert.equal(updatedObs.provenance.kind, "offer");
    if (updatedObs.provenance.kind === "offer") {
      assert.equal(updatedObs.provenance.offerId, "o_soft");
      assert.equal(updatedObs.provenance.scope, "span");
    }

    // Accepting requires_challenge without authorization fails with PROTECTED_CLAMP / PROTECTED_KEEP
    assert.throws(() => s.acceptOffer(offers[1]!.id), (e: unknown) => e instanceof KernelError && e.code === "PROTECTED_CLAMP");
    assert.throws(() => s.acceptOffer(offers[4]!.id), (e: unknown) => e instanceof KernelError && e.code === "PROTECTED_KEEP");

    // Accepting with matching authorization succeeds (and accepting an offer does NOT stamp clamp onto unconstrained beats!)
    s.acceptOffer(offers[1]!.id, [{ kind: "override_clamp", entityId: bClamp.id }]);
    s.acceptOffer(offers[4]!.id, [{ kind: "reopen_keep", entityId: split.rightSegmentId }]);
    assert.equal(s.getState().beats.get(entityId("beat", "b_reopen"))?.intent, undefined);
    assert.equal(s.getState().segments.find((g) => g.id === split.rightSegmentId)?.approval, undefined);
  });

  it("resolves Offer DAG chains (dependsOn), symmetric conflictsWith + undo restoration, supersedes, and cycle rejection", () => {
    const s = createKernelSession({ audio: makeAudio("offer_dag", 2_000_000) });
    const rootId = s.getState().segments[0]!.id;
    const { stamp } = s.withReadTracking((r) => r.segment(rootId));

    // Reject self-loops and cycles in publishOffers
    assert.throws(
      () =>
        s.publishOffers([{
          id: entityId("offer", "self_loop"),
          dependsOn: [entityId("offer", "self_loop")],
          readStamp: stamp,
          delta: { ops: [] },
        }]),
      (e: unknown) => e instanceof KernelError && e.code === "INVALID_OPERATION",
    );
    assert.throws(
      () =>
        s.publishOffers([
          { id: entityId("offer", "cyc_a"), dependsOn: [entityId("offer", "cyc_b")], readStamp: stamp, delta: { ops: [] } },
          { id: entityId("offer", "cyc_b"), dependsOn: [entityId("offer", "cyc_a")], readStamp: stamp, delta: { ops: [] } },
        ]),
      (e: unknown) => e instanceof KernelError && e.code === "INVALID_OPERATION",
    );

    // Publish segmentation offer A + conflicting segmentation offer A_alt + progression offer B (dependsOn A) + C (dependsOn A_alt)
    const [oA, oAlt, oB, oC] = s.publishOffers([
      {
        id: entityId("offer", "seg_A"),
        scope: { kind: "song", range: rangeUs(0, 2_000_000) },
        readStamp: stamp,
        delta: {
          ops: [{
            kind: "place_boundary",
            id: entityId("boundary", "bnd_A"),
            atUs: us(1_000_000),
            leftSegmentId: entityId("segment", "seg_L"),
            rightSegmentId: entityId("segment", "seg_R"),
          }],
        },
      },
      {
        id: entityId("offer", "seg_Alt"),
        scope: { kind: "song", range: rangeUs(0, 2_000_000) },
        readStamp: stamp,
        delta: {
          ops: [{
            kind: "place_boundary",
            id: entityId("boundary", "bnd_Alt"),
            atUs: us(1_200_000),
            leftSegmentId: entityId("segment", "seg_AltL"),
            rightSegmentId: entityId("segment", "seg_AltR"),
          }],
        },
      },
      {
        id: entityId("offer", "prog_B"),
        scope: { kind: "segment", range: rangeUs(0, 1_000_000) },
        dependsOn: [entityId("offer", "seg_A")],
        readStamp: { layers: {}, entities: {} },
        delta: {
          ops: [
            { kind: "update_segment", id: entityId("segment", "seg_L"), kinematics: "steady" },
            { kind: "upsert_beat", id: entityId("beat", "beat_B1"), atUs: us(500_000) },
          ],
        },
      },
      {
        id: entityId("offer", "prog_C"),
        scope: { kind: "segment", range: rangeUs(0, 1_200_000) },
        dependsOn: [entityId("offer", "seg_Alt")],
        readStamp: { layers: {}, entities: {} },
        delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "beat_C1"), atUs: us(600_000) }] },
      },
    ]);

    // Automatic write-footprint conflict detection made seg_A and seg_Alt symmetric conflicts!
    assert.ok(s.getState().offers.get(oA!.id)!.conflictsWith.includes(oAlt!.id));
    assert.ok(s.getState().offers.get(oAlt!.id)!.conflictsWith.includes(oA!.id));

    // Previewing prog_B folds [seg_A, prog_B] on scratch state!
    const previewB = s.previewOffer(oB!.id);
    assert.equal(previewB.validation.valid, true);
    assert.deepEqual(previewB.includedOfferIds, ["seg_A", "prog_B"]);
    assert.equal(previewB.afterSegments.length, 2);
    assert.equal(previewB.afterSegments[0]!.kinematics, "steady");
    assert.equal(previewB.afterBeats.length, 1);

    // Accepting prog_B atomically commits [seg_A, prog_B], marks both accepted, invalidates seg_Alt, and cascades invalidated to prog_C!
    const acc = s.acceptOffer(oB!.id);
    assert.deepEqual(acc.acceptedOfferIds, ["seg_A", "prog_B"]);
    assert.equal(s.getState().offers.get(oA!.id)!.status, "accepted");
    assert.equal(s.getState().offers.get(oB!.id)!.status, "accepted");
    assert.equal(s.getState().offers.get(oAlt!.id)!.status, "invalidated");
    assert.equal(s.getState().offers.get(oC!.id)!.status, "invalidated");
    assert.equal(s.getState().boundaries.get(entityId("boundary", "bnd_A"))!.provenance.kind, "offer");
    const bndProv = s.getState().boundaries.get(entityId("boundary", "bnd_A"))!.provenance;
    if (bndProv.kind === "offer") {
      assert.equal(bndProv.offerId, "seg_A");
      assert.equal(bndProv.scope, "song");
    }
    const beatProv = s.getState().beats.get(entityId("beat", "beat_B1"))!.provenance;
    if (beatProv.kind === "offer") {
      assert.equal(beatProv.offerId, "prog_B");
      assert.equal(beatProv.scope, "segment");
    }

    // Undo restores seg_A, prog_B, seg_Alt, AND prog_C back to pending!
    const undone = s.undo();
    assert.equal(undone.changed, true);
    assert.equal(s.getState().offers.get(oA!.id)!.status, "pending");
    assert.equal(s.getState().offers.get(oB!.id)!.status, "pending");
    assert.equal(s.getState().offers.get(oAlt!.id)!.status, "pending");
    assert.equal(s.getState().offers.get(oC!.id)!.status, "pending");
    assert.equal(s.getState().beats.size, 0);

    // Redo re-applies [seg_A, prog_B] and re-invalidates seg_Alt & prog_C
    assert.equal(s.redo().changed, true);
    assert.equal(s.getState().offers.get(oB!.id)!.status, "accepted");
    assert.equal(s.getState().offers.get(oC!.id)!.status, "invalidated");

    // Supersedes + supersedeSameScope + blocked_by_dependency + reject cascade
    const [gen1, depOnGen1] = s.publishOffers([
      {
        id: entityId("offer", "gen_1"),
        scope: { kind: "span", range: rangeUs(1_100_000, 1_900_000) },
        readStamp: { layers: {}, entities: {} },
        delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "bg1"), atUs: us(1_300_000) }] },
      },
      {
        id: entityId("offer", "dep_gen_1"),
        scope: { kind: "segment", range: rangeUs(1_000_000, 2_000_000) },
        dependsOn: [entityId("offer", "gen_1")],
        readStamp: { layers: {}, entities: {} },
        delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "bg_dep"), atUs: us(1_500_000) }] },
      },
    ]);
    const [gen2] = s.publishOffers([{
      id: entityId("offer", "gen_2"),
      scope: { kind: "span", range: rangeUs(1_100_000, 1_900_000) },
      supersedeSameScope: true,
      readStamp: { layers: {}, entities: {} },
      delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "bg2"), atUs: us(1_350_000) }] },
    }]);
    assert.equal(s.getState().offers.get(gen1!.id)!.status, "superseded");
    assert.equal(s.getState().offers.get(gen1!.id)!.resolvedByOfferId, gen2!.id);
    assert.equal(s.getState().offers.get(depOnGen1!.id)!.status, "pending");
    assert.equal(s.offerStates().get(depOnGen1!.id)?.status, "blocked_by_dependency");

    const [rejRoot, rejChild] = s.publishOffers([
      {
        id: entityId("offer", "rej_root"),
        scope: { kind: "span", range: rangeUs(100_000, 400_000) },
        readStamp: { layers: {}, entities: {} },
        delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "br1"), atUs: us(200_000) }] },
      },
      {
        id: entityId("offer", "rej_child"),
        scope: { kind: "span", range: rangeUs(100_000, 400_000) },
        dependsOn: [entityId("offer", "rej_root")],
        readStamp: { layers: {}, entities: {} },
        delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "br2"), atUs: us(300_000) }] },
      },
    ]);
    s.rejectOffer(rejRoot!.id);
    assert.equal(s.getState().offers.get(rejRoot!.id)!.status, "rejected");
    assert.equal(s.getState().offers.get(rejChild!.id)!.status, "invalidated");
  });

  it("invalidates cached DagScheduler progression on regional beat edits while keeping evidence, landmarks, and disjoint scopes warm, and aborts on dispose()", async () => {
    let evidenceRuns = 0;
    let landmarksRuns = 0;
    let progressionRuns = 0;

    const s = createKernelSession({
      audio: makeAudio("dag_stamp", 60_000_000),
      specialists: {
        evidence: () => {
          evidenceRuns += 1;
          return { audioHash: "dag_stamp", durationUs: us(60_000_000), frameCount: 120 };
        },
        landmarks: () => {
          landmarksRuns += 1;
          return [{ role: "transient_attack", atUs: us(12_000_000), confidence: 0.99 }];
        },
        progression: ({ scope, constraints }) => {
          progressionRuns += 1;
          const clampedCount = constraints.filter((c) => c.form === "clamp").length;
          return [{ ops: [{ kind: "upsert_beat", id: entityId("beat", `p_${progressionRuns}`), atUs: us(scope.startUs + 500_000 + clampedCount * 10_000) }] }];
        },
      },
    });

    const scopeA = rangeUs(10_000_000, 20_000_000);
    const scopeB = rangeUs(30_000_000, 40_000_000);
    const fullScope = rangeUs(0, 60_000_000);

    await s.scheduler.schedule({ lane: "heavy_recompute", scope: scopeA, scopeKey: "10-20" });
    await s.scheduler.schedule({ lane: "heavy_recompute", scope: scopeB, scopeKey: "30-40" });
    await s.scheduler.schedule({ lane: "heavy_recompute", scope: fullScope, scopeKey: "global" });

    assert.equal(evidenceRuns, 1);
    assert.equal(landmarksRuns, 3);
    assert.equal(progressionRuns, 3);
    assert.equal(s.scheduler.hasCachedNode("evidence"), true);
    assert.equal(s.scheduler.hasCachedNode("landmarks", "10-20"), true);
    assert.equal(s.scheduler.hasCachedNode("progression", "10-20"), true);
    assert.equal(s.scheduler.hasCachedNode("progression", "30-40"), true);
    assert.equal(s.scheduler.hasCachedNode("progression", "global"), true);

    // Edit a beat inside [10s, 20s]!
    s.placeBeat({ atUs: us(15_000_000) });

    assert.equal(s.scheduler.hasCachedNode("evidence"), true, "evidence must remain cached");
    assert.equal(s.scheduler.hasCachedNode("landmarks", "10-20"), true, "landmarks must remain cached");
    assert.equal(s.scheduler.hasCachedNode("progression", "30-40"), true, "disjoint scope [30s, 40s] must remain cached");
    assert.equal(s.scheduler.hasCachedNode("progression", "10-20"), false, "scope [10s, 20s] progression must invalidate");
    assert.equal(s.scheduler.hasCachedNode("progression", "global"), false, "global progression must invalidate");

    // Re-running [10s, 20s] recomputes progression ONLY (evidence & landmarks stay at 1 and 3!) and yields a fresh valid offer!
    const rerunA = await s.scheduler.schedule({ lane: "heavy_recompute", scope: scopeA, scopeKey: "10-20" });
    assert.equal(evidenceRuns, 1);
    assert.equal(landmarksRuns, 3);
    assert.equal(progressionRuns, 4);
    assert.equal(isStampStale(rerunA.readStamp, s.getState()), false);
    const [freshOffer] = s.publishOffers([{
      scope: { kind: "span", range: scopeA },
      readStamp: rerunA.readStamp,
      delta: rerunA.outputs.progression![0]!,
    }]);
    assert.equal(s.offerStates().get(freshOffer!.id)?.status, "ready");

    // Shared in-flight evidence survival + dispose() abort
    let resolveSlowEv!: () => void;
    let abortedInFlight = false;
    const sched2 = new DagScheduler({
      audioHash: "slow",
      getCurrentState: () => s.getState(),
      withReadTracking: (fn) => s.withReadTracking(fn),
      handlers: {
        evidence: ({ signal }) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => {
              abortedInFlight = true;
            });
            resolveSlowEv = () => resolve({ audioHash: "slow", durationUs: us(60_000_000), frameCount: 10 });
          }),
      },
    });
    const pHeavy = sched2.schedule({ lane: "heavy_recompute", scope: fullScope, scopeKey: "g" });
    const pMicro = sched2.schedule({ lane: "micro_assist", scope: scopeA, scopeKey: "m" });
    sched2.cancelLane("heavy_recompute", "g");
    assert.equal(abortedInFlight, false, "evidence survives heavy_recompute cancel when micro_assist subscribed");

    sched2.dispose();
    assert.equal(abortedInFlight, true, "dispose() aborts remaining in-flight tasks");
    resolveSlowEv();
    const [rH, rM] = await Promise.all([pHeavy, pMicro]);
    assert.equal(rH.cancelled, true);
    assert.equal(rM.cancelled, true);
  });

  it("serializes .jsonl JournalEntry lines, hydrates in < 50ms with undo/redo stacks intact, and preserves ABA semanticEqual revisions on retract/unretract", () => {
    const audio = makeAudio("journal_song", 5_000_000);
    const ndjsonLines: string[] = [];
    const s1 = createKernelSession({ audio });
    const unsub = s1.onJournalEntry((entry) => {
      ndjsonLines.push(JSON.stringify(entry));
    });

    const b1 = s1.placeBeat({ atUs: us(500_000) });
    const b2 = s1.placeBeat({ atUs: us(1_000_000), intent: "observe" });
    s1.move({ kind: "beat", id: b1.id, atUs: us(520_000) });
    // ABA move back to 500_000
    const abaMove = s1.move({ kind: "beat", id: b1.id, atUs: us(500_000) });
    const split = s1.placeBoundary({ atUs: us(2_500_000) });
    const cursorBeforeOffers = s1.getJournalCursor();

    const { stamp } = s1.withReadTracking((r) => r.beat(b2.id));
    const [offA, offB] = s1.publishOffers([
      {
        id: entityId("offer", "jo_a"),
        scope: { kind: "span", range: rangeUs(900_000, 1_100_000) },
        readStamp: stamp,
        delta: { ops: [{ kind: "upsert_beat", id: b2.id, atUs: us(1_015_000) }] },
      },
      {
        id: entityId("offer", "jo_b"),
        scope: { kind: "span", range: rangeUs(900_000, 1_100_000) },
        readStamp: stamp,
        delta: { ops: [{ kind: "upsert_beat", id: b2.id, atUs: us(985_000) }] },
      },
    ]);
    s1.acceptOffer(offA!.id);
    assert.equal(s1.getState().offers.get(offB!.id)!.status, "invalidated");
    assert.equal(s1.getJournalSlice(cursorBeforeOffers).length, 2);

    // Undo once before closing session -> offA & offB return to pending, redoStack holds acceptOffer tx!
    s1.undo();
    assert.equal(s1.getState().offers.get(offA!.id)!.status, "pending");
    assert.equal(s1.getState().offers.get(offB!.id)!.status, "pending");
    assert.equal(s1.getState().redoStack.length, 1);
    unsub();
    s1.dispose();

    // Parse .jsonl lines and hydrate fresh session in < 50ms!
    const t0 = performance.now();
    const parsedEntries = ndjsonLines.map((line) => JSON.parse(line) as JournalEntry);
    const s2 = createKernelSession({ audio, journal: parsedEntries });
    const hydrateMs = performance.now() - t0;
    assert.ok(hydrateMs < 50, `Expected journal hydration < 50ms, got ${hydrateMs.toFixed(2)}ms`);

    assert.deepEqual(s2.getState().undoStack, s1.getState().undoStack);
    assert.deepEqual(s2.getState().redoStack, s1.getState().redoStack);
    assert.equal(s2.getState().boundaries.has(split.id), true);

    // Multi-step redo & undo across reopen!
    assert.equal(s2.redo().changed, true);
    assert.equal(s2.getState().offers.get(offA!.id)!.status, "accepted");
    assert.equal(s2.getState().offers.get(offB!.id)!.status, "invalidated");
    assert.equal(s2.getState().beats.get(b2.id)!.atUs, 1_015_000);

    s2.undo();
    s2.undo(); // undoes placeBoundary
    assert.equal(s2.getState().boundaries.has(split.id), false);
    assert.equal(s2.getState().redoStack.length, 2);

    // New forward tx clears redoStack!
    const b3 = s2.placeBeat({ atUs: us(3_000_000) });
    assert.equal(s2.getState().redoStack.length, 0);
    const b3RevBefore = s2.getState().beats.get(b3.id)!.revision;

    // Selective retract & unretract with semanticEqual ABA protection
    const b1RevBeforeRetract = s2.getState().beats.get(b1.id)!.revision;
    s2.retract(abaMove.txId); // b1 moves from 500_000 back to 520_000 -> revision advances monotonically!
    const b1RevAt520 = s2.getState().beats.get(b1.id)!.revision;
    assert.equal(s2.getState().beats.get(b1.id)!.atUs, 520_000);
    assert.ok(b1RevAt520 > b1RevBeforeRetract);
    assert.equal(s2.getState().beats.get(b3.id)!.revision, b3RevBefore, "untouched b3 keeps exact revision");

    s2.unretract(abaMove.txId); // b1 returns to 500_000 -> monotonic revision advances again!
    assert.equal(s2.getState().beats.get(b1.id)!.atUs, 500_000);
    assert.ok(s2.getState().beats.get(b1.id)!.revision > b1RevAt520);
    assert.equal(s2.getState().beats.get(b3.id)!.revision, b3RevBefore);

    assert.deepEqual(foldKernelJournal(audio, s2.getJournal()).layerRevisions, s2.getState().layerRevisions);
  });

  it("supports all /tempo session primitives: captureRadiusUs unbeat, SnapCandidate materialization, boundary merge Keep/Free spans, freeRange splitting, and Keep persistence", () => {
    const dur = 2_000_000;
    const s = createKernelSession({ audio: makeAudio("tempo_ux", dur) });
    s.applyDraft({ beats: [{ atUs: us(200_000) }, { atUs: us(400_000) }] });

    // Clamped beat triggers PROTECTED_DOCUMENT unless resetDocument: true
    const draftBeats = Array.from(s.getState().beats.values()).sort((a, b) => a.atUs - b.atUs);
    s.setIntent({ kind: "beat", id: draftBeats[0]!.id, intent: "clamp" });
    assert.throws(() => s.applyDraft({ beats: [{ atUs: us(300_000) }] }), (e: unknown) => e instanceof KernelError && e.code === "PROTECTED_DOCUMENT");

    // shiftBeats skips clamped beat, shifts unconstrained beat WITHOUT fabricating intent!
    const shifted = s.shiftBeats({ range: rangeUs(0, 500_000), deltaUs: 15_000 });
    assert.deepEqual(shifted.shiftedIds, [draftBeats[1]!.id]);
    assert.equal(s.getState().beats.get(draftBeats[0]!.id)!.atUs, 200_000);
    assert.equal(s.getState().beats.get(draftBeats[1]!.id)!.atUs, 415_000);
    assert.equal(s.getState().beats.get(draftBeats[1]!.id)!.intent, undefined);

    // placeUnbeat with captureRadiusUs removes even clamped user beats within radius and sets replaces when 1 captured
    const ubSingle = s.placeUnbeat({ atUs: us(205_000), captureRadiusUs: 10_000 });
    assert.deepEqual(ubSingle.capturedBeatIds, [draftBeats[0]!.id]);
    assert.equal(s.getState().beats.has(draftBeats[0]!.id), false);
    assert.equal(s.getState().unbeats.get(ubSingle.id)?.replaces?.beatId, draftBeats[0]!.id);

    // snapBeat with trace-free SnapCandidate materializes a first-class Sound (including atUs === durationUs!) and tracks staleBinding
    const bSnap = s.placeBeat({ atUs: us(980_000) });
    const snapped = s.snapBeat({
      beatId: bSnap.id,
      candidate: { role: "p_center", atUs: us(990_000), confidence: 0.94 },
    });
    assert.equal(snapped.createdSound, true);
    assert.equal(s.getState().sounds.has(snapped.soundId), true);
    assert.equal(s.getState().beats.get(bSnap.id)!.atUs, 990_000);
    assert.equal(s.compileConstraints().some((c) => c.sourceId === bSnap.id && "staleBinding" in c && c.staleBinding === true), false);

    // Moving the materialized sound marks the beat's sound_binding constraint staleBinding: true!
    s.move({ kind: "sound", id: snapped.soundId, startUs: us(1_005_000), endUs: us(1_055_000) });
    assert.equal(
      s.compileConstraints().some((c) => c.form !== "freeze" && c.sourceId === bSnap.id && c.variable === "sound_binding" && "staleBinding" in c && c.staleBinding === true),
      true,
    );

    // Edge case: snapBeat at exact atUs === durationUs keeps Sound bounds [dur - 1, dur] legal!
    const bEnd = s.placeBeat({ atUs: us(dur - 10_000) });
    const snapEnd = s.snapBeat({ beatId: bEnd.id, candidate: { role: "transient_attack", atUs: us(dur), confidence: 0.9 } });
    assert.equal(s.getState().sounds.get(snapEnd.soundId)!.startUs, dur - 1);
    assert.equal(s.getState().sounds.get(snapEnd.soundId)!.endUs, dur);

    // Segment/Span approval hygiene:
    // 1. Keep root segment [0, 2s], edit beat inside -> Keep is NOT stripped!
    const rootId = s.getState().segments[0]!.id;
    s.keep({ kind: "segment", segmentId: rootId });
    s.move({ kind: "beat", id: draftBeats[1]!.id, atUs: us(425_000) });
    assert.ok(s.getState().segments[0]!.approval !== undefined, "Direct user beat edit must NOT strip Keep approval");

    // 2. Splitting a Keep segment preserves Approval with distinct ApprovalIds on both children!
    const bnd1 = s.placeBoundary({ atUs: us(1_000_000) });
    const [segL, segR] = s.getState().segments;
    assert.ok(segL!.approval !== undefined && segR!.approval !== undefined);
    assert.notEqual(segL!.approval!.id, segR!.approval!.id);

    // 3. Merging two Keep halves via removeBoundary preserves Approval on merged segment!
    const mergedBoth = s.removeBoundary(bnd1.id);
    assert.ok(s.getState().segments[0]!.approval !== undefined);
    assert.equal(mergedBoth.createdSpanIds.length, 0);

    // 4. Asymmetric removeBoundary: left is Keep [0, 800ms], right is Free & unapproved [800ms, 2s] -> creates both child keep Span AND child free Span!
    const bnd2 = s.placeBoundary({ atUs: us(800_000) });
    s.free({ kind: "segment", segmentId: bnd2.rightSegmentId, setFreeRegime: true });
    const mergedAsym = s.removeBoundary(bnd2.id);
    assert.equal(s.getState().segments[0]!.approval, undefined);
    assert.equal(s.getState().segments[0]!.regime, "auto");
    assert.equal(mergedAsym.createdSpanIds.length, 2);
    const spansAfterMerge = Array.from(s.getState().spans.values()).sort((a, b) => a.startUs - b.startUs);
    assert.deepEqual(
      spansAfterMerge.map((p) => [p.startUs, p.endUs, p.policy, Boolean(p.approval)]),
      [
        [0, 800_000, "keep", true],
        [800_000, 2_000_000, "free", false],
      ],
    );

    // 5. freeRange splits overlapping Keep span [0, 800ms] into [0, 300ms] and [600ms, 800ms]!
    s.freeRange({ startUs: us(300_000), endUs: us(600_000) });
    const keepSpans = Array.from(s.getState().spans.values())
      .filter((p) => p.policy === "keep" && p.approval !== undefined)
      .sort((a, b) => a.startUs - b.startUs);
    assert.deepEqual(keepSpans.map((p) => [p.startUs, p.endUs]), [[0, 300_000], [600_000, 800_000]]);

    // Deletion primitives: removeBeat, removeUnbeat, removeSound, removeSpan
    s.removeBeat(bEnd.id);
    s.removeUnbeat(ubSingle.id);
    s.removeSound(snapEnd.soundId);
    s.removeSpan(keepSpans[0]!.id);
    assert.equal(s.getState().beats.has(bEnd.id), false);
    assert.equal(s.getState().unbeats.has(ubSingle.id), false);
    assert.equal(s.getState().sounds.has(snapEnd.soundId), false);
    assert.equal(s.getState().spans.has(keepSpans[0]!.id), false);
  });

  it("sustains < 2.5ms single-beat move + reactive offerStates + compileConstraints latency on a 10-minute track (1,500 beats, 3,000 sounds, 20 pending offers)", () => {
    const tenMinUs = 600_000_000;
    const s = createKernelSession({ audio: makeAudio("perf10m", tenMinUs) });

    const draftBeats = Array.from({ length: 1_500 }, (_, i) => ({ atUs: us(i * 400_000) }));
    const draftSounds = Array.from({ length: 3_000 }, (_, i) => ({
      startUs: us(i * 200_000 + 5_000),
      endUs: us(i * 200_000 + 120_000),
    }));
    s.applyDraft({ beats: draftBeats, sounds: draftSounds });

    const allBeats = Array.from(s.getState().beats.values());
    // Publish 20 pending offers across the track
    const offerInputs = Array.from({ length: 20 }, (_, i) => {
      const targetBeat = allBeats[i * 50]!;
      const { stamp } = s.withReadTracking((r) => r.beat(targetBeat.id));
      return {
        id: entityId("offer", `perf_off_${i}`),
        scope: { kind: "span" as const, range: rangeUs(targetBeat.atUs, targetBeat.atUs + 100_000) },
        readStamp: stamp,
        delta: { ops: [{ kind: "upsert_beat" as const, id: targetBeat.id, atUs: us(targetBeat.atUs + 5_000) }] },
      };
    });
    s.publishOffers(offerInputs);

    const sampleBeat = allBeats[751]!;
    // Warm up V8 JIT and initial reactive graph
    for (let w = 0; w < 5; w++) {
      s.move({ kind: "beat", id: sampleBeat.id, atUs: us(sampleBeat.atUs + (w + 1) * 1_000) });
      s.offerStates();
      s.compileConstraints();
    }

    const samples: number[] = [];
    for (let iter = 0; iter < 7; iter++) {
      const t0 = performance.now();
      s.move({ kind: "beat", id: sampleBeat.id, atUs: us(sampleBeat.atUs + 10_000 + iter * 1_000) });
      const os = s.offerStates();
      const ir = s.compileConstraints();
      samples.push(performance.now() - t0);
      assert.equal(os.size, 20);
      assert.ok(ir.length >= 1);
    }
    samples.sort((a, b) => a - b);
    const medianMs = samples[Math.floor(samples.length / 2)]!;
    assert.ok(medianMs < 2.5, `Expected < 2.5ms, got median ${medianMs.toFixed(3)}ms (samples: ${samples.map((x) => x.toFixed(3)).join(", ")})`);
    console.log(`  [perf] 10-min track (1,500 beats, 3,000 sounds, 20 offers) move + offerStates + compileConstraints: ${medianMs.toFixed(3)} ms`);
  });
});
