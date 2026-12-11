/**
 * v0 steady-pulse coarse beat-grid tabu helpers.
 *
 * Quantizes flat beat timestamps by `(medianPeriodBin, phaseModPeriodBin, beatCountBucket)` for
 * constant-period `×2` / `÷2` / `+0.5`-phase hypothesis suppression only. This summary is
 * insufficient for rubato, tempo ramps, discontinuities, or intra-beat microstructure/swing
 * hypotheses, and will be extended to typed grammar-hypothesis signatures once `KeyframeWarpIR`
 * lands.
 */
import { createInitialKernelState, extractRecentEdits } from "../kernel/engine.ts";
import { type DeltaOp, type KernelState, type OfferId, type RangeUs, type Us, us } from "../types/index.ts";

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

/**
 * v0 steady-pulse coarse beat-grid tabu signature helper.
 *
 * Valid for constant-period `×2` / `÷2` / `+0.5`-phase suppression only; insufficient for rubato,
 * discontinuities, or microstructure/swing hypotheses. To be extended to typed grammar-hypothesis
 * signatures once `KeyframeWarpIR` lands.
 */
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
