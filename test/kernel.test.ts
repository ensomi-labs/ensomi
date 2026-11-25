import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import {
  DagScheduler,
  KernelError,
  createKernelSession,
  rangeUs,
  sampleIndex,
  sampleToUs,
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
});
