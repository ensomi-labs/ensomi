import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  KernelError,
  type KernelState,
  computeBeatGridSignature,
  computeCompletionStatus,
  createCompletionSignal,
  createKernelSession,
  entityId,
  expandBoundedScope,
  extractRejectedSignatures,
  foldKernelJournal,
  isOfferSuppressed,
  isSignatureTabued,
  rangeUs,
  rangesOverlap,
  resolveBeatDoorPolicy,
  sampleIndex,
  us,
} from "../src/index.ts";

const makeAudio = (audioHash = "seams", durationUs = 20_000_000, sampleRateHz = 48_000) => ({
  audioHash,
  sampleRateHz,
  sampleCount: sampleIndex(Math.round((durationUs / 1_000_000) * sampleRateHz)),
  durationUs: us(durationUs),
});

describe("Seam & Invariant Fixes (C2, C3, C5)", () => {
  describe("Issue 1 (C2): Coarse observe vs. un-snapped Free Pin vs. Cue Snap door compilation", () => {
    it("compiles coarse door to observe (allowing solver refinement & reporting touchedObserveIds) and clears stale sound binding on coarse drag", () => {
      assert.deepEqual(resolveBeatDoorPolicy("coarse"), {
        door: "coarse",
        intent: "observe",
        clearBinding: true,
        requiresSoundBinding: false,
      });
      assert.deepEqual(resolveBeatDoorPolicy("free_pin"), {
        door: "free_pin",
        intent: "clamp",
        clearBinding: true,
        requiresSoundBinding: false,
      });
      assert.deepEqual(resolveBeatDoorPolicy("cue_snap"), {
        door: "cue_snap",
        intent: "clamp",
        clearBinding: false,
        requiresSoundBinding: true,
      });

      const s = createKernelSession({ audio: makeAudio("c2_coarse", 10_000_000) });

      // Coarse click -> intent: "observe", unbound
      const coarse = s.placeCoarseBeat({ atUs: us(1_018_000) });
      const b0 = s.getState().beats.get(coarse.id)!;
      assert.equal(b0.intent, "observe");
      assert.equal(b0.boundTo, undefined);

      // Solver Offer refines coarse beat by -18 ms without challenge and reports touchedObserveIds
      const { stamp } = s.withReadTracking((r) => r.beat(coarse.id));
      const [denoiseOffer] = s.publishOffers([{
        id: entityId("offer", "o_denoise"),
        scope: { kind: "span", range: rangeUs(950_000, 1_050_000) },
        readStamp: stamp,
        delta: { ops: [{ kind: "upsert_beat", id: coarse.id, atUs: us(1_000_000) }] },
      }]);
      const preview = s.previewOffer(denoiseOffer!.id);
      assert.equal(preview.validation.valid, true);
      assert.deepEqual(preview.touchedObserveIds, [coarse.id]);
      s.acceptOffer(denoiseOffer!.id);
      assert.equal(s.getState().beats.get(coarse.id)!.atUs, 1_000_000);

      // Cue-snap to a sound -> intent: "clamp" + boundTo
      const snd = s.placeSound({
        startUs: us(1_500_000),
        endUs: us(1_600_000),
        anchors: [{ role: "transient_attack", atUs: us(1_500_000) }],
      });
      const snapped = s.snap({ bar: { kind: "beat", id: coarse.id }, soundId: snd.id });
      assert.equal(snapped.snapped, true);
      const afterSnap = s.getState().beats.get(coarse.id)!;
      assert.equal(afterSnap.intent, "clamp");
      assert.equal(afterSnap.boundTo?.soundId, snd.id);
      assert.equal(afterSnap.atUs, 1_500_000);

      // Coarse drag away from cue -> switches to observe AND explicitly clears stale boundTo!
      const drag = s.moveBeatCoarse({ id: coarse.id, atUs: us(1_720_000) });
      assert.equal(drag.changed, true);
      const afterDrag = s.getState().beats.get(coarse.id)!;
      assert.equal(afterDrag.atUs, 1_720_000);
      assert.equal(afterDrag.intent, "observe");
      assert.equal(afterDrag.boundTo, undefined);
      assert.equal(s.compileConstraints().some((c) => c.sourceId === coarse.id && c.form !== "freeze" && c.variable === "sound_binding"), false);

      // Retracting coarse drag restores exact prior cue-snapped beat state (0 us)
      s.retract(drag.txId);
      const restored = s.getState().beats.get(coarse.id)!;
      assert.equal(restored.atUs, 1_500_000);
      assert.equal(restored.intent, "clamp");
      assert.equal(restored.boundTo?.soundId, snd.id);
      assert.equal(restored.boundTo?.anchorAtUs, 1_500_000);
    });

    it("compiles un-snapped Free Pin to clamp + unbound, rejects unchallenged solver Offers with PROTECTED_CLAMP (0 us snap-back), and restores exact state on retract", () => {
      const s = createKernelSession({ audio: makeAudio("c2_freepin", 10_000_000) });
      const snd = s.placeSound({
        startUs: us(2_000_000),
        endUs: us(2_100_000),
        anchors: [{ role: "transient_attack", atUs: us(2_000_000) }],
      });

      // Start with a cue-snapped beat
      const b = s.placeCoarseBeat({ atUs: us(2_015_000) });
      s.snap({ bar: { kind: "beat", id: b.id }, soundId: snd.id });
      assert.equal(s.getState().beats.get(b.id)!.boundTo?.soundId, snd.id);

      // Move to an un-snapped Free Pin position -> clamp + cleared boundTo
      const pinMove = s.freePinBeat({ id: b.id, atUs: us(2_037_500) });
      assert.equal(pinMove.changed, true);
      const pinned = s.getState().beats.get(b.id)!;
      assert.equal(pinned.atUs, 2_037_500);
      assert.equal(pinned.intent, "clamp");
      assert.equal(pinned.boundTo, undefined);
      assert.equal(
        s.compileConstraints().some((c) => c.sourceId === b.id && c.form === "clamp" && c.variable === "offset" && c.value === 2_037_500),
        true,
      );
      assert.equal(
        s.compileConstraints().some((c) => c.sourceId === b.id && c.form !== "freeze" && c.variable === "sound_binding"),
        false,
      );

      // Unchallenged solver Offer trying to snap back to 2_000_000 MUST fail with PROTECTED_CLAMP (0 us snap-back)
      const { stamp } = s.withReadTracking((r) => r.beat(b.id));
      const [snapBackOffer] = s.publishOffers([{
        id: entityId("offer", "o_snapback"),
        scope: { kind: "span", range: rangeUs(1_950_000, 2_100_000) },
        readStamp: stamp,
        delta: { ops: [{ kind: "upsert_beat", id: b.id, atUs: us(2_000_000) }] },
      }]);
      const val = s.validateOffer(snapBackOffer!.id);
      assert.equal(val.valid, false);
      assert.equal(val.code, "PROTECTED_CLAMP");
      assert.throws(() => s.acceptOffer(snapBackOffer!.id), (e: unknown) => e instanceof KernelError && e.code === "PROTECTED_CLAMP");
      assert.equal(s.getState().beats.get(b.id)!.atUs, 2_037_500, "0 us snap-back on Free Pin");

      // Brand-new Free Pin beat created directly via freePinBeat({ atUs }) also rejects unchallenged Offer
      const freshPin = s.freePinBeat({ atUs: us(4_123_456) });
      assert.equal(s.getState().beats.get(freshPin.id)!.intent, "clamp");
      assert.equal(s.getState().beats.get(freshPin.id)!.boundTo, undefined);

      // Also verify move({ kind: "beat", ..., unbind: true, intent: "clamp" }) clears boundTo even at same timestamp
      const b2 = s.placeCoarseBeat({ atUs: us(2_005_000) });
      s.snap({ bar: { kind: "beat", id: b2.id }, soundId: snd.id });
      assert.equal(s.getState().beats.get(b2.id)!.boundTo?.soundId, snd.id);
      const unbindInPlace = s.move({ kind: "beat", id: b2.id, atUs: us(2_000_000), intent: "clamp", unbind: true });
      assert.equal(unbindInPlace.changed, true);
      assert.equal(s.getState().beats.get(b2.id)!.boundTo, undefined);
      assert.equal(s.getState().beats.get(b2.id)!.intent, "clamp");

      // Retracting Free Pin restores exact prior cue-snapped beat (0 us diff)
      s.retract(pinMove.txId);
      const restored = s.getState().beats.get(b.id)!;
      assert.equal(restored.atUs, 2_000_000);
      assert.equal(restored.intent, "clamp");
      assert.equal(restored.boundTo?.soundId, snd.id);
      assert.equal(restored.boundTo?.anchorAtUs, 2_000_000);

      // Journal replay produces identical state
      const replayed = foldKernelJournal(s.getState().audio, s.getJournal());
      assert.equal(replayed.beats.get(b.id)!.atUs, 2_000_000);
      assert.equal(replayed.beats.get(b.id)!.boundTo?.soundId, snd.id);
      assert.equal(replayed.beats.get(b2.id)!.boundTo, undefined);
    });
  });

  describe("Issue 2 (C3): Computed isFinished = all-Keep coverage + structural-signature rejection tabu", () => {
    it("computes isFinished purely from kept segment/span interval union, reacts to 1 us freeRange gap, and handles durationUs === 0 safely", () => {
      const s = createKernelSession({ audio: makeAudio("c3_finish", 10_000_000) });
      let computes = 0;
      const compSig = createCompletionSignal(s.store, () => { computes += 1; });

      // Initially 0% kept
      const st0 = compSig();
      assert.equal(st0.isFinished, false);
      assert.deepEqual(st0.keptRanges, []);
      assert.deepEqual(st0.unkeptRanges, [rangeUs(0, 10_000_000)]);
      assert.equal(st0.keptDurationUs, 0);
      assert.equal(st0.totalDurationUs, 10_000_000);
      assert.equal("isFinished" in s.getState(), false, "isFinished must NOT be stored on KernelState");

      // Pulse edits do NOT recompute completionStatus signal
      const prevComputes = computes;
      s.placeCoarseBeat({ atUs: us(1_000_000) });
      assert.equal(compSig().isFinished, false);
      assert.equal(computes, prevComputes);

      // Split at 4s and 7s -> [0, 4s], [4s, 7s], [7s, 10s]
      const b1 = s.placeBoundary({ atUs: us(4_000_000) });
      const b2 = s.placeBoundary({ atUs: us(7_000_000) });
      assert.ok(b2.id);

      // Keep left segment [0, 4s] and overlapping span [3s, 7s] -> partial coverage [0, 7s]
      s.keep({ kind: "segment", segmentId: b1.leftSegmentId });
      s.keep({ kind: "span", startUs: us(3_000_000), endUs: us(7_000_000) });
      const partial = s.completionStatus();
      assert.equal(partial.isFinished, false);
      assert.deepEqual(partial.keptRanges, [rangeUs(0, 7_000_000)]);
      assert.deepEqual(partial.unkeptRanges, [rangeUs(7_000_000, 10_000_000)]);
      assert.equal(partial.keptDurationUs, 7_000_000);

      // Keep right segment [7s, 10s] -> adjacent union covers [0, 10s] -> isFinished === true!
      s.keep({ kind: "segment", segmentId: b2.rightSegmentId });
      const done = s.completionStatus();
      assert.equal(done.isFinished, true);
      assert.deepEqual(done.keptRanges, [rangeUs(0, 10_000_000)]);
      assert.deepEqual(done.unkeptRanges, []);
      assert.equal(done.keptDurationUs, 10_000_000);
      assert.deepEqual(computeCompletionStatus(s.getState()), done);

      // Carve a 1 us gap with freeRange([5_000_000, 5_000_001]) -> isFinished === false!
      const carved = s.freeRange({ startUs: us(5_000_000), endUs: us(5_000_001) });
      assert.equal(carved.changed, true);
      const gapped = s.completionStatus();
      assert.equal(gapped.isFinished, false);
      assert.deepEqual(gapped.keptRanges, [rangeUs(0, 5_000_000), rangeUs(5_000_001, 10_000_000)]);
      assert.deepEqual(gapped.unkeptRanges, [rangeUs(5_000_000, 5_000_001)]);
      assert.equal(gapped.keptDurationUs, 9_999_999);

      // Undo the 1 us carve -> returns to isFinished === true!
      s.undo();
      assert.equal(s.completionStatus().isFinished, true);

      // Defensive durationUs === 0 check on synthetic KernelState
      const zeroDurState: KernelState = {
        ...s.getState(),
        audio: { ...s.getState().audio, durationUs: us(0) },
      };
      const zeroRes = computeCompletionStatus(zeroDurState);
      assert.equal(zeroRes.isFinished, false);
      assert.equal(zeroRes.totalDurationUs, 0);
      assert.equal(zeroRes.keptDurationUs, 0);
    });

    // Tests the v0 steady-pulse coarse beat-grid tabu helper (`src/signals/tabu.ts`) only.
    it("preserves structural-signature rejection tabu across ReadStamp advances and 50 us jitter, allows x2 / +0.5 phase alternatives, and clears completely on rejection retraction", () => {
      const s = createKernelSession({ audio: makeAudio("c3_tabu", 10_000_000) });

      // < 2 beats -> null signature
      assert.equal(computeBeatGridSignature([]), null);
      assert.equal(computeBeatGridSignature([us(500_000)]), null);

      const { stamp } = s.withReadTracking((r) => r.beatsInRange(rangeUs(0, 5_000_000)));
      const origBeats = [us(500_000), us(1_000_000), us(1_500_000), us(2_000_000)];
      const [rejOffer] = s.publishOffers([{
        id: entityId("offer", "o_grid_120"),
        scope: { kind: "span", range: rangeUs(400_000, 2_200_000) },
        readStamp: stamp,
        delta: {
          ops: origBeats.map((atUs, i) => ({
            kind: "upsert_beat" as const,
            id: entityId("beat", `bg_${i}`),
            atUs,
          })),
        },
      }]);

      s.rejectOffer(rejOffer!.id);

      // Subsequent placeBeat advances pulse layerRevision & ReadStamp -> exact isOfferSuppressed expires!
      s.placeCoarseBeat({ atUs: us(3_500_000) });
      assert.equal(isOfferSuppressed(rejOffer!.delta.ops, s.getState()), false, "exact ReadStamp suppression expired after placeBeat");

      // Structural-signature tabu SURVIVES the subsequent edit!
      const rejSigs = extractRejectedSignatures(s.getState());
      assert.equal(rejSigs.length, 1);
      assert.equal(rejSigs[0]!.sourceOfferId, rejOffer!.id);

      // +50 us shifted equivalent reading -> TABUED!
      const plus50 = origBeats.map((t) => us(t + 50));
      assert.equal(isSignatureTabued(plus50, rejSigs), true);

      // -50 us shifted across phase-0 wrap-around -> TABUED!
      const minus50 = origBeats.map((t) => us(t - 50));
      assert.equal(isSignatureTabued(minus50, rejSigs), true);

      // x2 tempo (240 BPM, 250ms period) -> NOT tabued!
      const doubleTempo = [us(500_000), us(750_000), us(1_000_000), us(1_250_000), us(1_500_000), us(1_750_000), us(2_000_000)];
      assert.equal(isSignatureTabued(doubleTempo, rejSigs), false);

      // /2 tempo (60 BPM, 1000ms period) -> NOT tabued!
      const halfTempo = [us(500_000), us(1_500_000), us(2_500_000)];
      assert.equal(isSignatureTabued(halfTempo, rejSigs), false);

      // +0.5 phase alternative (offbeat, +250ms shift) -> NOT tabued!
      const halfPhase = origBeats.map((t) => us(t + 250_000));
      assert.equal(isSignatureTabued(halfPhase, rejSigs), false);

      // Scope filtering: disjoint scope [6s, 9s] yields 0 signatures
      assert.equal(extractRejectedSignatures(s.getState(), rangeUs(6_000_000, 9_000_000)).length, 0);
      assert.equal(extractRejectedSignatures(s.getState(), rangeUs(0, 3_000_000)).length, 1);

      // Retracting the rejection clears the tabu completely (0.0 contamination, C4)!
      s.unrejectOffer(rejOffer!.id);
      assert.equal(s.getState().offers.get(rejOffer!.id)!.status, "pending");
      assert.equal(extractRejectedSignatures(s.getState()).length, 0);
      assert.equal(isSignatureTabued(plus50, extractRejectedSignatures(s.getState())), false);

      // Journal replay reproduces exact cleared tabu state
      const replayed = foldKernelJournal(s.getState().audio, s.getJournal());
      assert.equal(extractRejectedSignatures(replayed).length, 0);
      assert.equal(replayed.offers.get(rejOffer!.id)!.status, "pending");
    });

    it("avoids phase bin-edge cliff misses when a 50 us shift straddles a phase bin boundary", () => {
      // Period 500_000 us, phaseBinUs = 20_000 us -> bin boundary at 10_000 us (0.5 * bin)
      const a = [us(509_980), us(1_009_980), us(1_509_980), us(2_009_980)];
      const b = [us(510_030), us(1_010_030), us(1_510_030), us(2_010_030)];
      const sigA = computeBeatGridSignature(a, { phaseBinUs: 20_000 })!;
      assert.equal(isSignatureTabued(b, [sigA], { phaseBinUs: 20_000 }), true);
    });
  });

  describe("Issue 3 (C5): Bounded propagation scope expander (G10 adversarial fixtures)", () => {
    it("returns null for triggers completely inside Keep, clips strictly at Keep and segment boundaries, and reports nearest edge pin beats", () => {
      const s = createKernelSession({ audio: makeAudio("c5_scope", 30_000_000) });
      // Segments: [0, 12s], [12s, 22s], [22s, 30s]
      const b1 = s.placeBoundary({ atUs: us(12_000_000) });
      const b2 = s.placeBoundary({ atUs: us(22_000_000) });
      assert.ok(b2.id);

      // Keep left span [2s, 5s] inside seg1, and Keep entire seg3 [22s, 30s]
      s.keep({ kind: "span", startUs: us(2_000_000), endUs: us(5_000_000) });
      s.keep({ kind: "segment", segmentId: b2.rightSegmentId });

      // Place anchor beats at 4.8s (just inside left Keep), 5.0s (exact Keep edge), 12.2s (just past segment boundary)
      const bInsideKeep = s.placeBeat({ atUs: us(4_800_000) });
      const bKeepEdge = s.placeBeat({ atUs: us(5_000_000) });
      const bMid = s.placeCoarseBeat({ atUs: us(8_000_000) });
      const bRightPin = s.placeBeat({ atUs: us(12_200_000) });
      assert.ok(bInsideKeep.id && bMid.id);

      const st = s.getState();

      // 1. Trigger strictly inside Keep -> null
      assert.equal(expandBoundedScope(st, rangeUs(3_000_000, 3_000_000)), null);
      assert.equal(expandBoundedScope(st, rangeUs(2_500_000, 4_500_000)), null);
      assert.equal(expandBoundedScope(st, rangeUs(25_000_000, 25_000_000)), null);

      // 2. Trigger at 8s (default 8s radius -> [0, 16s]) clipped by Keep [2s, 5s] on left and segment boundary 12s on right
      const res = expandBoundedScope(st, rangeUs(8_000_000, 8_000_000));
      assert.ok(res !== null);
      assert.deepEqual(res.scope, rangeUs(5_000_000, 12_000_000));
      assert.equal(res.clippedLeftBy, "keep");
      assert.equal(res.clippedRightBy, "segment");
      assert.equal(res.leftPinBeat?.id, bKeepEdge.id);
      assert.equal(res.rightPinBeat?.id, bRightPin.id);

      // 3. Trigger near song start (1s) -> clippedLeftBy "song_start", clippedRightBy "keep" at 2s
      const resStart = expandBoundedScope(st, rangeUs(1_000_000, 1_000_000));
      assert.ok(resStart !== null);
      assert.deepEqual(resStart.scope, rangeUs(0, 2_000_000));
      assert.equal(resStart.clippedLeftBy, "song_start");
      assert.equal(resStart.clippedRightBy, "keep");
      assert.equal(resStart.leftPinBeat, undefined);
      assert.equal(resStart.rightPinBeat?.id, bInsideKeep.id);

      // 4. Trigger in middle segment [12s, 22s] with small radius (1.5s) at 17s -> clipped by "radius" on both sides
      const resRad = expandBoundedScope(st, rangeUs(17_000_000, 17_000_000), { radiusUs: 1_500_000 });
      assert.ok(resRad !== null);
      assert.deepEqual(resRad.scope, rangeUs(15_500_000, 18_500_000));
      assert.equal(resRad.clippedLeftBy, "radius");
      assert.equal(resRad.clippedRightBy, "radius");

      // 5. Trigger in middle segment at 17s with default 8s radius -> clipped by segment at 12s on left and Keep seg3 at 22s on right!
      const resSegKeep = expandBoundedScope(st, rangeUs(17_000_000, 17_000_000));
      assert.ok(resSegKeep !== null);
      assert.deepEqual(resSegKeep.scope, rangeUs(12_000_000, 22_000_000));
      assert.equal(resSegKeep.clippedLeftBy, "segment");
      assert.equal(resSegKeep.clippedRightBy, "keep");

      // 6. Non-zero trigger span overlapping Keep edge ([4s, 7s] overlaps Keep [2s, 5s]) -> never overlaps Keep interior!
      const resOverlap = expandBoundedScope(st, rangeUs(4_000_000, 7_000_000), { radiusUs: 2_000_000 });
      assert.ok(resOverlap !== null);
      assert.deepEqual(resOverlap.scope, rangeUs(5_000_000, 9_000_000));
      assert.equal(resOverlap.clippedLeftBy, "keep");
      assert.equal(resOverlap.clippedRightBy, "radius");

      // 7. Song end clipping (when song end is NOT kept)
      s.free({ kind: "segment", segmentId: b2.rightSegmentId });
      const stUnkeptEnd = s.getState();
      const resEnd = expandBoundedScope(stUnkeptEnd, rangeUs(28_000_000, 28_000_000), { radiusUs: 5_000_000 });
      assert.ok(resEnd !== null);
      assert.deepEqual(resEnd.scope, rangeUs(23_000_000, 30_000_000));
      assert.equal(resEnd.clippedLeftBy, "radius");
      assert.equal(resEnd.clippedRightBy, "song_end");

      // 8. Absolute G10 invariant: across clipToSegment true/false and varied triggers, returned scope NEVER overlaps any Keep interior
      const kept = computeCompletionStatus(st).keptRanges;
      const probes = [
        rangeUs(0, 0), rangeUs(1_000_000, 1_000_000), rangeUs(2_000_000, 2_000_000),
        rangeUs(3_500_000, 3_500_000), rangeUs(5_000_000, 5_000_000), rangeUs(4_000_000, 9_000_000),
        rangeUs(10_000_000, 24_000_000), rangeUs(22_000_000, 22_000_000), rangeUs(30_000_000, 30_000_000),
      ];
      for (const clipToSegment of [true, false]) {
        for (const probe of probes) {
          const out = expandBoundedScope(st, probe, { clipToSegment });
          if (out === null) continue;
          assert.ok(out.scope.startUs < out.scope.endUs, "expanded scope must have positive width");
          for (const k of kept) {
            assert.equal(
              rangesOverlap(out.scope, k),
              false,
              `Expanded scope [${out.scope.startUs}, ${out.scope.endUs}] overlapped Keep [${k.startUs}, ${k.endUs}]`,
            );
          }
        }
      }
      assert.ok(b1.id);
    });
  });
});
