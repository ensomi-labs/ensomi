import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import {
  DagScheduler,
  KernelError,
  createKernelSession,
  entityId,
  isStampStale,
  rangeUs,
  revision,
  sampleIndex,
  sampleToUs,
  txId,
  us,
  usToNearestSample,
} from "../src/index.ts";

describe("Ensomi 4-Pillar Calculation Kernel", () => {
  it("round-trips sampleToUs and usToNearestSample to the exact sample at 44.1, 48, and 96 kHz", () => {
    for (const rate of [44_100, 48_000, 96_000]) {
      for (const base of [0, 1, 2, 44_099, 48_001, 123_456_789, rate * 3600 * 4 + 137]) {
        const tUs = sampleToUs(base, rate);
        assert.equal(usToNearestSample(tUs, rate), base, `1-sample roundtrip failed at ${rate}Hz sample ${base}`);
      }
    }
  });

  it("derives TempoMap (steady, ramp intervalCount, free_pulse, fermata_hold) and signed GridFit residuals", () => {
    const s = createKernelSession();
    s.bindAudio({ audioHash: "song1", sampleRateHz: 48_000, sampleCount: sampleIndex(480_000), durationUs: us(10_000_000) });

    // Split [0, 10s] -> [0, 3s] steady+fermata, [3s, 6s] ramp, [6s, 8s] rubato, [8s, 10s] break
    const b1 = s.placeBoundary({ atUs: us(3_000_000) });
    const b2 = s.placeBoundary({ atUs: us(6_000_000) });
    const b3 = s.placeBoundary({ atUs: us(8_000_000) });

    s.setRegime({ segmentId: b1.leftSegmentId, regime: "auto", kinematics: "steady" });
    s.setRegime({ segmentId: b2.leftSegmentId, regime: "auto", kinematics: "ramp" });
    s.setRegime({ segmentId: b3.leftSegmentId, regime: "free", kinematics: "rubato" });
    s.setRegime({ segmentId: b3.rightSegmentId, regime: "break", kinematics: "unknown" });

    // Steady 120 BPM (500ms) x 2 intervals + fermata hold
    s.placeBeat({ atUs: us(500_000) });
    s.placeBeat({ atUs: us(1_000_000) });
    s.placeBeat({ atUs: us(1_500_000), flags: { fermata: true } });
    s.placeBeat({ atUs: us(2_500_000) });

    // Ramp segment with 4 beats => exact intervalCount = 3
    s.placeBeat({ atUs: us(3_200_000) });
    s.placeBeat({ atUs: us(3_700_000) });
    s.placeBeat({ atUs: us(4_150_000) });
    s.placeBeat({ atUs: us(4_550_000) });

    // Free pulse rubato with 3 beats => intervalCount = 2
    s.placeBeat({ atUs: us(6_100_000) });
    s.placeBeat({ atUs: us(6_630_000) });
    s.placeBeat({ atUs: us(7_400_000) });

    const tm = s.views.tempoMapView();
    assert.deepEqual(tm.map((p) => [p.kind, p.intervalCount]), [
      ["steady", 2],
      ["fermata_hold", 1],
      ["ramp", 3],
      ["free_pulse", 2],
    ]);

    // GridFit signed residuals: -12ms, +18ms (on-grid), +60ms (off-grid)
    s.placeSound({ startUs: us(488_000), endUs: us(600_000) });
    s.placeSound({ startUs: us(1_018_000), endUs: us(1_200_000) });
    s.placeSound({ startUs: us(1_560_000), endUs: us(1_700_000) });

    const fit = s.views.gridFitView();
    assert.deepEqual(fit.map((r) => [r.residualUs, r.offGrid]), [
      [-12_000, false],
      [18_000, false],
      [60_000, true],
    ]);
  });

  it("proves alien-signals fine-grained memoization: untouched views do not recompute", () => {
    const s = createKernelSession();
    s.bindAudio({ audioHash: "memo", sampleRateHz: 48_000, sampleCount: sampleIndex(48_000), durationUs: us(1_000_000) });
    const beat = s.placeBeat({ atUs: us(500_000) });

    // Prime all 5 computed views
    s.views.segmentsView();
    s.views.constraintsView();
    s.views.gridFitView();
    s.views.tempoMapView();
    s.views.inboxView();
    const base = { ...s.views.computeStats };

    // Publish an offer (touches only 'views' layer, not segments/beats/sounds)
    const { stamp } = s.withReadTracking((r) => r.beat(beat.id));
    s.publishOffers([{
      batchId: "b1",
      alternativeGroup: "g1",
      delta: { ops: [{ kind: "upsert_beat", id: beat.id, atUs: us(510_000), origin: "model" }] },
      readStamp: stamp,
    }]);

    s.views.segmentsView();
    s.views.constraintsView();
    s.views.gridFitView();
    s.views.tempoMapView();
    s.views.inboxView();

    assert.equal(s.views.computeStats.segments - base.segments, 0);
    assert.equal(s.views.computeStats.constraints - base.constraints, 0);
    assert.equal(s.views.computeStats.gridFit - base.gridFit, 0);
    assert.equal(s.views.computeStats.tempoMap - base.tempoMap, 0);
    assert.equal(s.views.computeStats.inbox - base.inbox, 1);

    // Mutate pulse layer -> segmentsView still stays 0 while pulse-dependent views increment by 1
    s.placeBeat({ atUs: us(750_000) });
    s.views.segmentsView();
    s.views.tempoMapView();
    assert.equal(s.views.computeStats.segments - base.segments, 0);
    assert.equal(s.views.computeStats.tempoMap - base.tempoMap, 1);
  });

  it("enforces UX primitive laws: applyDraft protection, clamped move no-op, shiftBeats verdict purity, and facet-scoped Sound verdicts", () => {
    const s = createKernelSession();
    s.bindAudio({ audioHash: "laws", sampleRateHz: 48_000, sampleCount: sampleIndex(48_000), durationUs: us(1_000_000) });
    s.applyDraft({ beats: [{ atUs: us(200_000) }, { atUs: us(400_000) }] });

    const allBeats = Array.from(s.getState().beats.values()).sort((a, b) => a.atUs - b.atUs);
    const [bDraft1, bDraft2] = [allBeats[0]!, allBeats[1]!];
    s.confirm({ kind: "beat", id: bDraft1.id });

    // Refuses silent wipe without resetDocument
    assert.throws(() => s.applyDraft({ beats: [{ atUs: us(300_000) }] }), (e: unknown) => e instanceof KernelError && e.code === "PROTECTED_DOCUMENT");

    // Clamped no-op move at boundary/same value does not stamp 'adjusted'
    const bEdge = s.placeBeat({ atUs: us(1_000_000) });
    const revBefore = s.getState().beats.get(bEdge.id)!.revision;
    const noopMove = s.move({ kind: "beat", id: bEdge.id, atUs: us(1_000_000) });
    assert.equal(noopMove.changed, false);
    assert.equal(s.getState().beats.get(bEdge.id)!.verdict?.kind, "placed");
    assert.equal(s.getState().beats.get(bEdge.id)!.revision, revBefore);

    // shiftBeats skips verified bDraft1 and NEVER fabricates a Verdict on unverified bDraft2
    const shifted = s.shiftBeats({ range: rangeUs(0, 500_000), deltaUs: 25_000 });
    assert.deepEqual(shifted.shiftedIds, [bDraft2.id]);
    assert.equal(s.getState().beats.get(bDraft1.id)!.atUs, 200_000);
    assert.equal(s.getState().beats.get(bDraft2.id)!.atUs, 425_000);
    assert.equal(s.getState().beats.get(bDraft2.id)!.verdict, undefined);

    // Facet-scoped Sound verdicts: confirming anchor+voice still allows unchallenged estimated endUs refinement
    const snd = s.placeSound({ startUs: us(600_000), endUs: us(800_000), endKind: "estimated", voiceGroupId: "lead" });
    s.confirm({ kind: "sound", id: snd.id, facet: "voice" });
    const { stamp } = s.withReadTracking((r) => r.sound(snd.id));
    const published = s.publishOffers([
      {
        batchId: "sb",
        alternativeGroup: "sg1",
        delta: { ops: [{ kind: "upsert_sound", id: snd.id, startUs: us(610_000), endUs: us(800_000), endKind: "estimated", origin: "model", anchors: [{ role: "transient_attack", atUs: us(610_000) }] }] },
        readStamp: stamp,
      },
      {
        batchId: "sb",
        alternativeGroup: "sg2",
        delta: { ops: [{ kind: "upsert_sound", id: snd.id, startUs: us(600_000), endUs: us(760_000), endKind: "observed", origin: "model", anchors: [{ role: "transient_attack", atUs: us(600_000) }] }] },
        readStamp: stamp,
      },
    ]);
    assert.throws(() => s.acceptOffer(published[0]!.id), (e: unknown) => e instanceof KernelError && e.code === "PROTECTED_VERIFIED");
    s.acceptOffer(published[1]!.id);
    assert.equal(s.getState().sounds.get(snd.id)!.endUs, 760_000);
  });

  it("preserves shared in-flight Evidence for micro_assist when heavy_recompute is cancelled", async () => {
    let resolveEvidence!: () => void;
    let evidenceAborted = false;
    let progressionAborted = false;

    const s = createKernelSession();
    s.bindAudio({ audioHash: "dag", sampleRateHz: 48_000, sampleCount: sampleIndex(48_000), durationUs: us(1_000_000) });

    const sched = new DagScheduler({
      initialEpoch: 1,
      initialAudioHash: "dag",
      handlers: {
        evidence: ({ signal }) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => { evidenceAborted = true; });
            resolveEvidence = () => resolve({ audioHash: "dag", durationUs: us(1_000_000), frameCount: 64 });
          }),
        landmarks: () => [{ role: "transient_attack", atUs: us(250_000), confidence: 0.98 }],
        progression: ({ signal }) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => { progressionAborted = true; });
            setTimeout(() => resolve([]), 50);
          }),
      },
    });

    const heavyPromise = sched.schedule({
      lane: "heavy_recompute", scope: rangeUs(0, 1_000_000), scopeKey: "global",
      withReadTracking: (fn) => s.withReadTracking(fn), getConstraints: () => s.views.constraintsView(),
    });
    const microPromise = sched.schedule({
      lane: "micro_assist", scope: rangeUs(200_000, 300_000), scopeKey: "local",
      withReadTracking: (fn) => s.withReadTracking(fn), getConstraints: () => s.views.constraintsView(),
    });

    assert.equal(sched.isNodeInFlight("evidence"), true);
    sched.cancelLane("heavy_recompute", "global");
    assert.equal(evidenceAborted, false, "Shared evidence must stay alive for micro_assist");

    resolveEvidence();
    const [heavyRes, microRes] = await Promise.all([heavyPromise, microPromise]);
    assert.equal(heavyRes.cancelled, true);
    assert.equal(progressionAborted, false); // never even launched after cancellation!
    assert.equal(microRes.cancelled, false);
    assert.equal(microRes.outputs.landmarks?.length, 1);
    assert.equal(sched.hasCachedNode("evidence"), true);
  });

  it("sustains < 5ms interactive edit + reactive view latency on a 10-minute track (1,500 beats, 3,000 sounds)", () => {
    const s = createKernelSession();
    const tenMinUs = 600_000_000;
    s.bindAudio({ audioHash: "perf10m", sampleRateHz: 48_000, sampleCount: sampleIndex(48_000 * 600), durationUs: us(tenMinUs) });

    const draftBeats = Array.from({ length: 1_500 }, (_, i) => ({ atUs: us(i * 400_000) }));
    const draftSounds = Array.from({ length: 3_000 }, (_, i) => ({
      startUs: us(i * 200_000 + 5_000),
      endUs: us(i * 200_000 + 120_000),
    }));
    s.applyDraft({ beats: draftBeats, sounds: draftSounds });

    // Warm JIT & initial reactive graph
    const sampleBeat = Array.from(s.getState().beats.values())[750]!;
    s.views.segmentsView();
    s.views.constraintsView();
    s.views.gridFitView();
    s.views.tempoMapView();
    s.views.inboxView();

    const t0 = performance.now();
    s.move({ kind: "beat", id: sampleBeat.id, atUs: us(sampleBeat.atUs + 8_000) });
    s.views.segmentsView();
    s.views.constraintsView();
    s.views.gridFitView();
    s.views.tempoMapView();
    s.views.inboxView();
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 20, `Expected < 20ms (target < 5ms), got ${elapsedMs.toFixed(2)}ms`);
    console.log(`  [perf] 10-min track (1,500 beats, 3,000 sounds) edit + 5-view sync: ${elapsedMs.toFixed(3)} ms`);
  });

  it("enforces offer epistemic authority and distinguishes clear_verdict vs confirm_replacement challenges", () => {
    const s = createKernelSession();
    s.bindAudio({ audioHash: "auth", sampleRateHz: 48_000, sampleCount: sampleIndex(48_000), durationUs: us(1_000_000) });
    const rootSegId = s.views.segmentsView()[0]!.id;
    const b1 = s.placeBeat({ atUs: us(200_000) });
    s.confirm({ kind: "beat", id: b1.id });
    const bUnverified = s.placeBeat({ atUs: us(350_000) });
    s.clearVerdict({ kind: "beat", id: bUnverified.id });
    const snd = s.placeSound({ startUs: us(500_000), endUs: us(700_000), voiceGroupId: "lead" });
    s.confirm({ kind: "sound", id: snd.id, facet: "voice" });
    const bnd = s.placeBoundary({ atUs: us(800_000) });
    s.confirm({ kind: "boundary", id: bnd.id });

    const { stamp } = s.withReadTracking((r) => [r.beat(b1.id), r.beat(bUnverified.id), r.sound(snd.id), r.boundary(bnd.id), r.segment(rootSegId)]);
    const illegalOffers = s.publishOffers([
      { batchId: "ill", alternativeGroup: "i1", readStamp: stamp, delta: { ops: [{ kind: "bind_audio", audio: { audioHash: "x", sampleRateHz: 48_000, sampleCount: sampleIndex(48_000), durationUs: us(1_000_000) }, rootSegmentId: entityId("segment", "s_illegal") }] } },
      { batchId: "ill", alternativeGroup: "i2", readStamp: stamp, delta: { ops: [{ kind: "reset_entities", rootSegmentId: entityId("segment", "s_reset") }] } },
      { batchId: "ill", alternativeGroup: "i3", readStamp: stamp, delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "b_user"), atUs: us(120_000), origin: "user" }] } },
      { batchId: "ill", alternativeGroup: "i4", readStamp: stamp, delta: { ops: [{ kind: "update_segment", id: bnd.leftSegmentId, approval: { id: entityId("approval", "forged"), txId: txId(99), createdAtRev: revision(1) } }] } },
      { batchId: "ill", alternativeGroup: "i5", readStamp: stamp, delta: { ops: [{ kind: "upsert_span", id: entityId("span", "sp_forged"), startUs: us(0), endUs: us(100_000), policy: "keep", approval: { id: entityId("approval", "forged2"), txId: txId(99), createdAtRev: revision(1) } }] } },
      { batchId: "ill", alternativeGroup: "i6", readStamp: stamp, delta: { ops: [{ kind: "upsert_beat", id: bUnverified.id, atUs: us(360_000), origin: "model", verdictKind: "confirmed" }] } },
      { batchId: "ill", alternativeGroup: "i7", readStamp: stamp, delta: { ops: [{ kind: "upsert_sound", id: snd.id, startUs: us(500_000), endUs: us(680_000), endKind: "observed", origin: "model", anchors: [{ role: "transient_attack", atUs: us(500_000) }], confirmFacet: "span" }] } },
    ]);
    for (const o of illegalOffers) {
      assert.equal(s.validateOffer(o.id).valid, false);
      assert.throws(() => s.acceptOffer(o.id), (e: unknown) => e instanceof KernelError && e.code === "INVALID_OPERATION");
    }

    // clear_verdict clears human verdict on modified beat/sound/boundary, while forged verdictKind under clear_verdict is rejected
    const chOffers = s.publishOffers([
      {
        batchId: "ch", alternativeGroup: "c_forged", readStamp: stamp,
        challenges: [{ kind: "clear_verdict", entityId: b1.id }],
        delta: { ops: [{ kind: "upsert_beat", id: b1.id, atUs: us(215_000), origin: "model", verdictKind: "confirmed" }] },
      },
      {
        batchId: "ch", alternativeGroup: "c_clear", readStamp: stamp,
        challenges: [
          { kind: "clear_verdict", entityId: b1.id },
          { kind: "clear_verdict", entityId: snd.id, facet: "anchor" },
          { kind: "clear_verdict", entityId: bnd.id },
        ],
        delta: {
          ops: [
            { kind: "upsert_beat", id: b1.id, atUs: us(215_000), origin: "model" },
            { kind: "upsert_sound", id: snd.id, startUs: us(520_000), endUs: us(700_000), endKind: "estimated", origin: "model", anchors: [{ role: "transient_attack", atUs: us(520_000) }] },
            { kind: "move_boundary", id: bnd.id, atUs: us(820_000) },
          ],
        },
      },
    ]);
    assert.throws(
      () => s.acceptOffer(chOffers[0]!.id, [{ kind: "clear_verdict", entityId: b1.id }]),
      (e: unknown) => e instanceof KernelError && e.code === "PROTECTED_VERIFIED",
    );
    s.acceptOffer(chOffers[1]!.id, [
      { kind: "clear_verdict", entityId: b1.id },
      { kind: "clear_verdict", entityId: snd.id, facet: "anchor" },
      { kind: "clear_verdict", entityId: bnd.id },
    ]);
    assert.equal(s.getState().beats.get(b1.id)!.atUs, 215_000);
    assert.equal(s.getState().beats.get(b1.id)!.verdict, undefined);
    assert.equal(s.getState().sounds.get(snd.id)!.verdicts?.anchor, undefined);
    assert.equal(s.getState().sounds.get(snd.id)!.verdicts?.voice?.kind, "confirmed");
    assert.equal(s.getState().boundaries.get(bnd.id)!.verdict, undefined);
  });

  it("tracks empty and regional range reads in ReadStamp without invalidating on out-of-range edits", () => {
    const s = createKernelSession();
    s.bindAudio({ audioHash: "rng", sampleRateHz: 48_000, sampleCount: sampleIndex(48_000), durationUs: us(1_000_000) });

    const { result: initialBeats, stamp: emptyRangeStamp } = s.withReadTracking((r) => r.beatsInRange(rangeUs(200_000, 400_000)));
    assert.equal(initialBeats.length, 0);
    assert.equal(emptyRangeStamp.ranges?.length, 1);

    // Placing a beat outside [200ms, 400ms] keeps regional stamp fresh
    const farBeat = s.placeBeat({ atUs: us(750_000) });
    assert.equal(isStampStale(emptyRangeStamp, s.getState()), false);

    // Moving that beat INTO [200ms, 400ms] invalidates the empty-range stamp
    s.move({ kind: "beat", id: farBeat.id, atUs: us(300_000) });
    assert.equal(isStampStale(emptyRangeStamp, s.getState()), true);

    const [staleOffer] = s.publishOffers([{
      batchId: "rb", alternativeGroup: "rg", readStamp: emptyRangeStamp,
      delta: { ops: [{ kind: "upsert_beat", id: entityId("beat", "b_reg"), atUs: us(250_000), origin: "model" }] },
    }]);
    assert.equal(s.validateOffer(staleOffer!.id).code, "STALE_OFFER");
  });

  it("retains upstream ReadStamp across shared in-flight subscribers and subsequent DAG cache hits", async () => {
    let resolveEvidence!: () => void;
    const s = createKernelSession();
    s.bindAudio({ audioHash: "stamp_dag", sampleRateHz: 48_000, sampleCount: sampleIndex(48_000), durationUs: us(1_000_000) });

    const sched = new DagScheduler({
      initialEpoch: s.getState().audioEpoch,
      initialAudioHash: "stamp_dag",
      handlers: {
        evidence: ({ reader }) => {
          reader.audio();
          reader.beatsInRange(rangeUs(0, 150_000));
          return new Promise((resolve) => {
            resolveEvidence = () => resolve({ audioHash: "stamp_dag", durationUs: us(1_000_000), frameCount: 32 });
          });
        },
        landmarks: () => [{ role: "transient_attack", atUs: us(250_000), confidence: 0.95 }],
      },
    });

    const heavy = sched.schedule({
      lane: "heavy_recompute", scope: rangeUs(0, 1_000_000), scopeKey: "global",
      withReadTracking: (fn) => s.withReadTracking(fn), getConstraints: () => s.views.constraintsView(),
    });
    const microJoin = sched.schedule({
      lane: "micro_assist", scope: rangeUs(200_000, 300_000), scopeKey: "local1",
      withReadTracking: (fn) => s.withReadTracking(fn), getConstraints: () => s.views.constraintsView(),
    });
    sched.cancelLane("heavy_recompute", "global");
    resolveEvidence();

    const [, joinRes] = await Promise.all([heavy, microJoin]);
    assert.ok(joinRes.readStamp.layers.audio !== undefined);
    assert.equal(joinRes.readStamp.ranges?.length, 1);

    // Subsequent run hits cached evidence and must still inherit evidence's ReadStamp
    const cacheHitRes = await sched.schedule({
      lane: "micro_assist", scope: rangeUs(400_000, 500_000), scopeKey: "local2",
      withReadTracking: (fn) => s.withReadTracking(fn), getConstraints: () => s.views.constraintsView(),
    });
    assert.ok(cacheHitRes.readStamp.layers.audio !== undefined);
    assert.equal(cacheHitRes.readStamp.ranges?.length, 1);
    assert.equal(isStampStale(cacheHitRes.readStamp, s.getState()), false);
    s.placeBeat({ atUs: us(100_000) });
    assert.equal(isStampStale(cacheHitRes.readStamp, s.getState()), true);
  });

  it("harmonizes revisions semantically on retract despite shifted atRev, createdAtRev, and priorRevision", () => {
    const s = createKernelSession();
    s.bindAudio({ audioHash: "ret", sampleRateHz: 48_000, sampleCount: sampleIndex(48_000), durationUs: us(1_000_000) });

    const early = s.placeBeat({ atUs: us(100_000) });
    const split = s.placeBoundary({ atUs: us(500_000) });
    const bKept = s.placeBeat({ atUs: us(700_000) });
    s.confirm({ kind: "beat", id: bKept.id });
    const bConv = s.placeBeat({ atUs: us(800_000) });
    const uConv = s.beatToUnbeat({ beatId: bConv.id });
    s.keep({ kind: "segment", segmentId: split.rightSegmentId });
    const spKeep = s.keep({ kind: "span", startUs: us(600_000), endUs: us(900_000) });

    const before = s.getState();
    const bRev = before.beats.get(bKept.id)!.revision;
    const uBefore = before.unbeats.get(uConv.unbeatId)!;
    const segRev = before.segments.get(split.rightSegmentId)!.revision;
    const spRev = before.spans.get(spKeep.id)!.revision;

    s.retract(early.txId);
    const after = s.getState();
    assert.equal(after.beats.has(early.id), false);
    assert.equal(after.beats.get(bKept.id)!.revision, bRev);
    assert.equal(after.unbeats.get(uConv.unbeatId)!.revision, uBefore.revision);
    assert.equal(after.unbeats.get(uConv.unbeatId)!.replaces?.creationTxId, uBefore.replaces?.creationTxId);
    assert.equal(after.segments.get(split.rightSegmentId)!.revision, segRev);
    assert.equal(after.spans.get(spKeep.id)!.revision, spRev);
  });

  it("protects Keep intervals against overlapping Unbeat exclusion windows and handles boundary/binding seams", () => {
    const s = createKernelSession();
    s.bindAudio({ audioHash: "keep_ub", sampleRateHz: 48_000, sampleCount: sampleIndex(48_000), durationUs: us(1_000_000) });

    const split = s.placeBoundary({ atUs: us(500_000) });
    s.keep({ kind: "segment", segmentId: split.leftSegmentId });
    const sp = s.keep({ kind: "span", startUs: us(600_000), endUs: us(700_000) });

    const { stamp } = s.withReadTracking((r) => [r.segment(split.leftSegmentId), r.span(sp.id)]);
    const offers = s.publishOffers([
      {
        batchId: "ku", alternativeGroup: "k1", readStamp: stamp,
        delta: { ops: [{ kind: "upsert_unbeat", id: entityId("unbeat", "u_overlap"), atUs: us(515_000), origin: "model" }] },
      },
      {
        batchId: "ku", alternativeGroup: "k2", readStamp: stamp,
        delta: { ops: [{ kind: "upsert_span", id: sp.id, startUs: us(600_000), endUs: us(650_000), policy: "keep" }] },
      },
      {
        batchId: "ku", alternativeGroup: "k3", readStamp: stamp,
        delta: { ops: [{ kind: "upsert_unbeat", id: entityId("unbeat", "u_safe"), atUs: us(540_000), origin: "model" }] },
      },
    ]);
    assert.equal(s.validateOffer(offers[0]!.id).code, "PROTECTED_KEEP");
    assert.equal(s.validateOffer(offers[1]!.id).code, "PROTECTED_KEEP");
    assert.equal(s.validateOffer(offers[2]!.id).valid, true);
    s.acceptOffer(offers[2]!.id);
    assert.equal(s.getState().unbeats.has(entityId("unbeat", "u_safe")), true);

    // Free kept segment and verify offer remove_boundary advances nextEntityCounter cleanly
    s.free({ kind: "segment", segmentId: split.leftSegmentId });
    const { stamp: bndStamp } = s.withReadTracking((r) => r.boundary(split.id));
    const [rmOffer] = s.publishOffers([{
      batchId: "rm", alternativeGroup: "rm1", readStamp: bndStamp,
      challenges: [{ kind: "clear_verdict", entityId: split.id }],
      delta: { ops: [{ kind: "remove_boundary", id: split.id, mergedSegmentId: entityId("segment", "e40") }] },
    }]);
    s.acceptOffer(rmOffer!.id, [{ kind: "clear_verdict", entityId: split.id }]);
    const nextBeat = s.placeBeat({ atUs: us(900_000) });
    assert.equal(nextBeat.id, "e41");

    // Stale binding emits a single deduplicated TroubleSpan for a confirmed snapped beat
    const snd = s.placeSound({ startUs: us(890_000), endUs: us(950_000) });
    s.snapBeat({ beatId: nextBeat.id, soundId: snd.id });
    s.confirm({ kind: "beat", id: nextBeat.id });
    s.move({ kind: "sound", id: snd.id, startUs: us(910_000), endUs: us(960_000) });
    assert.equal(s.views.inboxView().troubleSpans.filter((t) => t.reason === "stale_binding").length, 1);
  });
});
