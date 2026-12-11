/**
 * Beat-grid & Counterfactual 4-Tuple Rhythm-Grammar Hypothesis Tabu Helpers.
 *
 * Preserves the legacy v0 steady-pulse coarse beat-grid exports (`computeBeatGridSignature`,
 * `extractRejectedSignatures`, `isSignatureTabued`) for backward compatibility, and provides
 * Seam-1 fixed counterfactual 4-tuple `GrammarHypothesisSignature` computation and
 * subspace-selective matching (`computeGrammarSignature`, `projectOfferDeltaCounterfactually`,
 * `extractRejectedGrammarSignatures`, `isGrammarSignatureTabued`, `isGrammarOfferTabued`)
 * mirroring frozen `M0` `intent_and_tabu.py`.
 */
import type {
  GrammarHypothesisSignature,
  L1PulseEpoch,
  MicroSigItem,
  OfferGrammarPayload,
  PhaseSig,
  Rational,
  RenderedGrammar,
  RhythmGrammarDocument,
  TabuLayer,
  TopoFermataHoldSig,
  TopoPhaseResetSig,
  TopoSig,
  WarpSig,
} from "../grammar/types.ts";
import { applyDelta, createInitialKernelState, extractRecentEdits } from "../kernel/engine.ts";
import {
  type BeatId,
  type DeltaOp,
  type JournalEntry,
  type KernelState,
  type OfferId,
  type PublishedOfferRecord,
  type RangeUs,
  type SegmentRegime,
  type StateDelta,
  type Us,
  us,
} from "../types/index.ts";

export interface BeatGridSignatureOptions {
  readonly periodBinPct?: number;
  readonly phaseBinUs?: number;
}

export interface BeatGridSignature {
  readonly medianPeriodBin: number;
  readonly phaseModPeriodBin: number;
  readonly beatCountBucket: number;
  readonly medianPeriodUs: Us;
  readonly phaseModPeriodUs: Us;
  readonly beatCount: number;
  readonly periodBinPct: number;
  readonly phaseBinUs: number;
  readonly key: string;
  readonly sourceOfferId?: OfferId;
}

const DEFAULT_PERIOD_BIN_PCT = 3;
const DEFAULT_PHASE_BIN_US = 20_000;

export function computeBeatGridSignature(
  beatsUs: readonly Us[],
  opts?: BeatGridSignatureOptions,
): BeatGridSignature | null {
  if (beatsUs.length < 2) return null;

  const periodBinPct = opts?.periodBinPct !== undefined && opts.periodBinPct > 0 ? opts.periodBinPct : DEFAULT_PERIOD_BIN_PCT;
  const phaseBinUs = opts?.phaseBinUs !== undefined && opts.phaseBinUs > 0 ? opts.phaseBinUs : DEFAULT_PHASE_BIN_US;

  const sorted = [...beatsUs].sort((a, b) => a - b);
  const ibis: number[] = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const dt = sorted[i + 1]! - sorted[i]!;
    if (dt > 0) ibis.push(dt);
  }
  if (ibis.length === 0) return null;

  ibis.sort((a, b) => a - b);
  const mid = Math.floor(ibis.length / 2);
  const medianPeriodFloat = ibis.length % 2 === 1 ? ibis[mid]! : (ibis[mid - 1]! + ibis[mid]!) / 2;
  const medianPeriodUs = us(Math.max(1, Math.round(medianPeriodFloat)));

  let sumSin = 0;
  let sumCos = 0;
  for (const t of sorted) {
    const angle = (2 * Math.PI * (t % medianPeriodFloat)) / medianPeriodFloat;
    sumSin += Math.sin(angle);
    sumCos += Math.cos(angle);
  }
  let rawPhase: number;
  if (Math.hypot(sumSin, sumCos) < 1e-9) {
    rawPhase = sorted[0]! % medianPeriodFloat;
  } else {
    const meanAngle = Math.atan2(sumSin, sumCos);
    const normAngle = meanAngle < 0 ? meanAngle + 2 * Math.PI : meanAngle;
    rawPhase = (normAngle / (2 * Math.PI)) * medianPeriodFloat;
  }
  const phaseModPeriodUs = us(Math.round(rawPhase) % medianPeriodUs);

  const logBase = Math.log(1 + periodBinPct / 100);
  const medianPeriodBin = Math.round(Math.log(medianPeriodUs) / logBase);
  const effectivePhaseBinUs = Math.max(1, Math.min(phaseBinUs, Math.floor(medianPeriodUs / 8)));
  const numPhaseBins = Math.max(8, Math.round(medianPeriodUs / effectivePhaseBinUs));
  const phaseModPeriodBin = Math.round((phaseModPeriodUs / medianPeriodUs) * numPhaseBins) % numPhaseBins;
  const beatCount = sorted.length;
  const beatCountBucket = Math.floor(Math.log2(beatCount));
  const key = `${medianPeriodBin}:${phaseModPeriodBin}:${beatCountBucket}`;

  return {
    medianPeriodBin,
    phaseModPeriodBin,
    beatCountBucket,
    medianPeriodUs,
    phaseModPeriodUs,
    beatCount,
    periodBinPct,
    phaseBinUs,
    key,
  };
}

function extractBeatTimesFromOps(ops: readonly DeltaOp[], scope?: RangeUs): readonly Us[] {
  const out: Us[] = [];
  for (const op of ops) {
    if (op.kind !== "upsert_beat") continue;
    if (scope !== undefined && (op.atUs < scope.startUs || op.atUs > scope.endUs)) continue;
    out.push(op.atUs);
  }
  return out;
}

export function extractRejectedSignatures(
  state: KernelState,
  scope?: RangeUs,
  opts?: BeatGridSignatureOptions,
): readonly BeatGridSignature[] {
  const out: BeatGridSignature[] = [];
  const seenOfferIds = new Set<OfferId>();

  const pushFromOps = (offerId: OfferId, ops: readonly DeltaOp[]): void => {
    if (seenOfferIds.has(offerId)) return;
    seenOfferIds.add(offerId);
    const beatsUs = extractBeatTimesFromOps(ops, scope);
    const sig = computeBeatGridSignature(beatsUs, opts);
    if (sig !== null) out.push({ ...sig, sourceOfferId: offerId });
  };

  if (state.journal.length > 0) {
    const edits = extractRecentEdits(createInitialKernelState(state.audio), state);
    for (const edit of edits) {
      if (edit.kind !== "reject_offers") continue;
      for (const rej of edit.rejectedOffers) {
        pushFromOps(rej.id, rej.delta.ops);
      }
    }
  }

  for (const sup of state.suppressedRejections) {
    pushFromOps(sup.offerId, sup.ops);
  }

  return out;
}

export function isSignatureTabued(
  candidateBeatsUs: readonly Us[],
  rejectedSignatures: readonly BeatGridSignature[],
  opts?: BeatGridSignatureOptions,
): boolean {
  if (rejectedSignatures.length === 0) return false;
  const cand = computeBeatGridSignature(candidateBeatsUs, opts);
  if (cand === null) return false;

  for (const rej of rejectedSignatures) {
    if (
      cand.periodBinPct === rej.periodBinPct &&
      cand.phaseBinUs === rej.phaseBinUs &&
      cand.medianPeriodBin === rej.medianPeriodBin &&
      cand.phaseModPeriodBin === rej.phaseModPeriodBin &&
      cand.beatCountBucket === rej.beatCountBucket
    ) {
      return true;
    }

    const periodTol = Math.min(cand.periodBinPct, rej.periodBinPct) / 100;
    const periodRelDiff =
      Math.abs(cand.medianPeriodUs - rej.medianPeriodUs) / Math.max(cand.medianPeriodUs, rej.medianPeriodUs);
    if (periodRelDiff > periodTol) continue;

    const refPeriod = (cand.medianPeriodUs + rej.medianPeriodUs) / 2;
    const rawPhaseDiff = Math.abs((cand.phaseModPeriodUs % refPeriod) - (rej.phaseModPeriodUs % refPeriod));
    const circPhaseDiff = Math.min(rawPhaseDiff, refPeriod - rawPhaseDiff);
    const phaseTolUs = Math.min(Math.min(cand.phaseBinUs, rej.phaseBinUs) / 2, refPeriod / 8);

    if (circPhaseDiff <= phaseTolUs && Math.abs(cand.beatCountBucket - rej.beatCountBucket) <= 1) {
      return true;
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// Seam-1 Fix: Counterfactual 4-Tuple GrammarHypothesisSignature & Subspace Tabu
// (Exact mirror of frozen M0 `intent_and_tabu.py`)
// ---------------------------------------------------------------------------

function roundTo(x: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(x * f) / f;
}

function circularPhaseDiff01(phiA: number, phiB: number): number {
  const raw = (((phiA - phiB) % 1) + 1) % 1;
  return Math.min(raw, 1 - raw);
}

function phaseAlignedGroupingSteps(
  steps: readonly number[],
  qStart: Rational,
  baseDivision: number,
): readonly number[] {
  if (steps.length === 0) return [];
  const totalSub = steps.reduce((acc, s) => acc + s, 0);
  if (totalSub <= 0) return [...steps];
  const subOffsetF = (qStart.num / qStart.den) * Math.max(1, baseDivision);
  const subOffset = Math.round(subOffsetF);
  if (Math.abs(subOffsetF - subOffset) > 1e-4) return [...steps];
  const targetMod = (((-subOffset) % totalSub) + totalSub) % totalSub;
  let acc = 0;
  for (let idx = 0; idx < steps.length; idx++) {
    if (acc === targetMod) {
      return [...steps.slice(idx), ...steps.slice(0, idx)];
    }
    acc = (acc + steps[idx]!) % totalSub;
  }
  return [...steps];
}

function solveLinearSystem(aIn: number[][], bIn: number[]): number[] {
  const n = bIn.length;
  const a = aIn.map((row) => [...row]);
  const b = [...bIn];
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(a[r]![col]!) > Math.abs(a[pivot]![col]!)) pivot = r;
    }
    if (pivot !== col) {
      const tmpRow = a[col]!;
      a[col] = a[pivot]!;
      a[pivot] = tmpRow;
      const tmpB = b[col]!;
      b[col] = b[pivot]!;
      b[pivot] = tmpB;
    }
    const diag = a[col]![col]!;
    if (Math.abs(diag) < 1e-18) continue;
    for (let r = col + 1; r < n; r++) {
      const factor = a[r]![col]! / diag;
      for (let c = col; c < n; c++) a[r]![c] = a[r]![c]! - factor * a[col]![c]!;
      b[r] = b[r]! - factor * b[col]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let sum = b[r]!;
    for (let c = r + 1; c < n; c++) sum -= a[r]![c]! * x[c]!;
    const diag = a[r]![r]!;
    x[r] = Math.abs(diag) < 1e-18 ? 0 : sum / diag;
  }
  return x;
}

function fitLegendreLog2Moments(
  midpointsUs: readonly number[],
  ibisUs: readonly number[],
  activeLoUs: number,
  activeHiUs: number,
): readonly [number, number, number] {
  const n = ibisUs.length;
  if (n === 0) return [19.0, 0.0, 0.0];
  const y = ibisUs.map((v) => Math.log2(Math.max(1.0, v)));
  if (n === 1) return [y[0]!, 0.0, 0.0];

  const w = Math.max(1.0, activeHiUs - activeLoUs);
  const tau = midpointsUs.map((m) => Math.max(-1.0, Math.min(1.0, (2.0 * (m - activeLoUs)) / w - 1.0)));

  if (n === 2) {
    const c0 = 0.5 * (y[0]! + y[1]!);
    const tauMean = 0.5 * (tau[0]! + tau[1]!);
    const dt0 = tau[0]! - tauMean;
    const dt1 = tau[1]! - tauMean;
    const c1 = (dt0 * (y[0]! - c0) + dt1 * (y[1]! - c0)) / (dt0 * dt0 + dt1 * dt1 + 1e-3);
    return [c0, c1, 0.0];
  }

  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let sumY = 0.0;
  let minAbsTau = Number.POSITIVE_INFINITY;
  for (let i = 0; i < n; i++) {
    const yv = y[i]!;
    if (yv < minY) minY = yv;
    if (yv > maxY) maxY = yv;
    sumY += yv;
    const at = Math.abs(tau[i]!);
    if (at < minAbsTau) minAbsTau = at;
  }

  const fitLinear = (): readonly [number, number, number] => {
    const gram2 = [
      [1e-8, 0],
      [0, 1e-3],
    ];
    const rhs2 = [0, 0];
    for (let i = 0; i < n; i++) {
      const row = [1.0, tau[i]!];
      for (let r = 0; r < 2; r++) {
        rhs2[r] = rhs2[r]! + row[r]! * y[i]!;
        for (let c = 0; c < 2; c++) gram2[r]![c] = gram2[r]![c]! + row[r]! * row[c]!;
      }
    }
    const [c0l, c1l] = solveLinearSystem(gram2, rhs2);
    if (c0l! < minY - 0.5 || c0l! > maxY + 0.5) return [sumY / n, 0.0, 0.0];
    return [c0l!, c1l!, 0.0];
  };

  if (minAbsTau > 0.35) {
    return fitLinear();
  }

  const p2 = tau.map((t) => 0.5 * (3.0 * t * t - 1.0));
  const gram = [
    [1e-8, 0, 0],
    [0, 1e-3, 0],
    [0, 0, 2e-3],
  ];
  const rhs = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const row = [1.0, tau[i]!, p2[i]!];
    for (let r = 0; r < 3; r++) {
      rhs[r] = rhs[r]! + row[r]! * y[i]!;
      for (let c = 0; c < 3; c++) {
        gram[r]![c] = gram[r]![c]! + row[r]! * row[c]!;
      }
    }
  }
  const [c0, c1, c2] = solveLinearSystem(gram, rhs);
  if (c0! < minY - 0.5 || c0! > maxY + 0.5) {
    return fitLinear();
  }
  return [c0!, c1!, c2!];
}

function computeWarpNormalizedPhase(
  pulsedBeatTimesUs: readonly number[],
  pulsedHoldsUs: readonly number[],
  c0: number,
  c1: number,
  c2: number,
  scopeLoUs: number,
  scopeHiUs: number,
  activeLoUs: number,
  activeHiUs: number,
): PhaseSig | null {
  if (pulsedBeatTimesUs.length === 0) return null;
  const w = Math.max(1.0, scopeHiUs - scopeLoUs);
  const activeW = Math.max(1.0, activeHiUs - activeLoUs);
  const nGrid = Math.max(16, Math.min(4096, Math.round(w / 5_000.0)));
  const ds = w / nGrid;
  const sGrid = new Float64Array(nGrid + 1);
  const cumPhase = new Float64Array(nGrid + 1);
  sGrid[0] = scopeLoUs;
  cumPhase[0] = 0;
  for (let i = 0; i < nGrid; i++) {
    const s0 = scopeLoUs + i * ds;
    const s1 = i === nGrid - 1 ? scopeHiUs : scopeLoUs + (i + 1) * ds;
    sGrid[i + 1] = s1;
    const sMid = 0.5 * (s0 + s1);
    const tauMid = Math.max(-1.0, Math.min(1.0, (2.0 * (sMid - activeLoUs)) / activeW - 1.0));
    const p2Mid = 0.5 * (3.0 * tauMid * tauMid - 1.0);
    const pHatUs = 2.0 ** (c0 + c1 * tauMid + c2 * p2Mid);
    cumPhase[i + 1] = cumPhase[i]! + (s1 - s0) / Math.max(1_000.0, pHatUs);
  }

  let sinSum = 0;
  let cosSum = 0;
  let cumHold = 0;
  for (let i = 0; i < pulsedBeatTimesUs.length; i++) {
    const tEff = Math.max(scopeLoUs, Math.min(scopeHiUs, pulsedBeatTimesUs[i]! - cumHold));
    const idxF = Math.max(0, Math.min(nGrid, (tEff - scopeLoUs) / ds));
    const i0 = Math.min(nGrid - 1, Math.floor(idxF));
    const frac = idxF - i0;
    const phiI = cumPhase[i0]! + frac * (cumPhase[i0 + 1]! - cumPhase[i0]!);
    const ang = 2.0 * Math.PI * (((phiI % 1.0) + 1.0) % 1.0);
    sinSum += Math.sin(ang);
    cosSum += Math.cos(ang);
    cumHold += pulsedHoldsUs[i]!;
  }

  const meanAng = Math.atan2(sinSum, cosSum);
  const phi01 = (((meanAng / (2.0 * Math.PI)) % 1.0) + 1.0) % 1.0;
  const hexadecantBin = Math.floor(phi01 * 16.0) % 16;
  return { warpNormalizedPhase01: roundTo(phi01, 6), hexadecantBin };
}

function buildSignatureKey(
  tabuLayer: TabuLayer,
  topoSig: TopoSig,
  warpSig: WarpSig | null,
  phaseSig: PhaseSig | null,
  microSig: readonly MicroSigItem[],
): string {
  const wKey =
    warpSig !== null
      ? `w:${warpSig.c0MeanLog2Ibi.toFixed(3)}:${warpSig.c1RampOctaves.toFixed(2)}:${warpSig.c2ArchOctaves.toFixed(2)}:${warpSig.ibiSpreadOctaves.toFixed(2)}:${warpSig.localWarpMaxDevMs.toFixed(1)}`
      : "w:none";
  const pKey = phaseSig !== null ? `p:${phaseSig.hexadecantBin}` : "p:none";
  const mKey = microSig
    .map((m) => {
      const divs = `(${m.divisions.join(", ")}${m.divisions.length === 1 ? "," : ""})`;
      const grp =
        m.cyclicGrouping !== null
          ? `(${m.cyclicGrouping.join(", ")}${m.cyclicGrouping.length === 1 ? "," : ""})`
          : "None";
      return `${divs}/${grp}/${m.emitSubdivisions ? 1 : 0}/${m.swingRatio.toFixed(3)}`;
    })
    .join(";");
  return `${tabuLayer}|b:${topoSig.breakBins100ms.length}|f:${topoSig.fermataHolds.length}|${wKey}|${pKey}|m:${mKey}`;
}

function computeWarpAndPhaseFromRuns(
  pulsedBeatTimesUs: readonly number[],
  pulsedHoldsUs: readonly number[],
  contiguousRuns: readonly (readonly number[])[],
  ibisUs: readonly number[],
  midsUs: readonly number[],
  loUs: number,
  hiUs: number,
): { readonly warpSig: WarpSig | null; readonly phaseSig: PhaseSig | null } {
  let localWarpMaxDevMs = 0.0;
  for (const runIbis of contiguousRuns) {
    if (runIbis.length < 2) continue;
    const nPts = runIbis.length + 1;
    const sCum = new Float64Array(nPts);
    sCum[0] = 0;
    for (let i = 0; i < runIbis.length; i++) sCum[i + 1] = sCum[i]! + runIbis[i]!;
    let sMean = 0;
    for (let i = 0; i < nPts; i++) sMean += sCum[i]!;
    sMean /= nPts;
    const halfN = 0.5 * (nPts - 1);
    let num = 0;
    let den = 0;
    for (let i = 0; i < nPts; i++) {
      const dk = i - halfN;
      num += dk * (sCum[i]! - sMean);
      den += dk * dk;
    }
    const slope = num / Math.max(1e-12, den);
    let maxAbs = 0;
    for (let i = 0; i < nPts; i++) {
      const resid = Math.abs(sCum[i]! - sMean - slope * (i - halfN));
      if (resid > maxAbs) maxAbs = resid;
    }
    const devMs = maxAbs / 1000.0;
    if (devMs > localWarpMaxDevMs) localWarpMaxDevMs = devMs;
  }

  if (ibisUs.length === 0) return { warpSig: null, phaseSig: null };

  // Active-span Legendre normalization over [pulsedBeatTimesUs[0], pulsedBeatTimesUs[-1]] so
  // adjacent BreakSpans never cause degree-2 polynomial extrapolation explosions (N2).
  const hasActiveSpan =
    pulsedBeatTimesUs.length >= 2 && pulsedBeatTimesUs[pulsedBeatTimesUs.length - 1]! > pulsedBeatTimesUs[0]!;
  const activeLoUs = hasActiveSpan ? pulsedBeatTimesUs[0]! : loUs;
  const activeHiUs = hasActiveSpan ? pulsedBeatTimesUs[pulsedBeatTimesUs.length - 1]! : hiUs;
  const activeWidth = Math.max(1, activeHiUs - activeLoUs);

  const [c0, c1, c2] = fitLegendreLog2Moments(midsUs, ibisUs, activeLoUs, activeHiUs);
  const yL2 = ibisUs.map((v) => Math.log2(Math.max(1.0, v)));
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let sqErr = 0;
  for (let i = 0; i < yL2.length; i++) {
    const yv = yL2[i]!;
    if (yv < minY) minY = yv;
    if (yv > maxY) maxY = yv;
    const tauM = Math.max(-1.0, Math.min(1.0, (2.0 * (midsUs[i]! - activeLoUs)) / activeWidth - 1.0));
    const yLeg = c0 + c1 * tauM + c2 * (0.5 * (3.0 * tauM * tauM - 1.0));
    sqErr += (yv - yLeg) ** 2;
  }
  const ibiSpread = yL2.length >= 2 ? maxY - minY : 0.0;
  const legRms = yL2.length >= 2 ? Math.sqrt(sqErr / yL2.length) : 0.0;
  const warpSig: WarpSig = {
    pulsedBeatCount: pulsedBeatTimesUs.length,
    c0MeanLog2Ibi: roundTo(c0, 5),
    c1RampOctaves: roundTo(c1, 5),
    c2ArchOctaves: roundTo(c2, 5),
    ibiSpreadOctaves: roundTo(ibiSpread, 5),
    legendreResidRmsOct: roundTo(legRms, 5),
    localWarpMaxDevMs: roundTo(localWarpMaxDevMs, 3),
  };
  const phaseSig = computeWarpNormalizedPhase(
    pulsedBeatTimesUs,
    pulsedHoldsUs,
    c0,
    c1,
    c2,
    loUs,
    hiUs,
    activeLoUs,
    activeHiUs,
  );
  return { warpSig, phaseSig };
}

function macroComponentsMatch(a: GrammarHypothesisSignature, b: GrammarHypothesisSignature): boolean {
  const ta = a.topoSig;
  const tb = b.topoSig;
  if (ta.breakBins100ms.length !== tb.breakBins100ms.length) return false;
  for (let i = 0; i < ta.breakBins100ms.length; i++) {
    const [alo, ahi] = ta.breakBins100ms[i]!;
    const [blo, bhi] = tb.breakBins100ms[i]!;
    if (Math.abs(alo - blo) > 1 || Math.abs(ahi - bhi) > 1) return false;
  }
  if (ta.fermataHolds.length !== tb.fermataHolds.length) return false;
  for (let i = 0; i < ta.fermataHolds.length; i++) {
    const fa = ta.fermataHolds[i]!;
    const fb = tb.fermataHolds[i]!;
    if (Math.abs(fa.atBin100ms - fb.atBin100ms) > 1 || Math.abs(fa.holdBin50ms - fb.holdBin50ms) > 1) return false;
  }
  if (ta.phaseResets.length !== tb.phaseResets.length) return false;
  for (let i = 0; i < ta.phaseResets.length; i++) {
    const pa = ta.phaseResets[i]!;
    const pb = tb.phaseResets[i]!;
    const dj = Math.abs(pa.jumpOctant - pb.jumpOctant);
    if (Math.abs(pa.atBin100ms - pb.atBin100ms) > 1 || Math.min(dj, 8 - dj) > 1) return false;
  }
  if (ta.standaloneBins50ms.length !== tb.standaloneBins50ms.length) return false;
  for (let i = 0; i < ta.standaloneBins50ms.length; i++) {
    if (Math.abs(ta.standaloneBins50ms[i]! - tb.standaloneBins50ms[i]!) > 1) return false;
  }

  const wa = a.warpSig;
  const wb = b.warpSig;
  if ((wa === null) !== (wb === null)) return false;
  if (wa !== null && wb !== null) {
    if (Math.abs(wa.c0MeanLog2Ibi - wb.c0MeanLog2Ibi) > 0.043) return false;
    if (Math.abs(wa.c1RampOctaves - wb.c1RampOctaves) > 0.06) return false;
    if (Math.abs(wa.c2ArchOctaves - wb.c2ArchOctaves) > 0.08) return false;
    if (Math.abs(wa.ibiSpreadOctaves - wb.ibiSpreadOctaves) > 0.075) return false;
    if (Math.abs(wa.legendreResidRmsOct - wb.legendreResidRmsOct) > 0.035) return false;
    if (Math.abs(wa.localWarpMaxDevMs - wb.localWarpMaxDevMs) > 12.0) return false;

    const pa = a.phaseSig;
    const pb = b.phaseSig;
    if ((pa === null) !== (pb === null)) return false;
    if (pa !== null && pb !== null) {
      const meanIbiUs = 2.0 ** (0.5 * (wa.c0MeanLog2Ibi + wb.c0MeanLog2Ibi));
      const tolPhase = Math.max(0.035, Math.min(20_000.0 / Math.max(1.0, meanIbiUs), 1.0 / 12.0));
      if (circularPhaseDiff01(pa.warpNormalizedPhase01, pb.warpNormalizedPhase01) > tolPhase) return false;
    }
  }
  return true;
}

function sameIntArray(a: readonly number[] | null, b: readonly number[] | null): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function samePairArray(
  a: ReadonlyArray<readonly [number, number]>,
  b: ReadonlyArray<readonly [number, number]>,
): boolean {
  return a.length === b.length && a.every((v, i) => v[0] === b[i]![0] && v[1] === b[i]![1]);
}

function microComponentsMatch(a: GrammarHypothesisSignature, b: GrammarHypothesisSignature): boolean {
  if (a.microSig.length !== b.microSig.length) return false;
  for (let i = 0; i < a.microSig.length; i++) {
    const ma = a.microSig[i]!;
    const mb = b.microSig[i]!;
    if (Math.abs(ma.relRange01[0] - mb.relRange01[0]) > 0.13 || Math.abs(ma.relRange01[1] - mb.relRange01[1]) > 0.13) {
      return false;
    }
    if (!sameIntArray(ma.divisions, mb.divisions)) return false;
    if (!sameIntArray(ma.cyclicGrouping, mb.cyclicGrouping)) return false;
    if (ma.cyclicGrouping !== null && ma.emitSubdivisions !== mb.emitSubdivisions) return false;
    if (!samePairArray(ma.spanTuplets, mb.spanTuplets)) return false;
    if (Math.abs(ma.swingRatio - mb.swingRatio) > 0.025) return false;
    if ((Math.abs(ma.swingRatio - 0.5) > 0.025 || Math.abs(mb.swingRatio - 0.5) > 0.025) && ma.swingGridDiv !== mb.swingGridDiv) {
      return false;
    }
  }
  return true;
}

export function computeGrammarSignature(
  doc: RhythmGrammarDocument,
  rendered: RenderedGrammar,
  scopeUs?: readonly [Us, Us],
  base?: { readonly doc: RhythmGrammarDocument; readonly rendered: RenderedGrammar },
): GrammarHypothesisSignature {
  const loUs = scopeUs !== undefined ? scopeUs[0] : us(0);
  const hiUs = scopeUs !== undefined ? scopeUs[1] : doc.durationUs;
  const width = Math.max(1, hiUs - loUs);

  const breaks100: Array<readonly [number, number]> = [];
  const phaseResets: TopoPhaseResetSig[] = [];
  const standalone50: number[] = [];
  const epochById = new Map<string, L1PulseEpoch>();

  for (const el of doc.l1Timeline) {
    if (el.kind === "break_span") {
      const ovLo = Math.max(loUs, el.rangeUs[0]);
      const ovHi = Math.min(hiUs, el.rangeUs[1]);
      if (ovHi > ovLo) breaks100.push([Math.round(ovLo / 100_000.0), Math.round(ovHi / 100_000.0)]);
    } else if (el.kind === "standalone_beat") {
      if (el.atUs >= loUs && el.atUs <= hiUs) standalone50.push(Math.round(el.atUs / 50_000.0));
    } else {
      epochById.set(el.id, el);
      if (el.junctionFromPrev === "phase_reset" && el.rangeUs[0] > loUs && el.rangeUs[0] < hiUs) {
        phaseResets.push({ atBin100ms: Math.round(el.rangeUs[0] / 100_000.0), jumpOctant: 0 });
      }
    }
  }

  const beatsInScope = rendered.beats.filter((b) => b.atUs >= loUs && b.atUs <= hiUs);
  const fermatas: TopoFermataHoldSig[] = [];
  for (const b of beatsInScope) {
    if (b.holdUs > 0) {
      fermatas.push({ atBin100ms: Math.round(b.atUs / 100_000.0), holdBin50ms: Math.round(b.holdUs / 50_000.0) });
    }
  }

  breaks100.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  fermatas.sort((a, b) => a.atBin100ms - b.atBin100ms || a.holdBin50ms - b.holdBin50ms);
  phaseResets.sort((a, b) => a.atBin100ms - b.atBin100ms || a.jumpOctant - b.jumpOctant);
  standalone50.sort((a, b) => a - b);

  const topoSig: TopoSig = {
    breakBins100ms: breaks100,
    fermataHolds: fermatas,
    phaseResets,
    standaloneBins50ms: standalone50,
  };

  const pulsedBeats = beatsInScope.filter((b) => !b.isStandalone);
  const ibisUs: number[] = [];
  const midsUs: number[] = [];
  const contiguousRuns: number[][] = [];
  let curRun: number[] = [];
  for (let i = 0; i < pulsedBeats.length - 1; i++) {
    const ba = pulsedBeats[i]!;
    const bb = pulsedBeats[i + 1]!;
    if (ba.epochId === bb.epochId && bb.q === ba.q + 1) {
      const pEff = bb.atUs - ba.atUs - ba.holdUs;
      if (pEff > 0) {
        ibisUs.push(pEff);
        midsUs.push(0.5 * (ba.atUs + ba.holdUs + bb.atUs));
        curRun.push(pEff);
        continue;
      }
    }
    if (curRun.length > 0) {
      contiguousRuns.push(curRun);
      curRun = [];
    }
  }
  if (curRun.length > 0) contiguousRuns.push(curRun);

  const { warpSig, phaseSig } = computeWarpAndPhaseFromRuns(
    pulsedBeats.map((b) => b.atUs),
    pulsedBeats.map((b) => b.holdUs),
    contiguousRuns,
    ibisUs,
    midsUs,
    loUs,
    hiUs,
  );

  const microItems: MicroSigItem[] = [];
  for (const ms of doc.l2MicroSpans) {
    const ep = epochById.get(ms.epochId);
    if (ep === undefined) continue;
    const effR = ms.clipRangeUs ?? ep.rangeUs;
    const ovLo = Math.max(loUs, effR[0]);
    const ovHi = Math.min(hiUs, effR[1]);
    if (ovHi <= ovLo) continue;
    const qLo01 = roundTo(Math.round(((ovLo - loUs) / width) * 8.0) / 8.0, 3);
    const qHi01 = roundTo(Math.round(((ovHi - loUs) / width) * 8.0) / 8.0, 3);
    const divs = Array.from(new Set(ms.divisions.filter((d) => d >= 1))).sort((a, b) => a - b);
    const effDivs = divs.length > 0 ? divs : [1];
    const cycGrp =
      ms.grouping !== null ? phaseAlignedGroupingSteps(ms.grouping.steps, ms.qStart, ms.grouping.baseDivision) : null;
    const emitSub = ms.grouping !== null ? Boolean(ms.grouping.emitSubdivisions) : true;
    const stuplets = [...ms.spanTuplets]
      .map((st) => [st.spanBeats, st.count] as const)
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const swGd = ms.swing !== null ? ms.swing.gridDiv : null;
    const swR = ms.swing !== null ? roundTo(ms.swing.ratio, 4) : 0.5;
    if (effDivs.length === 1 && effDivs[0] === 1 && cycGrp === null && stuplets.length === 0 && Math.abs(swR - 0.5) <= 1e-4) {
      continue;
    }
    microItems.push({
      relRange01: [qLo01, qHi01],
      divisions: effDivs,
      cyclicGrouping: cycGrp,
      spanTuplets: stuplets,
      swingGridDiv: swGd,
      swingRatio: swR,
      emitSubdivisions: emitSub,
    });
  }
  if (microItems.length === 0) {
    microItems.push({
      relRange01: [0.0, 1.0],
      divisions: [1],
      cyclicGrouping: null,
      spanTuplets: [],
      swingGridDiv: null,
      swingRatio: 0.5,
      emitSubdivisions: true,
    });
  }
  microItems.sort((a, b) => {
    if (a.relRange01[0] !== b.relRange01[0]) return a.relRange01[0] - b.relRange01[0];
    if (a.relRange01[1] !== b.relRange01[1]) return a.relRange01[1] - b.relRange01[1];
    const minL = Math.min(a.divisions.length, b.divisions.length);
    for (let i = 0; i < minL; i++) if (a.divisions[i] !== b.divisions[i]) return a.divisions[i]! - b.divisions[i]!;
    if (a.divisions.length !== b.divisions.length) return a.divisions.length - b.divisions.length;
    return a.swingRatio - b.swingRatio;
  });

  const provisional: GrammarHypothesisSignature = {
    scopeUs: [loUs, hiUs],
    tabuLayer: "L0_L1",
    topoSig,
    warpSig,
    phaseSig,
    microSig: microItems,
    key: "",
  };

  let tabuLayer: TabuLayer = "L0_L1";
  if (base !== undefined) {
    const baseSig = computeGrammarSignature(base.doc, base.rendered, [loUs, hiUs]);
    if (macroComponentsMatch(provisional, baseSig)) {
      if (!microComponentsMatch(provisional, baseSig)) {
        tabuLayer = "L2_only";
      } else {
        const baseBeats = base.rendered.beats.filter((b) => b.atUs >= loUs && b.atUs <= hiUs);
        const sameExact =
          baseBeats.length === beatsInScope.length &&
          baseBeats.every((bb, i) => bb.atUs === beatsInScope[i]!.atUs && bb.holdUs === beatsInScope[i]!.holdUs);
        if (!sameExact) tabuLayer = "L2_only";
      }
    }
  }

  const key = buildSignatureKey(tabuLayer, topoSig, warpSig, phaseSig, microItems);
  return {
    scopeUs: [loUs, hiUs],
    tabuLayer,
    topoSig,
    warpSig,
    phaseSig,
    microSig: microItems,
    key,
  };
}

export interface CounterfactualBeatProjection {
  readonly scopeUs: readonly [Us, Us];
  readonly beatsUs: readonly Us[];
  readonly breakRangesUs: ReadonlyArray<readonly [Us, Us]>;
}

/**
 * Counterfactually projects a `StateDelta` (including pure-deletion `remove_beat`-only `÷2`
 * and `update_segment(regime: "break")` offers) onto `baseState` over `scope` without
 * requiring valid `ReadStamp` or challenge authorizations.
 */
export function projectOfferDeltaCounterfactually(
  baseState: KernelState,
  delta: StateDelta,
  scope: RangeUs,
): CounterfactualBeatProjection {
  const beats = new Map<BeatId, Us>();
  for (const b of baseState.beats.values()) beats.set(b.id, b.atUs);

  interface SimSeg {
    id: string;
    startUs: Us;
    endUs: Us;
    regime: SegmentRegime;
  }
  const segs: SimSeg[] = baseState.segments.map((g) => ({
    id: g.id,
    startUs: g.startUs,
    endUs: g.endUs,
    regime: g.regime,
  }));
  const boundaries = new Map<string, Us>();
  for (const bnd of baseState.boundaries.values()) boundaries.set(bnd.id, bnd.atUs);

  for (const op of delta.ops) {
    if (op.kind === "upsert_beat") {
      beats.set(op.id, op.atUs);
    } else if (op.kind === "remove_beat") {
      beats.delete(op.id);
    } else if (op.kind === "update_segment") {
      const seg = segs.find((g) => g.id === op.id);
      if (seg !== undefined && op.regime !== undefined) seg.regime = op.regime;
    } else if (op.kind === "place_boundary") {
      const idx = segs.findIndex((g) => g.startUs < op.atUs && op.atUs < g.endUs);
      if (idx >= 0) {
        const host = segs[idx]!;
        boundaries.set(op.id, op.atUs);
        segs.splice(
          idx,
          1,
          { id: op.leftSegmentId, startUs: host.startUs, endUs: op.atUs, regime: host.regime },
          { id: op.rightSegmentId, startUs: op.atUs, endUs: host.endUs, regime: host.regime },
        );
      }
    } else if (op.kind === "move_boundary") {
      const oldAt = boundaries.get(op.id);
      if (oldAt !== undefined) {
        const idx = segs.findIndex((g) => g.endUs === oldAt);
        if (idx >= 0 && idx + 1 < segs.length) {
          boundaries.set(op.id, op.atUs);
          segs[idx]!.endUs = op.atUs;
          segs[idx + 1]!.startUs = op.atUs;
        }
      }
    } else if (op.kind === "remove_boundary") {
      const oldAt = boundaries.get(op.id);
      if (oldAt !== undefined) {
        const idx = segs.findIndex((g) => g.endUs === oldAt);
        if (idx >= 0 && idx + 1 < segs.length) {
          const left = segs[idx]!;
          const right = segs[idx + 1]!;
          boundaries.delete(op.id);
          segs.splice(idx, 2, {
            id: op.mergedSegmentId,
            startUs: left.startUs,
            endUs: right.endUs,
            regime: left.regime === right.regime ? left.regime : "auto",
          });
        }
      }
    }
  }

  const breakRangesUs: Array<readonly [Us, Us]> = [];
  for (const g of segs) {
    if (g.regime !== "break") continue;
    const ovLo = Math.max(scope.startUs, g.startUs);
    const ovHi = Math.min(scope.endUs, g.endUs);
    if (ovHi > ovLo) breakRangesUs.push([us(ovLo), us(ovHi)]);
  }
  breakRangesUs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const beatsUs = Array.from(beats.values())
    .filter((t) => t >= scope.startUs && t <= scope.endUs)
    .filter((t) => !breakRangesUs.some(([lo, hi]) => t >= lo && t <= hi))
    .sort((a, b) => a - b);

  // If all beats inside scope were removed with no explicit break segment, represent the cleared scope as a break.
  if (beatsUs.length === 0 && breakRangesUs.length === 0 && scope.endUs > scope.startUs) {
    breakRangesUs.push([scope.startUs, scope.endUs]);
  }

  return {
    scopeUs: [scope.startUs, scope.endUs],
    beatsUs,
    breakRangesUs,
  };
}

export function computeSignatureFromBeatProjection(
  projection: CounterfactualBeatProjection,
  sourceOfferId?: OfferId,
): GrammarHypothesisSignature {
  const [loUs, hiUs] = projection.scopeUs;
  const breakBins100ms = projection.breakRangesUs
    .map(([a, b]) => [Math.round(a / 100_000.0), Math.round(b / 100_000.0)] as const)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const isSingleStandalone = projection.beatsUs.length === 1;
  const standaloneBins50ms = isSingleStandalone ? [Math.round(projection.beatsUs[0]! / 50_000.0)] : [];
  const topoSig: TopoSig = {
    breakBins100ms,
    fermataHolds: [],
    phaseResets: [],
    standaloneBins50ms,
  };

  let warpSig: WarpSig | null = null;
  let phaseSig: PhaseSig | null = null;
  if (projection.beatsUs.length >= 2) {
    const ibisUs: number[] = [];
    const midsUs: number[] = [];
    const runs: number[][] = [];
    let curRun: number[] = [];
    for (let i = 0; i < projection.beatsUs.length - 1; i++) {
      const a = projection.beatsUs[i]!;
      const b = projection.beatsUs[i + 1]!;
      const crossedBreak = projection.breakRangesUs.some(([bLo, bHi]) => a < bHi && b > bLo);
      const dt = b - a;
      if (!crossedBreak && dt > 0) {
        ibisUs.push(dt);
        midsUs.push(0.5 * (a + b));
        curRun.push(dt);
      } else if (curRun.length > 0) {
        runs.push(curRun);
        curRun = [];
      }
    }
    if (curRun.length > 0) runs.push(curRun);
    const wp = computeWarpAndPhaseFromRuns(
      projection.beatsUs,
      new Array<number>(projection.beatsUs.length).fill(0),
      runs,
      ibisUs,
      midsUs,
      loUs,
      hiUs,
    );
    warpSig = wp.warpSig;
    phaseSig = wp.phaseSig;
  }

  const microSig: readonly MicroSigItem[] = [
    {
      relRange01: [0.0, 1.0],
      divisions: [1],
      cyclicGrouping: null,
      spanTuplets: [],
      swingGridDiv: null,
      swingRatio: 0.5,
      emitSubdivisions: true,
    },
  ];
  const tabuLayer: TabuLayer = "L0_L1";
  const key = buildSignatureKey(tabuLayer, topoSig, warpSig, phaseSig, microSig);
  return {
    scopeUs: [loUs, hiUs],
    tabuLayer,
    topoSig,
    warpSig,
    phaseSig,
    microSig,
    key,
    ...(sourceOfferId !== undefined ? { sourceOfferId } : {}),
  };
}

function computeCancelledRejections(entries: readonly JournalEntry[]): ReadonlyMap<number, ReadonlySet<OfferId>> {
  const cancelled = new Map<number, Set<OfferId>>();
  const unrejectedAhead = new Set<OfferId>();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.kind === "unreject_offers") {
      for (const oid of entry.offerIds) unrejectedAhead.add(oid);
    } else if (entry.kind === "reject_offers") {
      const hit = new Set<OfferId>();
      for (const oid of entry.offerIds) if (unrejectedAhead.has(oid)) hit.add(oid);
      if (hit.size > 0) cancelled.set(i, hit);
    }
  }
  return cancelled;
}

export interface ExtractRejectedGrammarSignaturesOptions {
  readonly scope?: RangeUs;
  readonly offerPayloads?: ReadonlyMap<OfferId, OfferGrammarPayload>;
  readonly stripSourceOfferId?: boolean;
}

/**
 * Extracts counterfactual 4-tuple `GrammarHypothesisSignature`s from all active (non-unrejected)
 * rejected offers in `state.journal`. Survives `ReadStamp` advances, never misses pure-deletion
 * `remove_beat`-only `÷2`, `break`, or `L2`-only rejections, and clears with `0.0` residual
 * contamination on `unrejectOffers` or retraction.
 */
export function extractRejectedGrammarSignatures(
  seedState: KernelState,
  state: KernelState,
  options?: ExtractRejectedGrammarSignaturesOptions,
): readonly GrammarHypothesisSignature[] {
  const out: GrammarHypothesisSignature[] = [];
  const seenOfferIds = new Set<OfferId>();
  const filterScope = options?.scope;
  const offerPayloads = options?.offerPayloads;
  const stripSourceOfferId = options?.stripSourceOfferId === true;

  const overlapsFilter = (sigScope: readonly [Us, Us]): boolean => {
    if (filterScope === undefined) return true;
    return Math.min(sigScope[1], filterScope.endUs) > Math.max(sigScope[0], filterScope.startUs);
  };

  const pushOffer = (offerId: OfferId, rec: PublishedOfferRecord | undefined, baseAtReject: KernelState): void => {
    if (seenOfferIds.has(offerId)) return;
    seenOfferIds.add(offerId);

    const payload = offerPayloads?.get(offerId);
    if (payload !== undefined) {
      if (!overlapsFilter(payload.signature.scopeUs)) return;
      const { sourceOfferId: _drop, ...cleanSig } = payload.signature;
      out.push(stripSourceOfferId ? cleanSig : { ...cleanSig, sourceOfferId: offerId });
      return;
    }

    if (rec === undefined) return;
    // N1 Guard: sideband-less zero-op (L2_only) rejection MUST NOT fall back to counterfactual
    // macro projection over baseAtReject (which would self-poison the accepted L0_L1 grid!).
    if (rec.delta.ops.length === 0) return;
    const effScope = rec.scope.range;
    if (!overlapsFilter([effScope.startUs, effScope.endUs])) return;
    const proj = projectOfferDeltaCounterfactually(baseAtReject, rec.delta, effScope);
    const sig = computeSignatureFromBeatProjection(proj, stripSourceOfferId ? undefined : offerId);
    out.push(sig);
  };

  if (state.journal.length > 0) {
    let cur: KernelState = { ...seedState, nextRevision: seedState.nextRevision };
    const publishedOffers = new Map<OfferId, PublishedOfferRecord>();
    const cancelled = computeCancelledRejections(state.journal);

    for (let idx = 0; idx < state.journal.length; idx++) {
      const entry = state.journal[idx]!;
      if (entry.kind === "publish_offers") {
        for (const rec of entry.offers) publishedOffers.set(rec.id, rec);
      } else if (entry.kind === "reject_offers") {
        const cancelledAtIdx = cancelled.get(idx);
        for (const oid of entry.offerIds) {
          if (cancelledAtIdx?.has(oid)) continue;
          const rec = publishedOffers.get(oid) ?? state.offers.get(oid);
          pushOffer(oid, rec, cur);
        }
      } else if (entry.kind === "tx") {
        const tx = entry.tx;
        if (state.retractedTxIds.has(tx.txId) || state.orphanedTxIds.has(tx.txId)) continue;
        try {
          const { state: next } = applyDelta(cur, tx.delta, tx.context, tx.txId);
          cur = { ...next, trace: [...cur.trace, tx] };
        } catch {
          // Skip unreplayable/orphaned tx
        }
      }
    }
  } else {
    for (const sup of state.suppressedRejections) {
      const offer = state.offers.get(sup.offerId);
      const rec: PublishedOfferRecord = offer ?? {
        id: sup.offerId,
        scope: { kind: "song", range: { startUs: us(0), endUs: state.audio.durationUs } },
        lane: "heavy_recompute",
        delta: { ops: sup.ops },
        readStamp: sup.readStamp,
        dependsOn: [],
        conflictsWith: [],
        supersedes: [],
        challenges: [],
      };
      pushOffer(sup.offerId, rec, state);
    }
  }

  if (stripSourceOfferId) {
    out.sort((a, b) => {
      if (a.scopeUs[0] !== b.scopeUs[0]) return a.scopeUs[0] - b.scopeUs[0];
      if (a.scopeUs[1] !== b.scopeUs[1]) return a.scopeUs[1] - b.scopeUs[1];
      if (a.tabuLayer !== b.tabuLayer) return a.tabuLayer < b.tabuLayer ? -1 : 1;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
  }

  return out;
}

export function isGrammarSignatureTabued(
  candidate: GrammarHypothesisSignature,
  rejected: GrammarHypothesisSignature,
): boolean {
  const ovLo = Math.max(candidate.scopeUs[0], rejected.scopeUs[0]);
  const ovHi = Math.min(candidate.scopeUs[1], rejected.scopeUs[1]);
  const overlap = Math.max(0, ovHi - ovLo);
  const minW = Math.max(1, Math.min(candidate.scopeUs[1] - candidate.scopeUs[0], rejected.scopeUs[1] - rejected.scopeUs[0]));
  if (overlap < 0.5 * minW) return false;

  const macroOk = macroComponentsMatch(candidate, rejected);
  if (rejected.tabuLayer === "L0_L1") return macroOk;
  return macroOk && microComponentsMatch(candidate, rejected);
}

export function isGrammarOfferTabued(
  candidate: GrammarHypothesisSignature,
  rejectedSignatures: readonly GrammarHypothesisSignature[],
): boolean {
  for (const rej of rejectedSignatures) {
    if (isGrammarSignatureTabued(candidate, rej)) return true;
  }
  return false;
}
