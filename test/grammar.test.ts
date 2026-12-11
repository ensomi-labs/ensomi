// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  GRAMMAR_SOLVE_DAG_TARGETS,
  KernelError,
  type OfferGroupCandidateWire,
  RHYTHM_GRAMMAR_IR_VERSION,
  type RenderedBeat,
  type RenderedGrammar,
  type RhythmGrammarDocument,
  RhythmGrammarStore,
  buildGrammarSolveRequest,
  computeGrammarSignature,
  createEmptyGrammarDocument,
  createGrammarSession,
  createKernelSession,
  entityId,
  evaluateProposalInState,
  expandBoundedScope,
  extractRejectedGrammarSignatures,
  isGrammarOfferTabued,
  isGrammarSignatureTabued,
  isOfferSuppressed,
  normalizeGrammarDocument,
  normalizeGrammarSignature,
  normalizeRational,
  projectInterval,
  rangeUs,
  renderGrammarToKernelDelta,
  sampleIndex,
  us,
  validateGrammarDocumentWire,
} from "../src/index.ts";

const SR = 44_100;

const makeAudio = (audioHash = "grammar_test", durationUs = 20_000_000, sampleRateHz = SR) => ({
  audioHash,
  sampleRateHz,
  sampleCount: sampleIndex(Math.round((durationUs / 1_000_000) * sampleRateHz)),
  durationUs: us(durationUs),
});

function makeSteadyDocAndRendered(opts: {
  readonly durationUs: number;
  readonly startUs: number;
  readonly periodUs: number;
  readonly count: number;
  readonly epochId?: string;
  readonly swingRatio?: number;
  readonly divisions?: readonly number[];
  readonly groupingSteps?: readonly number[];
  readonly breakRangeUs?: readonly [number, number];
  readonly standaloneAtUs?: number;
}): { readonly doc: RhythmGrammarDocument; readonly rendered: RenderedGrammar } {
  const epochId = opts.epochId ?? "ep1";
  const lastAt = opts.startUs + (opts.count - 1) * opts.periodUs;
  const beats: RenderedBeat[] = [];
  for (let q = 0; q < opts.count; q++) {
    const t = opts.startUs + q * opts.periodUs;
    if (opts.breakRangeUs !== undefined && t >= opts.breakRangeUs[0] && t <= opts.breakRangeUs[1]) continue;
    beats.push({
      epochId,
      q,
      atUs: us(t),
      sample: Math.floor((t * SR) / 1_000_000 + 0.5),
      holdUs: us(0),
      downbeat: q % 4 === 0 ? true : null,
      realization: "anchored",
      pAnchored: 0.9,
      dominantChannel: "transient_sharp",
      kind: "beat",
      isStandalone: false,
    });
  }
  if (opts.standaloneAtUs !== undefined) {
    beats.push({
      epochId: "sb_1",
      q: 0,
      atUs: us(opts.standaloneAtUs),
      sample: Math.floor((opts.standaloneAtUs * SR) / 1_000_000 + 0.5),
      holdUs: us(0),
      downbeat: null,
      realization: "anchored",
      pAnchored: 0.9,
      dominantChannel: "transient_sharp",
      kind: "beat",
      isStandalone: true,
    });
    beats.sort((a, b) => a.atUs - b.atUs);
  }

  const hasMicro =
    opts.swingRatio !== undefined || opts.divisions !== undefined || opts.groupingSteps !== undefined;
  const l1Timeline =
    opts.breakRangeUs !== undefined
      ? [
          ...(opts.breakRangeUs[0] > 0
            ? [
                {
                  kind: "pulse_epoch" as const,
                  id: epochId,
                  rangeUs: [us(0), us(opts.breakRangeUs[0])] as const,
                  regime: "auto" as const,
                  junctionFromPrev: "song_start" as const,
                  keyframes: [
                    { qRef: 0, atUs: us(opts.startUs), holdUs: us(0), interpToNext: "linear" as const, rampSkew: 0 },
                    {
                      qRef: Math.max(1, Math.floor((opts.breakRangeUs[0] - opts.startUs) / opts.periodUs)),
                      atUs: us(
                        opts.startUs +
                          Math.max(1, Math.floor((opts.breakRangeUs[0] - opts.startUs) / opts.periodUs)) * opts.periodUs,
                      ),
                      holdUs: us(0),
                      interpToNext: "linear" as const,
                      rampSkew: 0,
                    },
                  ],
                  tailBeatSpanUs: us(opts.periodUs),
                },
              ]
            : []),
          {
            kind: "break_span" as const,
            id: "brk_1",
            rangeUs: [us(opts.breakRangeUs[0]), us(opts.breakRangeUs[1])] as const,
          },
          ...(opts.standaloneAtUs !== undefined
            ? [
                {
                  kind: "standalone_beat" as const,
                  id: "sb_1",
                  atUs: us(opts.standaloneAtUs),
                  holdUs: us(0),
                  downbeat: null,
                },
              ]
            : []),
        ]
      : [
          {
            kind: "pulse_epoch" as const,
            id: epochId,
            rangeUs: [us(0), us(opts.durationUs)] as const,
            regime: "auto" as const,
            junctionFromPrev: "song_start" as const,
            keyframes: [
              { qRef: 0, atUs: us(opts.startUs), holdUs: us(0), interpToNext: "linear" as const, rampSkew: 0 },
              { qRef: opts.count - 1, atUs: us(lastAt), holdUs: us(0), interpToNext: "linear" as const, rampSkew: 0 },
            ],
            tailBeatSpanUs: us(opts.periodUs),
          },
        ];

  const doc: RhythmGrammarDocument = {
    version: RHYTHM_GRAMMAR_IR_VERSION,
    durationUs: us(opts.durationUs),
    sampleRateHz: SR,
    l0Gauges: {
      [epochId]: {
        epochId,
        scaleNum: 1,
        scaleDen: 1,
        phaseOffset: { num: 0, den: 1 },
        meter: null,
        downbeatModQ: null,
      },
    },
    l1Timeline,
    l2MicroSpans: hasMicro
      ? [
          {
            id: "ms_1",
            epochId,
            qStart: { num: 0, den: 1 },
            qEnd: { num: opts.count, den: 1 },
            divisions: opts.divisions ?? [2],
            swing: opts.swingRatio !== undefined ? { gridDiv: 1, ratio: opts.swingRatio } : null,
            grouping:
              opts.groupingSteps !== undefined
                ? { baseDivision: 2, steps: opts.groupingSteps, emitSubdivisions: false }
                : null,
            spanTuplets: [],
            microOverrides: [],
          },
        ]
      : [],
    l3HardLocks: { keepLocks: [], freePins: [], cueSnaps: [], unbeatLocks: [] },
  };

  const rendered: RenderedGrammar = {
    version: RHYTHM_GRAMMAR_IR_VERSION,
    durationUs: us(opts.durationUs),
    sampleRateHz: SR,
    beats,
    microEvents: [],
    breakRangesUs: opts.breakRangeUs !== undefined ? [[us(opts.breakRangeUs[0]), us(opts.breakRangeUs[1])]] : [],
    epochSummaries: [],
  };

  return { doc, rendered };
}

function makeCandidate(
  id: string,
  doc: RhythmGrammarDocument,
  rendered: RenderedGrammar,
  scope: readonly [number, number],
  opts?: {
    readonly base?: { readonly doc: RhythmGrammarDocument; readonly rendered: RenderedGrammar };
    readonly energy?: number;
    readonly summary?: string;
    readonly alternativeGroup?: string;
  },
): OfferGroupCandidateWire {
  const scopeUs = [us(scope[0]), us(scope[1])] as const;
  const signature = computeGrammarSignature(doc, rendered, scopeUs, opts?.base);
  return {
    offerGroupId: id,
    alternativeGroup: opts?.alternativeGroup ?? `grammar_reading:${scope[0]}-${scope[1]}`,
    doc,
    rendered,
    energy: opts?.energy ?? 1.0,
    energyBreakdown: { total: opts?.energy ?? 1.0 },
    signature,
    changeSummary: opts?.summary ?? id,
    operatorTrace: `trace:${id}`,
  };
}

describe("M1 Block 1: Rhythm-Grammar IR & 6 Kernel Seam Fixes", () => {
  describe("Wire IR Types & Runtime Validators", () => {
    it("normalizes valid rhythm-grammar-ir.v1 documents, reduces Rationals, and rejects forbidden deltaUs/beatOverrides", () => {
      assert.deepEqual(normalizeRational({ num: 6, den: 4 }), { num: 3, den: 2 });
      assert.deepEqual(normalizeRational({ num: -2, den: -4 }), { num: 1, den: 2 });

      const empty = createEmptyGrammarDocument(us(10_000_000));
      assert.deepEqual(validateGrammarDocumentWire(empty), []);
      const roundTrip = normalizeGrammarDocument(JSON.parse(JSON.stringify(empty)));
      assert.deepEqual(roundTrip, empty);

      const { doc } = makeSteadyDocAndRendered({
        durationUs: 10_000_000,
        startUs: 500_000,
        periodUs: 437_000, // ~137.3 BPM non-integer
        count: 20,
        swingRatio: 0.64,
        groupingSteps: [3, 3, 2],
      });
      assert.deepEqual(validateGrammarDocumentWire(doc), []);

      // Forbidden deltaUs collinearity must be rejected
      const badKf = JSON.parse(JSON.stringify(doc));
      badKf.l1Timeline[0].keyframes[0].deltaUs = 1500;
      assert.ok(validateGrammarDocumentWire(badKf).length > 0);

      // Forbidden beatOverrides must be rejected
      const badEpoch = JSON.parse(JSON.stringify(doc));
      badEpoch.l1Timeline[0].beatOverrides = [{ q: 1, deltaUs: 100 }];
      assert.ok(validateGrammarDocumentWire(badEpoch).length > 0);

      // Non-integer Us rejected
      const badFloat = JSON.parse(JSON.stringify(doc));
      badFloat.durationUs = 10_000_000.5;
      assert.ok(validateGrammarDocumentWire(badFloat).length > 0);
    });
  });

  describe("Seam-1 Fix: Counterfactual 4-Tuple Tabu (pure-deletion div2, break, L2-only swing)", () => {
    it("suppresses pure-deletion remove_beat-only div2 and pure-break offers across ReadStamp advances and clears completely on unreject", () => {
      const audio = makeAudio("seam1_div2", 10_000_000);
      const gs = createGrammarSession({ audio });
      const ks = gs.kernelSession;

      // Seed a 240 BPM (250ms) grid in [0.5s, 2.25s] (8 beats)
      const grid240 = [500_000, 750_000, 1_000_000, 1_250_000, 1_500_000, 1_750_000, 2_000_000, 2_250_000];
      const { stamp: s0 } = ks.withReadTracking((r) => r.beatsInRange(rangeUs(0, 3_000_000)));
      const [initOffer] = ks.publishOffers([
        {
          id: entityId("offer", "o_init240"),
          scope: { kind: "span", range: rangeUs(400_000, 2_400_000) },
          readStamp: s0,
          delta: {
            ops: grid240.map((t, i) => ({ kind: "upsert_beat" as const, id: entityId("beat", `b240_${i}`), atUs: us(t) })),
          },
        },
      ]);
      ks.acceptOffer(initOffer!.id);

      // Publish a PURE-DELETION div2 offer (remove_beat ONLY, zero upsert_beat!) removing odd beats
      const { stamp: s1 } = ks.withReadTracking((r) => r.beatsInRange(rangeUs(0, 3_000_000)));
      const [div2Offer] = ks.publishOffers([
        {
          id: entityId("offer", "o_pure_del_div2"),
          scope: { kind: "span", range: rangeUs(400_000, 2_400_000) },
          readStamp: s1,
          delta: {
            ops: [1, 3, 5, 7].map((i) => ({ kind: "remove_beat" as const, id: entityId("beat", `b240_${i}`) })),
          },
        },
      ]);
      ks.rejectOffer(div2Offer!.id);

      // Advance ReadStamp inside [0, 3s] with a coarse beat -> exact isOfferSuppressed expires!
      gs.placeCoarseBeat({ atUs: us(2_800_000) });
      assert.equal(isOfferSuppressed(div2Offer!.delta.ops, gs.getState()), false);

      // Counterfactual GrammarHypothesisSignature STILL captures the rejected 120 BPM (500ms) div2 reading!
      const rejSigs = extractRejectedGrammarSignatures(gs.seedState, gs.getState(), {
        scope: rangeUs(400_000, 2_400_000),
      });
      assert.equal(rejSigs.length, 1);
      assert.ok(rejSigs[0]!.warpSig !== null);
      assert.equal(rejSigs[0]!.warpSig!.pulsedBeatCount, 4);

      const { doc: doc120, rendered: rend120 } = makeSteadyDocAndRendered({
        durationUs: 10_000_000,
        startUs: 500_000,
        periodUs: 500_000,
        count: 4,
      });
      const sig120 = computeGrammarSignature(doc120, rend120, [us(400_000), us(2_400_000)]);
      assert.equal(isGrammarOfferTabued(sig120, rejSigs), true, "pure-deletion div2 must be tabued");

      // Also test pure-break rejection (remove_beat all beats in scope + update_segment break)
      const { stamp: s2 } = ks.withReadTracking((r) => r.beatsInRange(rangeUs(0, 3_000_000)));
      const [brkOffer] = ks.publishOffers([
        {
          id: entityId("offer", "o_pure_break"),
          scope: { kind: "span", range: rangeUs(400_000, 2_400_000) },
          readStamp: s2,
          delta: {
            ops: grid240.map((_, i) => ({ kind: "remove_beat" as const, id: entityId("beat", `b240_${i}`) })),
          },
        },
      ]);
      ks.rejectOffer(brkOffer!.id);
      gs.placeCoarseBeat({ atUs: us(2_900_000) });
      assert.equal(isOfferSuppressed(brkOffer!.delta.ops, gs.getState()), false);
      const rejWithBrk = extractRejectedGrammarSignatures(gs.seedState, gs.getState(), {
        scope: rangeUs(400_000, 2_400_000),
      });
      assert.equal(rejWithBrk.length, 2);
      const brkDoc = createEmptyGrammarDocument(us(10_000_000));
      const brkRendered: RenderedGrammar = {
        version: RHYTHM_GRAMMAR_IR_VERSION,
        durationUs: us(10_000_000),
        sampleRateHz: SR,
        beats: [],
        microEvents: [],
        breakRangesUs: [[us(0), us(10_000_000)]],
        epochSummaries: [],
      };
      const sigBrk = computeGrammarSignature(brkDoc, brkRendered, [us(400_000), us(2_400_000)]);
      assert.equal(isGrammarOfferTabued(sigBrk, rejWithBrk), true, "pure-break offer must be tabued");
      ks.unrejectOffer(brkOffer!.id);

      // Original 240 BPM (250ms) and off-phase 120 BPM (+250ms) must NOT be tabued
      const { doc: doc240, rendered: rend240 } = makeSteadyDocAndRendered({
        durationUs: 10_000_000,
        startUs: 500_000,
        periodUs: 250_000,
        count: 8,
      });
      assert.equal(
        isGrammarOfferTabued(computeGrammarSignature(doc240, rend240, [us(400_000), us(2_400_000)]), rejSigs),
        false,
      );

      // Unreject clears with 0.0 residual suppression
      ks.unrejectOffer(div2Offer!.id);
      const afterUnreject = extractRejectedGrammarSignatures(gs.seedState, gs.getState(), {
        scope: rangeUs(400_000, 2_400_000),
      });
      assert.equal(afterUnreject.length, 0);
      assert.equal(isGrammarOfferTabued(sig120, afterUnreject), false);
    });

    it("supports subspace-selective L2-only swing tabu without poisoning distinct swing ratios on the same L1 grid", () => {
      const audio = makeAudio("seam1_l2", 10_000_000);
      const gs = createGrammarSession({ audio });
      const scope = rangeUs(0, 6_000_000);

      // Base 120 BPM straight grid accepted
      const base = makeSteadyDocAndRendered({ durationUs: 10_000_000, startUs: 500_000, periodUs: 500_000, count: 10 });
      const initPub = gs.publishGrammarCandidates(
        [makeCandidate("g_base", base.doc, base.rendered, [0, 6_000_000], { summary: "120 BPM straight" })],
        scope,
      );
      gs.acceptOfferGroup(initPub.publishedGroupIds[0]!);

      // Two L2-only siblings on the EXACT same L1 beat grid: swing 0.67 vs swing 0.58
      const swing67 = makeSteadyDocAndRendered({
        durationUs: 10_000_000,
        startUs: 500_000,
        periodUs: 500_000,
        count: 10,
        swingRatio: 0.67,
      });
      const swing58 = makeSteadyDocAndRendered({
        durationUs: 10_000_000,
        startUs: 500_000,
        periodUs: 500_000,
        count: 10,
        swingRatio: 0.58,
      });
      const cand67 = makeCandidate("g_sw67", swing67.doc, swing67.rendered, [0, 6_000_000], {
        base,
        summary: "120 BPM swing 0.67",
      });
      const cand58 = makeCandidate("g_sw58", swing58.doc, swing58.rendered, [0, 6_000_000], {
        base,
        summary: "120 BPM swing 0.58",
      });
      assert.equal(cand67.signature.tabuLayer, "L2_only");
      assert.equal(cand58.signature.tabuLayer, "L2_only");

      const pubL2 = gs.publishGrammarCandidates([cand67, cand58], scope);
      assert.equal(pubL2.publishedGroupIds.length, 2);

      // Reject swing 0.67 -> swing 0.58 MUST remain actionable (not poisoned by empty delta.ops!)
      gs.rejectOfferGroup(pubL2.publishedGroupIds[0]!);
      const evalProp = evaluateProposalInState(gs.getState(), pubL2.proposal!);
      const g58Eval = evalProp.groups.find((g) => g.groupId === pubL2.publishedGroupIds[1]);
      assert.equal(g58Eval?.status, "ready", "distinct L2 sibling must stay ready after rejecting swing 0.67");

      // Advance ReadStamp via unrelated edit -> swing 0.67 remains tabued, swing 0.58 remains allowed!
      gs.placeCoarseBeat({ atUs: us(8_500_000) });
      const rejSigs = extractRejectedGrammarSignatures(gs.seedState, gs.getState(), {
        scope,
        offerPayloads: gs.grammarStore.getOfferPayloads(),
      });
      assert.equal(rejSigs.length, 1);
      assert.equal(rejSigs[0]!.tabuLayer, "L2_only");
      assert.equal(isGrammarOfferTabued(cand67.signature, rejSigs), true);
      assert.equal(isGrammarOfferTabued(cand58.signature, rejSigs), false);

      // Re-publishing [cand67, cand58] filters cand67 and keeps cand58!
      const repub = gs.publishGrammarCandidates([cand67, cand58], scope);
      assert.equal(repub.skippedTabuedCount, 1);
      assert.equal(repub.publishedGroupIds.length, 1);

      // Wire round-trip on signature matches exactly
      const normSig = normalizeGrammarSignature(JSON.parse(JSON.stringify(cand67.signature)));
      assert.equal(isGrammarSignatureTabued(normSig, rejSigs[0]!), true);
    });
  });

  describe("Seam-2 Fix: ID-Preserving renderGrammarToKernelDelta (Keep, Free Pin, Observe, BreakSpan)", () => {
    it("enforces Rule D1 (Keep zero-op), Rule D2 (Clamp identity preservation), Rule D3 (Observe touchedObserveIds), and BreakSpan sync with zero law errors", () => {
      const audio = makeAudio("seam2_delta", 12_000_000);
      const gs = createGrammarSession({ audio });

      // Put an approved Keep span [0, 3s] containing beats at 1.0s and 2.0s
      const bK1 = gs.freePinBeat({ atUs: us(1_000_000) });
      const bK2 = gs.freePinBeat({ atUs: us(2_000_000) });
      gs.keepRange({ startUs: us(0), endUs: us(3_000_000) });
      const keepBeforeProj = projectInterval(gs.getState(), us(0), us(3_000_000));

      // Free Pin at 5.0s and coarse observe beat at 6.025s (25ms noisy) inside un-kept [3s, 12s]
      const fp = gs.freePinBeat({ atUs: us(5_000_000) });
      const obs = gs.placeCoarseBeat({ atUs: us(6_025_000) });
      assert.ok(bK1.id && bK2.id);

      // Candidate doc has beats at 1s, 2s (inside Keep), 4s, 5s (Free Pin), 6s (refining 6.025s observe), and a BreakSpan [8s, 10s]
      const candDoc: RhythmGrammarDocument = {
        version: RHYTHM_GRAMMAR_IR_VERSION,
        durationUs: us(12_000_000),
        sampleRateHz: SR,
        l0Gauges: {
          ep1: { epochId: "ep1", scaleNum: 1, scaleDen: 1, phaseOffset: { num: 0, den: 1 }, meter: null, downbeatModQ: null },
        },
        l1Timeline: [
          {
            kind: "pulse_epoch",
            id: "ep1",
            rangeUs: [us(0), us(8_000_000)],
            regime: "auto",
            junctionFromPrev: "song_start",
            keyframes: [
              { qRef: 0, atUs: us(1_000_000), holdUs: us(0), interpToNext: "linear", rampSkew: 0 },
              { qRef: 5, atUs: us(6_000_000), holdUs: us(0), interpToNext: "linear", rampSkew: 0 },
            ],
            tailBeatSpanUs: us(1_000_000),
          },
          { kind: "break_span", id: "brk_8_10", rangeUs: [us(8_000_000), us(10_000_000)] },
          { kind: "standalone_beat", id: "sb_11", atUs: us(11_000_000), holdUs: us(0), downbeat: null },
        ],
        l2MicroSpans: [],
        l3HardLocks: {
          keepLocks: [],
          freePins: [{ beatId: `fp_5000000`, atUs: us(5_000_000) }],
          cueSnaps: [],
          unbeatLocks: [],
        },
      };
      const beatTimes = [1_000_000, 2_000_000, 4_000_000, 5_000_000, 6_000_000, 11_000_000];
      const candRendered: RenderedGrammar = {
        version: RHYTHM_GRAMMAR_IR_VERSION,
        durationUs: us(12_000_000),
        sampleRateHz: SR,
        beats: beatTimes.map((t, i) => ({
          epochId: t === 11_000_000 ? "sb_11" : "ep1",
          q: i,
          atUs: us(t),
          sample: Math.floor((t * SR) / 1_000_000 + 0.5),
          holdUs: us(0),
          downbeat: null,
          realization: "anchored",
          pAnchored: 0.9,
          dominantChannel: "transient_sharp",
          kind: "beat",
          isStandalone: t === 11_000_000,
        })),
        microEvents: [],
        breakRangesUs: [[us(8_000_000), us(10_000_000)]],
        epochSummaries: [],
      };

      const scope = rangeUs(3_000_000, 12_000_000);
      const compiled = renderGrammarToKernelDelta(gs.getState(), candDoc, candRendered, scope);

      // Rule D1 & D2: zero ops touching Keep beats or Free Pin
      assert.deepEqual(compiled.preservedClampIds, [fp.id]);
      assert.equal(compiled.delta.ops.some((op) => "id" in op && (op.id === bK1.id || op.id === bK2.id || op.id === fp.id)), false);
      // Rule D3: observe beat reused in place
      assert.deepEqual(compiled.matchedObserveIds, [obs.id]);

      // Publish, preview, and accept with ZERO PROTECTED_CLAMP / PROTECTED_KEEP errors!
      const cand = makeCandidate("g_main", candDoc, candRendered, [3_000_000, 12_000_000]);
      const pub = gs.publishGrammarCandidates([cand], scope);
      assert.equal(pub.publishedGroupIds.length, 1);
      const offerIds = pub.offerIdsByGroupId.get(pub.publishedGroupIds[0]!)!;
      const preview = gs.kernelSession.previewOffers(offerIds);
      assert.equal(preview.validation.valid, true, preview.validation.message);
      assert.deepEqual(preview.touchedObserveIds, [obs.id]);

      gs.acceptOfferGroup(pub.publishedGroupIds[0]!);
      assert.equal(projectInterval(gs.getState(), us(0), us(3_000_000)), keepBeforeProj, "0 us Keep invariance");
      assert.equal(gs.getState().beats.get(fp.id)?.atUs, 5_000_000, "0 us Free Pin invariance");
      assert.equal(gs.getState().beats.get(obs.id)?.atUs, 6_000_000, "Observe beat refined in place");
      assert.equal(
        gs.getState().segments.some((g) => g.startUs === 8_000_000 && g.endUs === 10_000_000 && g.regime === "break"),
        true,
        "BreakSpan synced to KernelState segment",
      );
    });
  });

  describe("Seam-3, Seam-4, Seam-5, Seam-6: Routing, Door Safety, Topology Scope, Multi-Reading & C4 Purity", () => {
    it("routes micro_assist beat-door triggers and retract/unreject to full GRAMMAR_SOLVE_DAG_TARGETS and runs progression through DagScheduler", async () => {
      const audio = makeAudio("seam3_route", 12_000_000);
      const ranNodes: string[] = [];
      const ks = createKernelSession({
        audio,
        specialists: {
          progression: (ctx) => {
            ranNodes.push(`progression:${ctx.lane}:${ctx.scope.startUs}-${ctx.scope.endUs}`);
            return [];
          },
          propagation: (ctx) => {
            ranNodes.push(`propagation:${ctx.lane}`);
            return [];
          },
        },
      });
      const gs = createGrammarSession({ audio, session: ks });

      // Seam-4: placeCoarseBeat commits intent "observe", NEVER accidental "clamp"
      const c1 = gs.placeCoarseBeat({ atUs: us(2_000_000) });
      assert.equal(gs.getState().beats.get(c1.id)?.intent, "observe");
      assert.ok(c1.grammarTrigger !== null);
      assert.equal(c1.grammarTrigger.lane, "micro_assist");
      assert.deepEqual(c1.grammarTrigger.targets, GRAMMAR_SOLVE_DAG_TARGETS);

      // Schedule micro_assist trigger -> MUST execute progression & propagation!
      const run = await gs.scheduleGrammarSolve(c1.grammarTrigger);
      assert.equal(run.cancelled, false);
      assert.equal(run.fencedOff, false);
      assert.ok(ranNodes.some((x) => x.startsWith("progression:micro_assist:")));
      assert.ok(ranNodes.includes("propagation:micro_assist"));

      // Move coarse, freePin, unbeat, boundary, undo, retract, unretract ALL emit GrammarSolveTrigger
      const mv = gs.moveBeatCoarse({ id: c1.id, atUs: us(2_050_000) });
      assert.equal(gs.getState().beats.get(c1.id)?.intent, "observe");
      assert.ok(mv.grammarTrigger !== null);

      const fp = gs.freePinBeat({ atUs: us(4_000_000) });
      assert.equal(gs.getState().beats.get(fp.id)?.intent, "clamp");
      assert.ok(fp.grammarTrigger !== null);

      const ub = gs.markUnbeat({ atUs: us(4_250_000) });
      assert.ok(ub.grammarTrigger !== null);

      const bnd = gs.placeBoundary({ atUs: us(6_000_000) });
      assert.ok(bnd.grammarTrigger !== null);

      const ret = gs.retract(ub.txId);
      assert.ok(ret.grammarTrigger !== null);
      const unret = gs.unretract(ub.txId);
      assert.ok(unret.grammarTrigger !== null);

      gs.dispose();
    });

    it("Seam-5: expandBoundedScope crosses un-clamped break boundaries when clipToSegment=false while clipping strictly at Keep and clamped Boundary", () => {
      const audio = makeAudio("seam5_topo", 25_000_000);
      const ks = createKernelSession({ audio });
      // Clamped boundaries at 4s and 18s; un-clamped model boundaries at 8s and 12s framing a stale break [8s, 12s]
      ks.placeBoundary({ atUs: us(4_000_000), intent: "clamp" });
      const b8 = ks.placeBoundary({ atUs: us(8_000_000), intent: null });
      const b12 = ks.placeBoundary({ atUs: us(12_000_000), intent: null });
      ks.placeBoundary({ atUs: us(18_000_000), intent: "clamp" });
      // Mark [8s, 12s] as break regime
      const breakSeg = ks.getState().segments.find((g) => g.startUs === 8_000_000 && g.endUs === 12_000_000)!;
      ks.setRegime({ segmentId: breakSeg.id, regime: "break" });
      // Keep [0, 2s]
      ks.keep({ kind: "span", startUs: us(0), endUs: us(2_000_000) });
      assert.ok(b8.id && b12.id);

      const st = ks.getState();
      // Default clipToSegment=true stays trapped inside [8s, 12s]
      const trapped = expandBoundedScope(st, rangeUs(10_000_000, 10_000_000));
      assert.deepEqual(trapped?.scope, rangeUs(8_000_000, 12_000_000));

      // Topology mode { clipToSegment: false, clipToClampedBoundary: true } crosses 8s & 12s, clips at 4s & 18s!
      const topo = expandBoundedScope(st, rangeUs(10_000_000, 10_000_000), {
        radiusUs: 10_000_000,
        clipToSegment: false,
        clipToClampedBoundary: true,
      });
      assert.ok(topo !== null);
      assert.deepEqual(topo.scope, rangeUs(4_000_000, 18_000_000));
      assert.equal(topo.clippedLeftBy, "clamped_boundary");
      assert.equal(topo.clippedRightBy, "clamped_boundary");

      // Tighter Keep [0, 6s] overrides clamped boundary at 4s
      ks.keep({ kind: "span", startUs: us(0), endUs: us(6_000_000) });
      const withKeep = expandBoundedScope(ks.getState(), rangeUs(10_000_000, 10_000_000), {
        radiusUs: 10_000_000,
        clipToSegment: false,
        clipToClampedBoundary: true,
      });
      assert.deepEqual(withKeep?.scope, rangeUs(6_000_000, 18_000_000));
      assert.equal(withKeep?.clippedLeftBy, "keep");
      assert.equal(withKeep?.clippedRightBy, "clamped_boundary");
    });

    it("Seam-6 & C4 Purity: publishes competing multi-reading sibling OfferGroups and yields bit-exact identical GrammarSolveRequest after out-of-order retract/unretract/unreject", () => {
      const audio = makeAudio("seam6_purity", 12_000_000);
      const scope = rangeUs(0, 12_000_000);
      const r120 = makeSteadyDocAndRendered({ durationUs: 12_000_000, startUs: 500_000, periodUs: 500_000, count: 20 });
      const r240 = makeSteadyDocAndRendered({ durationUs: 12_000_000, startUs: 500_000, periodUs: 250_000, count: 40 });
      const cand120 = makeCandidate("g120", r120.doc, r120.rendered, [0, 12_000_000], {
        energy: 1.0,
        summary: "120.0 BPM",
      });
      const cand240 = makeCandidate("g240", r240.doc, r240.rendered, [0, 12_000_000], {
        energy: 1.4,
        summary: "240.0 BPM",
      });
      const cand120WithAlt: OfferGroupCandidateWire = {
        ...cand120,
        altReadings: [
          {
            label: "240.0 BPM",
            scopeUs: [us(0), us(12_000_000)],
            energyDelta: 0.4,
            signatureKey: cand240.signature.key,
            patch: {},
          },
        ],
      };

      // Session A: messy history with retracted coarse beat, retracted freePin, rejected+unrejected offer
      const gsA = createGrammarSession({ audio });
      const junk1 = gsA.placeCoarseBeat({ atUs: us(11_400_000) });
      const junk2 = gsA.freePinBeat({ atUs: us(11_800_000) });
      gsA.retract(junk1.txId);
      const realCoarse = gsA.placeCoarseBeat({ atUs: us(1_512_000) });
      const realPin = gsA.freePinBeat({ atUs: us(5_000_000) });
      const pubA = gsA.publishGrammarCandidates([cand120WithAlt, cand240], rangeUs(0, 10_500_000));
      assert.equal(evaluateProposalInState(gsA.getState(), pubA.proposal!).status, "needs_selection");
      gsA.rejectOfferGroup(pubA.publishedGroupIds[1]!);
      gsA.unrejectOfferGroup(pubA.publishedGroupIds[1]!);
      gsA.acceptOfferGroup(pubA.publishedGroupIds[0]!);
      // Accepting group 0 invalidates competing sibling group 1 and preserves altReadings
      assert.equal(gsA.getAltReadings().length, 1);
      assert.equal(gsA.getAltReadings()[0]!.label, "240.0 BPM");
      // Out-of-order retract of junk2 (outside offer scope [0, 10.5s] so acceptOfferGroup survives!)
      gsA.retract(junk2.txId);
      assert.equal(gsA.getState().orphanedTxIds.size, 0);
      assert.ok(realCoarse.id && realPin.id);

      // Session B: clean counterfactual history with ONLY the surviving actions (different EntityId / Revision counters!)
      const gsB = createGrammarSession({ audio });
      gsB.placeCoarseBeat({ atUs: us(1_512_000) });
      gsB.freePinBeat({ atUs: us(5_000_000) });
      const pubB = gsB.publishGrammarCandidates([cand120WithAlt, cand240], rangeUs(0, 10_500_000));
      gsB.acceptOfferGroup(pubB.publishedGroupIds[0]!);

      // Kernel counters strictly differ (junk bumped nextEntityCounter / nextTxId in A)
      assert.ok(gsA.getState().nextEntityCounter > gsB.getState().nextEntityCounter);
      assert.ok(gsA.getState().nextTxId > gsB.getState().nextTxId);

      // Yet counter-stripped GrammarSolveRequest & folded RhythmGrammarDocument are BIT-EXACT IDENTICAL!
      const reqA = buildGrammarSolveRequest(gsA.seedState, gsA.getState(), gsA.grammarStore, rangeUs(5_000_000, 5_000_000));
      const reqB = buildGrammarSolveRequest(gsB.seedState, gsB.getState(), gsB.grammarStore, rangeUs(5_000_000, 5_000_000));
      assert.ok(reqA !== null && reqB !== null);
      assert.deepEqual(reqA.baseDoc, reqB.baseDoc);
      assert.deepEqual(reqA.activeDoors, reqB.activeDoors);
      assert.deepEqual(reqA.rejectedSignatures, reqB.rejectedSignatures);
      assert.deepEqual(reqA.recentEdits, reqB.recentEdits);
      assert.deepEqual(reqA, reqB);
    });
  });

  describe("Tier-0 Surgical Cut Regressions (#3, #4, #6, #7, N1, N2, Sideband, cueSnapBeat)", () => {
    it("#3: Rule D3 clears intent on accepted observe beats (preventing coarseBeats feedback poisoning) while preserving touchedObserveIds and restoring intent: observe on undo & retract", () => {
      const audio = makeAudio("tier0_rule_d3", 12_000_000);
      const gs = createGrammarSession({ audio });

      // Two coarse beats: one slightly offset (refined by solver), one landing on exact same atUs!
      const obsMoved = gs.placeCoarseBeat({ atUs: us(2_025_000) });
      const obsExact = gs.placeCoarseBeat({ atUs: us(4_000_000) });
      assert.equal(gs.getState().beats.get(obsMoved.id)?.intent, "observe");
      assert.equal(gs.getState().beats.get(obsExact.id)?.intent, "observe");

      const steady = makeSteadyDocAndRendered({ durationUs: 12_000_000, startUs: 500_000, periodUs: 500_000, count: 20 });
      const scope = rangeUs(0, 12_000_000);
      const cand = makeCandidate("g_d3", steady.doc, steady.rendered, [0, 12_000_000]);
      const pub = gs.publishGrammarCandidates([cand], scope);
      const offerIds = pub.offerIdsByGroupId.get(pub.publishedGroupIds[0]!)!;

      // Before accept: previewOffersInState reports BOTH matched observe beats in touchedObserveIds
      const preview = gs.kernelSession.previewOffers(offerIds);
      assert.equal(preview.validation.valid, true, preview.validation.message);
      assert.ok(preview.touchedObserveIds.includes(obsMoved.id));
      assert.ok(preview.touchedObserveIds.includes(obsExact.id));

      // Accept offer: BOTH beats become regular offer beats with intent === undefined
      const accRes = gs.acceptOfferGroup(pub.publishedGroupIds[0]!);
      assert.equal(gs.getState().beats.get(obsMoved.id)?.intent, undefined);
      assert.equal(gs.getState().beats.get(obsMoved.id)?.provenance.kind, "offer");
      assert.equal(gs.getState().beats.get(obsExact.id)?.intent, undefined);
      assert.equal(gs.getState().beats.get(obsExact.id)?.provenance.kind, "offer");

      // Next solve request MUST have activeDoors.coarseBeats === [] (zero feedback poisoning!)
      const reqAfterAccept = gs.buildSolveRequest(rangeUs(5_000_000, 5_000_000));
      assert.ok(reqAfterAccept !== null);
      assert.deepEqual(reqAfterAccept.activeDoors.coarseBeats, []);

      // Undo cleanly restores intent === "observe" & provenance === "user"
      gs.undo();
      assert.equal(gs.getState().beats.get(obsMoved.id)?.intent, "observe");
      assert.equal(gs.getState().beats.get(obsMoved.id)?.provenance.kind, "user");
      assert.equal(gs.getState().beats.get(obsExact.id)?.intent, "observe");
      assert.equal(gs.getState().beats.get(obsExact.id)?.atUs, 4_000_000);
      const reqAfterUndo = gs.buildSolveRequest(rangeUs(5_000_000, 5_000_000));
      assert.deepEqual(reqAfterUndo?.activeDoors.coarseBeats, [{ atUs: us(2_025_000) }, { atUs: us(4_000_000) }]);

      // Redo then retract accept tx -> ALSO restores intent === "observe" cleanly!
      gs.redo();
      assert.equal(gs.getState().beats.get(obsMoved.id)?.intent, undefined);
      gs.retract(accRes.txId);
      assert.equal(gs.getState().beats.get(obsMoved.id)?.intent, "observe");
      assert.equal(gs.getState().beats.get(obsMoved.id)?.provenance.kind, "user");
      assert.equal(gs.getState().beats.get(obsExact.id)?.intent, "observe");
    });

    it("#4: renderGrammarToKernelDelta coalesces <= 2 us standalone-beat break gaps and Keep-adjacent 1 us gaps without creating 0.000 s sliver segments", () => {
      const audio = makeAudio("tier0_slivers", 16_000_000);
      const gs = createGrammarSession({ audio });
      gs.placeBoundary({ atUs: us(4_000_000), intent: "clamp" });
      const segLeft = gs.getState().segments.find((g) => g.startUs === 0 && g.endUs === 4_000_000)!;
      gs.keepSegment({ segmentId: segLeft.id });

      // L1Timeline has break [4_000_001, 7_999_999], standalone at 8_000_000, break [8_000_001, 12_000_000]
      const candDoc: RhythmGrammarDocument = {
        version: RHYTHM_GRAMMAR_IR_VERSION,
        durationUs: us(16_000_000),
        sampleRateHz: SR,
        l0Gauges: {},
        l1Timeline: [
          { kind: "break_span", id: "brk_kept", rangeUs: [us(0), us(4_000_000)], lockedByKeepSpanId: "keep_0_4000000" },
          { kind: "break_span", id: "brk_pre_sb", rangeUs: [us(4_000_001), us(7_999_999)] },
          { kind: "standalone_beat", id: "sb_8s", atUs: us(8_000_000), holdUs: us(0), downbeat: null },
          { kind: "break_span", id: "brk_post_sb", rangeUs: [us(8_000_001), us(12_000_000)] },
          { kind: "break_span", id: "brk_touch", rangeUs: [us(12_000_000), us(14_000_000)] },
        ],
        l2MicroSpans: [],
        l3HardLocks: { keepLocks: [], freePins: [], cueSnaps: [], unbeatLocks: [] },
      };
      const candRendered: RenderedGrammar = {
        version: RHYTHM_GRAMMAR_IR_VERSION,
        durationUs: us(16_000_000),
        sampleRateHz: SR,
        beats: [
          {
            epochId: "sb_8s",
            q: 0,
            atUs: us(8_000_000),
            sample: Math.floor((8_000_000 * SR) / 1_000_000 + 0.5),
            holdUs: us(0),
            downbeat: null,
            realization: "anchored",
            pAnchored: 0.9,
            dominantChannel: "transient_sharp",
            kind: "beat",
            isStandalone: true,
          },
        ],
        microEvents: [],
        breakRangesUs: [
          [us(4_000_001), us(7_999_999)],
          [us(8_000_001), us(12_000_000)],
          [us(12_000_000), us(14_000_000)],
        ],
        epochSummaries: [],
      };
      const scope = rangeUs(4_000_000, 16_000_000);
      const cand = makeCandidate("g_brk", candDoc, candRendered, [4_000_000, 16_000_000]);
      const pub = gs.publishGrammarCandidates([cand], scope);
      gs.acceptOfferGroup(pub.publishedGroupIds[0]!);

      const segs = gs.getState().segments;
      for (const seg of segs) {
        assert.ok(seg.endUs - seg.startUs > 1_000, `Unexpected sliver segment created: [${seg.startUs}, ${seg.endUs}] regime=${seg.regime}`);
      }
      assert.ok(segs.some((g) => g.startUs === 4_000_000 && g.endUs === 14_000_000 && g.regime === "break"));
    });

    it("#6: buildGrammarSolveRequest filters activeDoors.{coarseBeats, freePins, cueSnaps, unbeats, clampedBoundaries} strictly to [scope.startUs, scope.endUs] while preserving full-song keepLocks", () => {
      const audio = makeAudio("tier0_scope_filter", 24_000_000);
      const gs = createGrammarSession({ audio });

      // Clamped boundary at 12s splits [0, 12s] from [12s, 24s]
      gs.placeBoundary({ atUs: us(12_000_000), intent: "clamp" });
      gs.placeBoundary({ atUs: us(18_000_000), intent: "clamp" });
      // Keep span outside scope [20s, 24s]
      gs.keepRange({ startUs: us(20_000_000), endUs: us(24_000_000) });

      // In-scope doors (<= 12s)
      gs.placeCoarseBeat({ atUs: us(3_000_000) });
      gs.freePinBeat({ atUs: us(5_000_000) });
      const bIn = gs.placeCoarseBeat({ atUs: us(7_000_000) });
      gs.cueSnapBeat({
        bar: { kind: "beat", id: bIn.id },
        candidate: { role: "transient_attack", atUs: us(7_000_000), confidence: 0.9 },
      });
      gs.markUnbeat({ atUs: us(9_000_000) });

      // Out-of-scope doors (> 12s)
      gs.placeCoarseBeat({ atUs: us(14_000_000) });
      gs.freePinBeat({ atUs: us(15_000_000) });
      const bOut = gs.placeCoarseBeat({ atUs: us(16_000_000) });
      gs.cueSnapBeat({
        bar: { kind: "beat", id: bOut.id },
        candidate: { role: "transient_attack", atUs: us(16_000_000), confidence: 0.9 },
      });
      gs.markUnbeat({ atUs: us(17_000_000) });

      const req = gs.buildSolveRequest(rangeUs(6_000_000, 6_000_000));
      assert.ok(req !== null);
      assert.deepEqual(req.scopeUs, [us(0), us(12_000_000)]);
      assert.deepEqual(req.activeDoors.coarseBeats.map((x) => x.atUs), [us(3_000_000)]);
      assert.deepEqual(req.activeDoors.freePins.map((x) => x.atUs), [us(5_000_000)]);
      assert.deepEqual(req.activeDoors.cueSnaps.map((x) => x.atUs), [us(7_000_000)]);
      assert.deepEqual(req.activeDoors.unbeats.map((x) => x.atUs), [us(9_000_000)]);
      assert.deepEqual(req.activeDoors.clampedBoundaries.map((x) => x.atUs), [us(12_000_000)]);
      // Full-song KeepLocks remain present so global 0 us Keep invariance always validates all Kept spans
      assert.equal(req.activeDoors.keepLocks.length, 1);
      assert.deepEqual(req.activeDoors.keepLocks[0]!.rangeUs, [us(20_000_000), us(24_000_000)]);
    });

    it("#7 & Sideband: defaults Keep verifiedLayers to [beats, micro], honors explicit [beats] override, and round-trips RhythmGrammarStore exportSideband/hydrateSideband through JSON", () => {
      const audio = makeAudio("tier0_sideband", 16_000_000);
      const gs = createGrammarSession({ audio });
      const r120 = makeSteadyDocAndRendered({ durationUs: 16_000_000, startUs: 500_000, periodUs: 500_000, count: 30, swingRatio: 0.62 });
      const cand = makeCandidate("g1", r120.doc, r120.rendered, [0, 16_000_000], { summary: "120.0 BPM swing" });
      const pub = gs.publishGrammarCandidates(
        [{ ...cand, altReadings: [{ label: "60.0 BPM", scopeUs: [us(0), us(16_000_000)], energyDelta: 1.5, signatureKey: "alt", patch: {} }] }],
        rangeUs(0, 16_000_000),
      );
      gs.acceptOfferGroup(pub.publishedGroupIds[0]!);

      // Default Keep -> ["beats", "micro"]; explicit override on disjoint range -> ["beats"] ONLY
      gs.keepRange({ startUs: us(0), endUs: us(4_000_000) });
      gs.keepRange({ startUs: us(5_000_000), endUs: us(8_000_000), verifiedLayers: ["beats"] });

      const req = gs.buildSolveRequest(rangeUs(12_000_000, 12_000_000));
      assert.ok(req !== null);
      const kl0 = req.activeDoors.keepLocks.find((k) => k.rangeUs[0] === 0 && k.rangeUs[1] === 4_000_000);
      const kl1 = req.activeDoors.keepLocks.find((k) => k.rangeUs[0] === 5_000_000 && k.rangeUs[1] === 8_000_000);
      assert.deepEqual(kl0?.verifiedLayers, ["beats", "micro"]);
      assert.deepEqual(kl1?.verifiedLayers, ["beats"]);

      // Export -> JSON roundtrip -> hydrate into fresh RhythmGrammarStore
      const rawJson = JSON.stringify(gs.grammarStore.exportSideband());
      const hydrated = new RhythmGrammarStore(gs.grammarStore.seedDoc);
      hydrated.hydrateSideband(JSON.parse(rawJson));
      const foldedOrig = gs.grammarStore.foldFromState(gs.getState());
      const foldedHyd = hydrated.foldFromState(gs.getState());
      assert.deepEqual(foldedHyd, foldedOrig);
      assert.deepEqual(hydrated.getProposalAltReadings(pub.proposal!.id), gs.grammarStore.getProposalAltReadings(pub.proposal!.id));
    });

    it("N1: sideband-less zero-op (L2_only) rejection skips counterfactual macro fallback and never self-poisons L0_L1", () => {
      const audio = makeAudio("tier0_n1_tabu", 12_000_000);
      const gs = createGrammarSession({ audio });
      const scope = rangeUs(0, 12_000_000);
      const base = makeSteadyDocAndRendered({ durationUs: 12_000_000, startUs: 500_000, periodUs: 500_000, count: 20 });
      const sw62 = makeSteadyDocAndRendered({ durationUs: 12_000_000, startUs: 500_000, periodUs: 500_000, count: 20, swingRatio: 0.62 });

      const pubBase = gs.publishGrammarCandidates([makeCandidate("g_base", base.doc, base.rendered, [0, 12_000_000])], scope);
      gs.acceptOfferGroup(pubBase.publishedGroupIds[0]!);

      // L2_only swing candidate produces delta.ops = [] on identical beats
      const candSw = makeCandidate("g_sw62", sw62.doc, sw62.rendered, [0, 12_000_000], { base });
      assert.equal(candSw.signature.tabuLayer, "L2_only");
      const pubSw = gs.publishGrammarCandidates([candSw], scope);
      const swOfferId = pubSw.offerIdsByGroupId.get(pubSw.publishedGroupIds[0]!)![0]!;
      assert.equal(gs.getState().offers.get(swOfferId)?.delta.ops.length, 0);

      gs.rejectOfferGroup(pubSw.publishedGroupIds[0]!);
      // isOfferSuppressed([], state) === false (matching spec/kernel.qnt:365)
      assert.equal(isOfferSuppressed([], gs.getState()), false);

      // WITH sideband payloads: returns exact L2_only signature
      const withSideband = extractRejectedGrammarSignatures(gs.seedState, gs.getState(), {
        scope,
        offerPayloads: gs.grammarStore.getOfferPayloads(),
      });
      assert.equal(withSideband.length, 1);
      assert.equal(withSideband[0]!.tabuLayer, "L2_only");

      // WITHOUT sideband payloads: MUST NOT project empty ops as L0_L1 macro tabu!
      const withoutSideband = extractRejectedGrammarSignatures(gs.seedState, gs.getState(), { scope });
      assert.deepEqual(withoutSideband, []);
    });

    it("N2: active-span Legendre WarpSig resists BreakSpan parabolic explosion, uses exact mean for n<=2, and preserves 180-deg PhaseSig separation", () => {
      // 16 s scope where beats occupy ONLY [0.5s, 4.0s] at 120 BPM (500 ms) and [4.2s, 16.0s] is a BreakSpan!
      const brkDoc = makeSteadyDocAndRendered({
        durationUs: 16_000_000,
        startUs: 500_000,
        periodUs: 500_000,
        count: 30,
        breakRangeUs: [4_200_000, 16_000_000],
      });
      const sigBrk = computeGrammarSignature(brkDoc.doc, brkDoc.rendered, [us(0), us(16_000_000)]);
      assert.ok(sigBrk.warpSig !== null);
      const estBpm = 60_000_000 / 2 ** sigBrk.warpSig.c0MeanLog2Ibi;
      assert.ok(Math.abs(estBpm - 120.0) < 0.5, `Expected ~120.0 BPM despite trailing BreakSpan, got ${estBpm}`);

      // n == 2 IBIs: exact mean log2(IBI)
      const twoIbi = makeSteadyDocAndRendered({ durationUs: 10_000_000, startUs: 500_000, periodUs: 500_000, count: 3 });
      const sigTwo = computeGrammarSignature(twoIbi.doc, twoIbi.rendered, [us(0), us(10_000_000)]);
      assert.ok(sigTwo.warpSig !== null);
      assert.ok(Math.abs(sigTwo.warpSig.c0MeanLog2Ibi - Math.log2(500_000)) < 1e-4);

      // PhaseSig still separates 1x:0 vs 1x:+1/2 by ~0.50!
      const p0 = makeSteadyDocAndRendered({ durationUs: 16_000_000, startUs: 250_000, periodUs: 500_000, count: 30 });
      const pHalf = makeSteadyDocAndRendered({ durationUs: 16_000_000, startUs: 500_000, periodUs: 500_000, count: 30 });
      const s0 = computeGrammarSignature(p0.doc, p0.rendered, [us(0), us(16_000_000)]);
      const sH = computeGrammarSignature(pHalf.doc, pHalf.rendered, [us(0), us(16_000_000)]);
      assert.ok(s0.phaseSig !== null && sH.phaseSig !== null);
      const rawDiff = Math.abs(s0.phaseSig.warpNormalizedPhase01 - sH.phaseSig.warpNormalizedPhase01);
      const circDiff = Math.min(rawDiff, 1.0 - rawDiff);
      assert.ok(Math.abs(circDiff - 0.5) < 0.05, `Expected ~0.5 phase diff, got ${circDiff}`);
    });

    it("cueSnapBeat handles empty Sound layer safely (auto-creates Sound for explicit candidate, abstains when auto-resolving, throws MISSING_ENTITY on bad soundId)", () => {
      const audio = makeAudio("tier0_cuesnap_empty", 10_000_000);
      const gs = createGrammarSession({ audio });
      assert.equal(gs.getState().sounds.size, 0);

      const b1 = gs.placeCoarseBeat({ atUs: us(2_000_000) });
      // 1) Auto-resolve with empty Sound layer -> safe abstain (snapped: false, no throw)
      const abst = gs.cueSnapBeat({ bar: { kind: "beat", id: b1.id }, maxDistanceUs: 100_000 });
      assert.equal(abst.snapped, false);
      assert.equal(abst.createdSound, false);

      // 2) Explicit onset candidate with empty Sound layer -> auto-creates Sound and clamps beat!
      const snapped = gs.cueSnapBeat({
        bar: { kind: "beat", id: b1.id },
        candidate: { role: "transient_attack", atUs: us(2_015_000), confidence: 0.92 },
      });
      assert.equal(snapped.snapped, true);
      assert.equal(snapped.createdSound, true);
      assert.equal(gs.getState().sounds.size, 1);
      assert.equal(gs.getState().beats.get(b1.id)?.intent, "clamp");
      assert.equal(gs.getState().beats.get(b1.id)?.boundTo?.soundId, snapped.soundId);

      // 3) Explicit missing soundId -> throws typed KernelError("MISSING_ENTITY")
      assert.throws(
        () => gs.cueSnapBeat({ bar: { kind: "beat", id: b1.id }, soundId: entityId("sound", "nonexistent") }),
        (err: unknown) => err instanceof KernelError && err.code === "MISSING_ENTITY",
      );
    });
  });
});
