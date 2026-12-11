// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

import { KernelError, type OfferId, type RangeUs, type Us, us } from "../types/index.ts";

export const RHYTHM_GRAMMAR_IR_VERSION = "rhythm-grammar-ir.v1" as const;
export const DEFAULT_GRAMMAR_SAMPLE_RATE = 44_100;
export const MIN_UNFOLDED_PERIOD_US = 180_000;
export const MAX_UNFOLDED_PERIOD_US = 2_600_000;
export const DEFAULT_UNBEAT_HARD_RADIUS_US = 35_000;

export type InterpLaw = "linear" | "quad_ramp" | "pchip";
export type PulseEpochRegime = "auto" | "free";
export type EpochJunction = "song_start" | "continuous" | "fermata" | "phase_reset" | "post_break";
export type LockKind = "none" | "free_pin" | "cue_snap" | "keep_boundary" | "keep_interior";
export type KeepStage = "harness_verified" | "human_accepted";
export type KeepVerifiedLayer = "beats" | "micro";
export type KeepValidity = "valid" | "shifted" | "contested";
export type TabuLayer = "L0_L1" | "L2_only";

export interface Rational {
  readonly num: number;
  readonly den: number;
}

export interface MeterSpec {
  readonly numerator: number;
  readonly denominator: number;
}

export interface L0EpochGauge {
  readonly epochId: string;
  readonly scaleNum: number;
  readonly scaleDen: number;
  readonly phaseOffset: Rational;
  readonly meter: MeterSpec | null;
  readonly downbeatModQ: number | null;
}

export interface L1BeatKeyframe {
  readonly qRef: number;
  readonly atUs: Us;
  readonly holdUs: Us;
  readonly interpToNext: InterpLaw;
  readonly rampSkew: number;
  readonly subUsOffset?: number;
  readonly pinnedRightSlopeUsPerBeat?: number | null;
  readonly pinnedNextLeftSlopeUsPerBeat?: number | null;
  readonly pinnedBeatId?: string | null;
  readonly lockKind?: LockKind;
  readonly downbeat?: boolean | null;
}

export interface L1PulseEpoch {
  readonly kind: "pulse_epoch";
  readonly id: string;
  readonly rangeUs: readonly [Us, Us];
  readonly regime: PulseEpochRegime;
  readonly junctionFromPrev: EpochJunction;
  readonly keyframes: readonly L1BeatKeyframe[];
  readonly tailBeatSpanUs: Us | null;
  readonly headBeatSpanUs?: Us | null;
  readonly lockedByKeepSpanId?: string | null;
}

export interface L1BreakSpan {
  readonly kind: "break_span";
  readonly id: string;
  readonly rangeUs: readonly [Us, Us];
  readonly lockedByKeepSpanId?: string | null;
}

export interface L1StandaloneBeat {
  readonly kind: "standalone_beat";
  readonly id: string;
  readonly atUs: Us;
  readonly holdUs: Us;
  readonly downbeat: boolean | null;
  readonly pinnedBeatId?: string | null;
  readonly lockKind?: LockKind;
  readonly lockedByKeepSpanId?: string | null;
}

export type L1TimelineElement = L1PulseEpoch | L1BreakSpan | L1StandaloneBeat;

export interface SwingSpec {
  readonly gridDiv: number;
  readonly ratio: number;
}

export interface GroupingSpec {
  readonly baseDivision: number;
  readonly steps: readonly number[];
  readonly emitSubdivisions: boolean;
  readonly activeStepMask?: readonly boolean[] | null;
}

export interface SpanTupletSpec {
  readonly spanBeats: number;
  readonly count: number;
}

export interface MicroOverride {
  readonly qOffset: Rational;
  /** Signed integer microsecond offset relative to the un-overridden micro event. */
  readonly deltaUs: number;
}

export interface L2MicroSpan {
  readonly id: string;
  readonly epochId: string;
  readonly qStart: Rational;
  readonly qEnd: Rational;
  readonly divisions: readonly number[];
  readonly swing: SwingSpec | null;
  readonly grouping: GroupingSpec | null;
  readonly spanTuplets: readonly SpanTupletSpec[];
  readonly microOverrides: readonly MicroOverride[];
  readonly clipRangeUs?: readonly [Us, Us] | null;
}

export interface L3KeepLock {
  readonly id: string;
  readonly rangeUs: readonly [Us, Us];
  readonly stage: KeepStage;
  readonly verifiedLayers: readonly KeepVerifiedLayer[];
  readonly uncertaintyUs: Us;
  readonly validity: KeepValidity;
  readonly leftBoundarySlopeUsPerBeat?: number | null;
  readonly rightBoundarySlopeUsPerBeat?: number | null;
  readonly expectedBeatTimesUs?: readonly Us[] | null;
  readonly expectedMicroTimesUs?: ReadonlyArray<readonly [Us, string]> | null;
}

export interface FreePinLock {
  readonly beatId: string;
  readonly atUs: Us;
}

export interface CueSnapLock {
  readonly beatId: string;
  readonly atUs: Us;
  readonly role: string;
  readonly soundId?: string | null;
}

export interface UnbeatLock {
  readonly unbeatId: string;
  readonly atUs: Us;
  readonly hardRadiusUs: Us;
}

export interface L3HardLocks {
  readonly keepLocks: readonly L3KeepLock[];
  readonly freePins: readonly FreePinLock[];
  readonly cueSnaps: readonly CueSnapLock[];
  readonly unbeatLocks: readonly UnbeatLock[];
  readonly clampedBoundariesUs?: readonly Us[];
}

export interface L3ObservationBeatMask {
  readonly epochId: string;
  readonly q: number;
  readonly pAnchored: number;
  readonly dominantChannel: string;
}

export interface AltReadingSummary {
  readonly label: string;
  readonly scopeUs: readonly [Us, Us];
  readonly energyDelta: number;
  readonly signatureKey: string;
  readonly patch: Readonly<Record<string, unknown>>;
}

export interface RhythmGrammarDocument {
  readonly version: typeof RHYTHM_GRAMMAR_IR_VERSION;
  readonly durationUs: Us;
  readonly sampleRateHz: number;
  readonly l0Gauges: Readonly<Record<string, L0EpochGauge>>;
  readonly l1Timeline: readonly L1TimelineElement[];
  readonly l2MicroSpans: readonly L2MicroSpan[];
  readonly l3HardLocks: L3HardLocks;
  readonly l3ObservationMasks?: readonly L3ObservationBeatMask[];
  readonly altReadings?: readonly AltReadingSummary[];
}

export interface RenderedBeat {
  readonly epochId: string;
  readonly q: number;
  readonly atUs: Us;
  readonly sample: number;
  readonly holdUs: Us;
  readonly downbeat: boolean | null;
  readonly realization: string;
  readonly pAnchored: number;
  readonly dominantChannel: string;
  readonly kind: string;
  readonly isStandalone: boolean;
  readonly pinnedBeatId?: string | null;
  readonly lockKind?: LockKind;
}

export interface RenderedMicroEvent {
  readonly microSpanId: string;
  readonly epochId: string;
  readonly q: number;
  readonly qRational: Rational;
  readonly atUs: Us;
  readonly sample: number;
  readonly kind: string;
  readonly division?: number | null;
  readonly groupStep?: number | null;
}

export interface RenderedGrammar {
  readonly version: string;
  readonly durationUs: Us;
  readonly sampleRateHz: number;
  readonly beats: readonly RenderedBeat[];
  readonly microEvents: readonly RenderedMicroEvent[];
  readonly breakRangesUs: ReadonlyArray<readonly [Us, Us]>;
  readonly epochSummaries: ReadonlyArray<Readonly<Record<string, unknown>>>;
}

export interface TopoFermataHoldSig {
  readonly atBin100ms: number;
  readonly holdBin50ms: number;
}

export interface TopoPhaseResetSig {
  readonly atBin100ms: number;
  readonly jumpOctant: number;
}

export interface TopoSig {
  readonly breakBins100ms: ReadonlyArray<readonly [number, number]>;
  readonly fermataHolds: readonly TopoFermataHoldSig[];
  readonly phaseResets: readonly TopoPhaseResetSig[];
  readonly standaloneBins50ms: readonly number[];
}

export interface WarpSig {
  readonly pulsedBeatCount: number;
  readonly c0MeanLog2Ibi: number;
  readonly c1RampOctaves: number;
  readonly c2ArchOctaves: number;
  readonly ibiSpreadOctaves: number;
  readonly legendreResidRmsOct: number;
  readonly localWarpMaxDevMs: number;
}

export interface PhaseSig {
  readonly warpNormalizedPhase01: number;
  readonly hexadecantBin: number;
}

export interface MicroSigItem {
  readonly relRange01: readonly [number, number];
  readonly divisions: readonly number[];
  readonly cyclicGrouping: readonly number[] | null;
  readonly spanTuplets: ReadonlyArray<readonly [number, number]>;
  readonly swingGridDiv: number | null;
  readonly swingRatio: number;
  readonly emitSubdivisions: boolean;
}

export interface GrammarHypothesisSignature {
  readonly scopeUs: readonly [Us, Us];
  readonly tabuLayer: TabuLayer;
  readonly topoSig: TopoSig;
  readonly warpSig: WarpSig | null;
  readonly phaseSig: PhaseSig | null;
  readonly microSig: readonly MicroSigItem[];
  readonly key: string;
  readonly sourceOfferId?: OfferId;
}

export interface ActiveCoarseBeatDoor {
  readonly atUs: Us;
}

export interface ActiveFreePinDoor {
  readonly beatId: string;
  readonly atUs: Us;
}

export interface ActiveCueSnapDoor {
  readonly beatId: string;
  readonly atUs: Us;
  readonly role: string;
}

export interface ActiveUnbeatDoor {
  readonly unbeatId: string;
  readonly atUs: Us;
  readonly hardRadiusUs: Us;
  readonly replacedPriorBeatAtUs?: Us;
}

export interface ActiveClampedBoundaryDoor {
  readonly atUs: Us;
}

export interface ActiveKernelDoors {
  readonly scopeUs: readonly [Us, Us];
  readonly coarseBeats: readonly ActiveCoarseBeatDoor[];
  readonly freePins: readonly ActiveFreePinDoor[];
  readonly cueSnaps: readonly ActiveCueSnapDoor[];
  readonly unbeats: readonly ActiveUnbeatDoor[];
  readonly clampedBoundaries: readonly ActiveClampedBoundaryDoor[];
  readonly keepLocks: readonly L3KeepLock[];
}

export interface CounterfactualBeatSnapshot {
  readonly atUs: Us;
  readonly intent?: "observe" | "clamp";
  readonly boundTo?: { readonly anchorRole: string; readonly anchorAtUs: Us };
}

export interface CounterfactualEntityDiff {
  readonly kind: "beat" | "unbeat" | "boundary" | "segment" | "span";
  readonly before: Readonly<Record<string, unknown>> | null;
  readonly after: Readonly<Record<string, unknown>> | null;
}

export interface CounterfactualRecentEdit {
  readonly kind: "user_tx" | "accept_offers" | "reject_offers";
  readonly label?: string;
  readonly scope?: RangeUs;
  readonly diffs?: readonly CounterfactualEntityDiff[];
  readonly rejectedCount?: number;
}

export interface OfferGrammarPayload {
  readonly doc: RhythmGrammarDocument;
  readonly rendered: RenderedGrammar;
  readonly signature: GrammarHypothesisSignature;
  readonly energy: number;
  readonly energyBreakdown?: Readonly<Record<string, number>>;
  readonly changeSummary?: string;
  readonly operatorTrace?: string;
  readonly scopeUs: readonly [Us, Us];
  readonly altReadings?: readonly AltReadingSummary[];
}

export interface OfferGroupCandidateWire {
  readonly offerGroupId: string;
  readonly alternativeGroup: string;
  readonly doc: RhythmGrammarDocument;
  readonly rendered: RenderedGrammar;
  readonly energy: number;
  readonly energyBreakdown: Readonly<Record<string, number>>;
  readonly signature: GrammarHypothesisSignature;
  readonly changeSummary: string;
  readonly operatorTrace: string;
  readonly altReadings?: readonly AltReadingSummary[];
}

export interface GrammarSolveRequest {
  readonly scopeUs: readonly [Us, Us];
  readonly triggerRange: RangeUs;
  readonly baseDoc: RhythmGrammarDocument;
  readonly activeDoors: ActiveKernelDoors;
  readonly recentEdits: readonly CounterfactualRecentEdit[];
  readonly rejectedSignatures: readonly GrammarHypothesisSignature[];
}

export interface GrammarSolveResponse {
  readonly candidates: readonly OfferGroupCandidateWire[];
  readonly altReadings: readonly AltReadingSummary[];
  readonly timingMs: number;
  readonly diagnostics?: ReadonlyArray<{ readonly ruleId: string; readonly summary: string }>;
  readonly stageAEvaluated?: number;
  readonly stageBScreened?: number;
  readonly stageBRefined?: number;
}

// ---------------------------------------------------------------------------
// Wire Validation & Normalization Helpers
// ---------------------------------------------------------------------------

const VALID_INTERPS = new Set<InterpLaw>(["linear", "quad_ramp", "pchip"]);
const VALID_REGIMES = new Set<PulseEpochRegime>(["auto", "free"]);
const VALID_JUNCTIONS = new Set<EpochJunction>(["song_start", "continuous", "fermata", "phase_reset", "post_break"]);
const VALID_LOCK_KINDS = new Set<LockKind>(["none", "free_pin", "cue_snap", "keep_boundary", "keep_interior"]);
const VALID_KEEP_STAGES = new Set<KeepStage>(["harness_verified", "human_accepted"]);
const VALID_KEEP_LAYERS = new Set<KeepVerifiedLayer>(["beats", "micro"]);
const VALID_KEEP_VALIDITIES = new Set<KeepValidity>(["valid", "shifted", "contested"]);

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0 ? 1 : x;
}

export function isValidUsInt(v: unknown): v is Us {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function asRecord(v: unknown, label: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new KernelError("INVALID_SCALAR", `Expected object for ${label}`);
  }
  return v as Record<string, unknown>;
}

function assertSafeInt(v: unknown, label: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v)) {
    throw new KernelError("INVALID_SCALAR", `Expected safe integer for ${label}, got ${String(v)}`);
  }
  return v;
}

function assertFiniteNum(v: unknown, label: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new KernelError("INVALID_SCALAR", `Expected finite number for ${label}, got ${String(v)}`);
  }
  return v;
}

function normalizeUsPair(v: unknown, label: string): readonly [Us, Us] {
  if (!Array.isArray(v) || v.length !== 2) {
    throw new KernelError("INVALID_SCALAR", `Expected [startUs, endUs] tuple for ${label}`);
  }
  const lo = us(assertSafeInt(v[0], `${label}[0]`));
  const hi = us(assertSafeInt(v[1], `${label}[1]`));
  if (hi < lo) {
    throw new KernelError("OUT_OF_BOUNDS", `Invalid range [${lo}, ${hi}] for ${label}`);
  }
  return [lo, hi] as const;
}

export function normalizeRational(raw: unknown, label = "rational"): Rational {
  let num: number;
  let den: number;
  if (typeof raw === "number" && Number.isSafeInteger(raw)) {
    num = raw;
    den = 1;
  } else if (Array.isArray(raw) && raw.length === 2) {
    num = assertSafeInt(raw[0], `${label}[0]`);
    den = assertSafeInt(raw[1], `${label}[1]`);
  } else {
    const obj = asRecord(raw, label);
    num = assertSafeInt(obj["num"], `${label}.num`);
    den = assertSafeInt(obj["den"], `${label}.den`);
  }
  if (den === 0) throw new KernelError("INVALID_SCALAR", `${label}.den must be non-zero`);
  if (den < 0) {
    num = -num;
    den = -den;
  }
  const g = gcd(num, den);
  return { num: num / g, den: den / g };
}

export function createEmptyGrammarDocument(
  durationUs: Us,
  sampleRateHz = DEFAULT_GRAMMAR_SAMPLE_RATE,
): RhythmGrammarDocument {
  const dur = us(durationUs);
  if (dur <= 0) throw new KernelError("INVALID_SCALAR", "durationUs must be > 0");
  if (!Number.isSafeInteger(sampleRateHz) || sampleRateHz <= 0) {
    throw new KernelError("INVALID_SCALAR", `Invalid sampleRateHz: ${String(sampleRateHz)}`);
  }
  return {
    version: RHYTHM_GRAMMAR_IR_VERSION,
    durationUs: dur,
    sampleRateHz,
    l0Gauges: {},
    l1Timeline: [{ kind: "break_span", id: "brk_init", rangeUs: [us(0), dur] }],
    l2MicroSpans: [],
    l3HardLocks: {
      keepLocks: [],
      freePins: [],
      cueSnaps: [],
      unbeatLocks: [],
    },
  };
}

export function normalizeGrammarDocument(raw: unknown): RhythmGrammarDocument {
  const obj = asRecord(raw, "RhythmGrammarDocument");
  if (obj["version"] !== RHYTHM_GRAMMAR_IR_VERSION) {
    throw new KernelError("INVALID_SCALAR", `Unsupported IR version: ${String(obj["version"])}`);
  }
  const durationUs = us(assertSafeInt(obj["durationUs"], "durationUs"));
  if (durationUs <= 0) throw new KernelError("INVALID_SCALAR", "durationUs must be > 0");
  const sampleRateHz = assertSafeInt(obj["sampleRateHz"] ?? DEFAULT_GRAMMAR_SAMPLE_RATE, "sampleRateHz");
  if (sampleRateHz <= 0) throw new KernelError("INVALID_SCALAR", "sampleRateHz must be > 0");

  const gaugesRaw = obj["l0Gauges"] !== undefined ? asRecord(obj["l0Gauges"], "l0Gauges") : {};
  const l0Gauges: Record<string, L0EpochGauge> = {};
  for (const [eid, gVal] of Object.entries(gaugesRaw)) {
    const g = asRecord(gVal, `l0Gauges.${eid}`);
    const meterRaw = g["meter"];
    let meter: MeterSpec | null = null;
    if (meterRaw !== undefined && meterRaw !== null) {
      const mo = asRecord(meterRaw, `l0Gauges.${eid}.meter`);
      meter = {
        numerator: assertSafeInt(mo["numerator"], `l0Gauges.${eid}.meter.numerator`),
        denominator: assertSafeInt(mo["denominator"], `l0Gauges.${eid}.meter.denominator`),
      };
    }
    const downbeatModQRaw = g["downbeatModQ"];
    l0Gauges[eid] = {
      epochId: String(g["epochId"] ?? eid),
      scaleNum: assertSafeInt(g["scaleNum"] ?? 1, `l0Gauges.${eid}.scaleNum`),
      scaleDen: assertSafeInt(g["scaleDen"] ?? 1, `l0Gauges.${eid}.scaleDen`),
      phaseOffset: normalizeRational(g["phaseOffset"] ?? { num: 0, den: 1 }, `l0Gauges.${eid}.phaseOffset`),
      meter,
      downbeatModQ:
        downbeatModQRaw === undefined || downbeatModQRaw === null
          ? null
          : assertSafeInt(downbeatModQRaw, `l0Gauges.${eid}.downbeatModQ`),
    };
  }

  const timelineRaw = Array.isArray(obj["l1Timeline"]) ? obj["l1Timeline"] : [];
  const l1Timeline: L1TimelineElement[] = timelineRaw.map((elRaw, idx) => {
    const el = asRecord(elRaw, `l1Timeline[${idx}]`);
    const kind = el["kind"];
    if (kind === "pulse_epoch") {
      if ("beatOverrides" in el && el["beatOverrides"] !== undefined && el["beatOverrides"] !== null) {
        throw new KernelError("INVALID_OPERATION", `l1Timeline[${idx}] carries forbidden beatOverrides`);
      }
      const regime = String(el["regime"] ?? "auto") as PulseEpochRegime;
      if (!VALID_REGIMES.has(regime)) throw new KernelError("INVALID_SCALAR", `Invalid regime: ${regime}`);
      const junction = String(el["junctionFromPrev"] ?? "song_start") as EpochJunction;
      if (!VALID_JUNCTIONS.has(junction)) throw new KernelError("INVALID_SCALAR", `Invalid junctionFromPrev: ${junction}`);
      const kfsRaw = Array.isArray(el["keyframes"]) ? el["keyframes"] : [];
      const keyframes: L1BeatKeyframe[] = kfsRaw.map((kfRaw, kIdx) => {
        const kf = asRecord(kfRaw, `l1Timeline[${idx}].keyframes[${kIdx}]`);
        if ("deltaUs" in kf && kf["deltaUs"] !== undefined && kf["deltaUs"] !== null) {
          throw new KernelError("INVALID_OPERATION", `l1Timeline[${idx}].keyframes[${kIdx}] carries forbidden deltaUs`);
        }
        const interp = String(kf["interpToNext"] ?? "linear") as InterpLaw;
        if (!VALID_INTERPS.has(interp)) throw new KernelError("INVALID_SCALAR", `Invalid interpToNext: ${interp}`);
        const lockKind = kf["lockKind"] !== undefined ? (String(kf["lockKind"]) as LockKind) : undefined;
        if (lockKind !== undefined && !VALID_LOCK_KINDS.has(lockKind)) {
          throw new KernelError("INVALID_SCALAR", `Invalid lockKind: ${lockKind}`);
        }
        const outKf: L1BeatKeyframe = {
          qRef: assertSafeInt(kf["qRef"] ?? kf["q"], `keyframes[${kIdx}].qRef`),
          atUs: us(assertSafeInt(kf["atUs"], `keyframes[${kIdx}].atUs`)),
          holdUs: us(assertSafeInt(kf["holdUs"] ?? 0, `keyframes[${kIdx}].holdUs`)),
          interpToNext: interp,
          rampSkew: assertFiniteNum(kf["rampSkew"] ?? 0, `keyframes[${kIdx}].rampSkew`),
          ...(kf["subUsOffset"] !== undefined ? { subUsOffset: assertFiniteNum(kf["subUsOffset"], "subUsOffset") } : {}),
          ...(kf["pinnedRightSlopeUsPerBeat"] !== undefined
            ? {
                pinnedRightSlopeUsPerBeat:
                  kf["pinnedRightSlopeUsPerBeat"] === null
                    ? null
                    : assertFiniteNum(kf["pinnedRightSlopeUsPerBeat"], "pinnedRightSlopeUsPerBeat"),
              }
            : {}),
          ...(kf["pinnedNextLeftSlopeUsPerBeat"] !== undefined
            ? {
                pinnedNextLeftSlopeUsPerBeat:
                  kf["pinnedNextLeftSlopeUsPerBeat"] === null
                    ? null
                    : assertFiniteNum(kf["pinnedNextLeftSlopeUsPerBeat"], "pinnedNextLeftSlopeUsPerBeat"),
              }
            : {}),
          ...(kf["pinnedBeatId"] !== undefined
            ? { pinnedBeatId: kf["pinnedBeatId"] === null ? null : String(kf["pinnedBeatId"]) }
            : {}),
          ...(lockKind !== undefined && lockKind !== "none" ? { lockKind } : {}),
          ...(kf["downbeat"] !== undefined
            ? { downbeat: kf["downbeat"] === null ? null : Boolean(kf["downbeat"]) }
            : {}),
        };
        return outKf;
      });
      const tailRaw = el["tailBeatSpanUs"];
      const headRaw = el["headBeatSpanUs"];
      const keepIdRaw = el["lockedByKeepSpanId"];
      return {
        kind: "pulse_epoch",
        id: String(el["id"]),
        rangeUs: normalizeUsPair(el["rangeUs"], `l1Timeline[${idx}].rangeUs`),
        regime,
        junctionFromPrev: junction,
        keyframes,
        tailBeatSpanUs: tailRaw === undefined || tailRaw === null ? null : us(assertSafeInt(tailRaw, "tailBeatSpanUs")),
        ...(headRaw !== undefined
          ? { headBeatSpanUs: headRaw === null ? null : us(assertSafeInt(headRaw, "headBeatSpanUs")) }
          : {}),
        ...(keepIdRaw !== undefined
          ? { lockedByKeepSpanId: keepIdRaw === null ? null : String(keepIdRaw) }
          : {}),
      };
    }
    if (kind === "break_span") {
      const keepIdRaw = el["lockedByKeepSpanId"];
      return {
        kind: "break_span",
        id: String(el["id"]),
        rangeUs: normalizeUsPair(el["rangeUs"], `l1Timeline[${idx}].rangeUs`),
        ...(keepIdRaw !== undefined
          ? { lockedByKeepSpanId: keepIdRaw === null ? null : String(keepIdRaw) }
          : {}),
      };
    }
    if (kind === "standalone_beat") {
      const lockKind = el["lockKind"] !== undefined ? (String(el["lockKind"]) as LockKind) : undefined;
      if (lockKind !== undefined && !VALID_LOCK_KINDS.has(lockKind)) {
        throw new KernelError("INVALID_SCALAR", `Invalid lockKind: ${lockKind}`);
      }
      const keepIdRaw = el["lockedByKeepSpanId"];
      return {
        kind: "standalone_beat",
        id: String(el["id"]),
        atUs: us(assertSafeInt(el["atUs"], `l1Timeline[${idx}].atUs`)),
        holdUs: us(assertSafeInt(el["holdUs"] ?? 0, `l1Timeline[${idx}].holdUs`)),
        downbeat: el["downbeat"] === undefined || el["downbeat"] === null ? null : Boolean(el["downbeat"]),
        ...(el["pinnedBeatId"] !== undefined
          ? { pinnedBeatId: el["pinnedBeatId"] === null ? null : String(el["pinnedBeatId"]) }
          : {}),
        ...(lockKind !== undefined && lockKind !== "none" ? { lockKind } : {}),
        ...(keepIdRaw !== undefined
          ? { lockedByKeepSpanId: keepIdRaw === null ? null : String(keepIdRaw) }
          : {}),
      };
    }
    throw new KernelError("INVALID_SCALAR", `Unknown L1TimelineElement kind: ${String(kind)}`);
  });

  const microRaw = Array.isArray(obj["l2MicroSpans"]) ? obj["l2MicroSpans"] : [];
  const l2MicroSpans: L2MicroSpan[] = microRaw.map((msRaw, idx) => {
    const ms = asRecord(msRaw, `l2MicroSpans[${idx}]`);
    const swingRaw = ms["swing"];
    const swing: SwingSpec | null =
      swingRaw === undefined || swingRaw === null
        ? null
        : (() => {
            const sObj = asRecord(swingRaw, `l2MicroSpans[${idx}].swing`);
            return {
              gridDiv: assertSafeInt(sObj["gridDiv"] ?? 1, "swing.gridDiv"),
              ratio: assertFiniteNum(sObj["ratio"], "swing.ratio"),
            };
          })();
    const grpRaw = ms["grouping"];
    const grouping: GroupingSpec | null =
      grpRaw === undefined || grpRaw === null
        ? null
        : (() => {
            const gObj = asRecord(grpRaw, `l2MicroSpans[${idx}].grouping`);
            const steps = Array.isArray(gObj["steps"])
              ? gObj["steps"].map((s, si) => assertSafeInt(s, `grouping.steps[${si}]`))
              : [];
            const maskRaw = gObj["activeStepMask"];
            return {
              baseDivision: assertSafeInt(gObj["baseDivision"], "grouping.baseDivision"),
              steps,
              emitSubdivisions: Boolean(gObj["emitSubdivisions"] ?? false),
              ...(maskRaw !== undefined
                ? {
                    activeStepMask:
                      maskRaw === null ? null : Array.isArray(maskRaw) ? maskRaw.map((b) => Boolean(b)) : null,
                  }
                : {}),
            };
          })();
    const tupletsRaw = Array.isArray(ms["spanTuplets"]) ? ms["spanTuplets"] : [];
    const spanTuplets: SpanTupletSpec[] = tupletsRaw.map((tRaw, ti) => {
      const t = asRecord(tRaw, `spanTuplets[${ti}]`);
      return {
        spanBeats: assertSafeInt(t["spanBeats"], `spanTuplets[${ti}].spanBeats`),
        count: assertSafeInt(t["count"], `spanTuplets[${ti}].count`),
      };
    });
    const ovRaw = Array.isArray(ms["microOverrides"]) ? ms["microOverrides"] : [];
    const microOverrides: MicroOverride[] = ovRaw.map((oRaw, oi) => {
      const o = asRecord(oRaw, `microOverrides[${oi}]`);
      return {
        qOffset: normalizeRational(o["qOffset"], `microOverrides[${oi}].qOffset`),
        deltaUs: assertSafeInt(o["deltaUs"], `microOverrides[${oi}].deltaUs`),
      };
    });
    const divsRaw = Array.isArray(ms["divisions"]) ? ms["divisions"] : [1];
    const clipRaw = ms["clipRangeUs"];
    return {
      id: String(ms["id"]),
      epochId: String(ms["epochId"]),
      qStart: normalizeRational(ms["qStart"], `l2MicroSpans[${idx}].qStart`),
      qEnd: normalizeRational(ms["qEnd"], `l2MicroSpans[${idx}].qEnd`),
      divisions: divsRaw.map((d, di) => assertSafeInt(d, `l2MicroSpans[${idx}].divisions[${di}]`)),
      swing,
      grouping,
      spanTuplets,
      microOverrides,
      ...(clipRaw !== undefined
        ? { clipRangeUs: clipRaw === null ? null : normalizeUsPair(clipRaw, `l2MicroSpans[${idx}].clipRangeUs`) }
        : {}),
    };
  });

  const locksRaw = obj["l3HardLocks"] !== undefined ? asRecord(obj["l3HardLocks"], "l3HardLocks") : {};
  const keepLocks: L3KeepLock[] = (Array.isArray(locksRaw["keepLocks"]) ? locksRaw["keepLocks"] : []).map((kRaw, idx) => {
    const k = asRecord(kRaw, `keepLocks[${idx}]`);
    const stage = String(k["stage"] ?? "harness_verified") as KeepStage;
    if (!VALID_KEEP_STAGES.has(stage)) throw new KernelError("INVALID_SCALAR", `Invalid keep stage: ${stage}`);
    const validity = String(k["validity"] ?? "valid") as KeepValidity;
    if (!VALID_KEEP_VALIDITIES.has(validity)) throw new KernelError("INVALID_SCALAR", `Invalid keep validity: ${validity}`);
    const layersRaw = Array.isArray(k["verifiedLayers"]) ? k["verifiedLayers"] : ["beats"];
    const verifiedLayers = layersRaw.map((l) => {
      const ls = String(l) as KeepVerifiedLayer;
      if (!VALID_KEEP_LAYERS.has(ls)) throw new KernelError("INVALID_SCALAR", `Invalid verifiedLayer: ${ls}`);
      return ls;
    });
    const expBeatsRaw = k["expectedBeatTimesUs"];
    const expMicroRaw = k["expectedMicroTimesUs"];
    return {
      id: String(k["id"]),
      rangeUs: normalizeUsPair(k["rangeUs"], `keepLocks[${idx}].rangeUs`),
      stage,
      verifiedLayers,
      uncertaintyUs: us(assertSafeInt(k["uncertaintyUs"] ?? 0, `keepLocks[${idx}].uncertaintyUs`)),
      validity,
      ...(k["leftBoundarySlopeUsPerBeat"] !== undefined
        ? {
            leftBoundarySlopeUsPerBeat:
              k["leftBoundarySlopeUsPerBeat"] === null
                ? null
                : assertFiniteNum(k["leftBoundarySlopeUsPerBeat"], "leftBoundarySlopeUsPerBeat"),
          }
        : {}),
      ...(k["rightBoundarySlopeUsPerBeat"] !== undefined
        ? {
            rightBoundarySlopeUsPerBeat:
              k["rightBoundarySlopeUsPerBeat"] === null
                ? null
                : assertFiniteNum(k["rightBoundarySlopeUsPerBeat"], "rightBoundarySlopeUsPerBeat"),
          }
        : {}),
      ...(expBeatsRaw !== undefined
        ? {
            expectedBeatTimesUs:
              expBeatsRaw === null
                ? null
                : Array.isArray(expBeatsRaw)
                  ? expBeatsRaw.map((t, ti) => us(assertSafeInt(t, `expectedBeatTimesUs[${ti}]`)))
                  : null,
          }
        : {}),
      ...(expMicroRaw !== undefined
        ? {
            expectedMicroTimesUs:
              expMicroRaw === null
                ? null
                : Array.isArray(expMicroRaw)
                  ? expMicroRaw.map((item, mi) => {
                      if (!Array.isArray(item) || item.length !== 2) {
                        throw new KernelError("INVALID_SCALAR", `Invalid expectedMicroTimesUs[${mi}]`);
                      }
                      return [us(assertSafeInt(item[0], `expectedMicroTimesUs[${mi}][0]`)), String(item[1])] as const;
                    })
                  : null,
          }
        : {}),
    };
  });
  const freePins: FreePinLock[] = (Array.isArray(locksRaw["freePins"]) ? locksRaw["freePins"] : []).map((fpRaw, idx) => {
    const fp = asRecord(fpRaw, `freePins[${idx}]`);
    return { beatId: String(fp["beatId"]), atUs: us(assertSafeInt(fp["atUs"], `freePins[${idx}].atUs`)) };
  });
  const cueSnaps: CueSnapLock[] = (Array.isArray(locksRaw["cueSnaps"]) ? locksRaw["cueSnaps"] : []).map((csRaw, idx) => {
    const cs = asRecord(csRaw, `cueSnaps[${idx}]`);
    return {
      beatId: String(cs["beatId"]),
      atUs: us(assertSafeInt(cs["atUs"], `cueSnaps[${idx}].atUs`)),
      role: String(cs["role"] ?? "transient"),
      ...(cs["soundId"] !== undefined ? { soundId: cs["soundId"] === null ? null : String(cs["soundId"]) } : {}),
    };
  });
  const unbeatLocks: UnbeatLock[] = (Array.isArray(locksRaw["unbeatLocks"]) ? locksRaw["unbeatLocks"] : []).map(
    (ubRaw, idx) => {
      const ub = asRecord(ubRaw, `unbeatLocks[${idx}]`);
      const atVal = us(assertSafeInt(ub["atUs"], `unbeatLocks[${idx}].atUs`));
      return {
        unbeatId: String(ub["unbeatId"] ?? `ub_${atVal}`),
        atUs: atVal,
        hardRadiusUs: us(assertSafeInt(ub["hardRadiusUs"] ?? DEFAULT_UNBEAT_HARD_RADIUS_US, `unbeatLocks[${idx}].hardRadiusUs`)),
      };
    },
  );
  const clampedBoundariesRaw = locksRaw["clampedBoundariesUs"];
  const clampedBoundariesUs =
    Array.isArray(clampedBoundariesRaw) && clampedBoundariesRaw.length > 0
      ? clampedBoundariesRaw.map((cb, idx) => us(assertSafeInt(cb, `clampedBoundariesUs[${idx}]`)))
      : undefined;

  const l3HardLocks: L3HardLocks = {
    keepLocks,
    freePins,
    cueSnaps,
    unbeatLocks,
    ...(clampedBoundariesUs !== undefined ? { clampedBoundariesUs } : {}),
  };

  const masksRaw = obj["l3ObservationMasks"];
  const l3ObservationMasks =
    Array.isArray(masksRaw) && masksRaw.length > 0
      ? masksRaw.map((mRaw, idx) => {
          const m = asRecord(mRaw, `l3ObservationMasks[${idx}]`);
          return {
            epochId: String(m["epochId"]),
            q: assertSafeInt(m["q"], `l3ObservationMasks[${idx}].q`),
            pAnchored: assertFiniteNum(m["pAnchored"], `l3ObservationMasks[${idx}].pAnchored`),
            dominantChannel: String(m["dominantChannel"] ?? "transient_sharp"),
          };
        })
      : undefined;

  const altsRaw = obj["altReadings"];
  const altReadings =
    Array.isArray(altsRaw) && altsRaw.length > 0
      ? altsRaw.map((aRaw, idx) => {
          const a = asRecord(aRaw, `altReadings[${idx}]`);
          const patch =
            a["patch"] !== undefined && a["patch"] !== null && typeof a["patch"] === "object" && !Array.isArray(a["patch"])
              ? (a["patch"] as Record<string, unknown>)
              : {};
          return {
            label: String(a["label"]),
            scopeUs: normalizeUsPair(a["scopeUs"], `altReadings[${idx}].scopeUs`),
            energyDelta: assertFiniteNum(a["energyDelta"], `altReadings[${idx}].energyDelta`),
            signatureKey: String(a["signatureKey"]),
            patch,
          };
        })
      : undefined;

  return {
    version: RHYTHM_GRAMMAR_IR_VERSION,
    durationUs,
    sampleRateHz,
    l0Gauges,
    l1Timeline,
    l2MicroSpans,
    l3HardLocks,
    ...(l3ObservationMasks !== undefined ? { l3ObservationMasks } : {}),
    ...(altReadings !== undefined ? { altReadings } : {}),
  };
}

export function validateGrammarDocumentWire(raw: unknown): readonly string[] {
  const errors: string[] = [];
  let doc: RhythmGrammarDocument;
  try {
    doc = normalizeGrammarDocument(raw);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
    return errors;
  }
  const dur = doc.durationUs;
  for (const [eid, g] of Object.entries(doc.l0Gauges)) {
    if (g.epochId !== eid) errors.push(`l0Gauges['${eid}'].epochId mismatch`);
    if (g.scaleNum <= 0 || g.scaleDen <= 0) errors.push(`l0Gauges['${eid}'] scale must be positive`);
    const phi = g.phaseOffset.num / g.phaseOffset.den;
    if (phi < 0 || phi >= 1) errors.push(`l0Gauges['${eid}'] phaseOffset must lie in [0, 1)`);
  }
  let prevCursor = 0;
  const epochIds = new Set<string>();
  const seenIds = new Set<string>();
  for (let i = 0; i < doc.l1Timeline.length; i++) {
    const el = doc.l1Timeline[i]!;
    if (!el.id || seenIds.has(el.id)) errors.push(`l1Timeline[${i}] empty or duplicate id '${el.id}'`);
    seenIds.add(el.id);
    if (el.kind === "standalone_beat") {
      if (el.atUs > dur) errors.push(`standalone_beat '${el.id}' out of bounds`);
      if (el.atUs < prevCursor) errors.push(`standalone_beat '${el.id}' overlaps previous element`);
      if (el.atUs + el.holdUs > dur) errors.push(`standalone_beat '${el.id}' hold exceeds durationUs`);
      prevCursor = Math.max(prevCursor, el.atUs);
    } else {
      const [lo, hi] = el.rangeUs;
      if (lo >= hi || hi > dur) errors.push(`${el.kind} '${el.id}' invalid range [${lo}, ${hi}]`);
      if (lo < prevCursor) errors.push(`${el.kind} '${el.id}' overlaps previous element ending at ${prevCursor}`);
      prevCursor = Math.max(prevCursor, hi);
      if (el.kind === "pulse_epoch") {
        epochIds.add(el.id);
        if (el.keyframes.length === 0) errors.push(`pulse_epoch '${el.id}' must have >= 1 keyframe`);
        if (el.keyframes.length === 1 && el.tailBeatSpanUs === null) {
          errors.push(`pulse_epoch '${el.id}' with 1 keyframe requires tailBeatSpanUs`);
        }
        for (let k = 0; k < el.keyframes.length; k++) {
          const kf = el.keyframes[k]!;
          if (kf.atUs < lo || kf.atUs > hi) errors.push(`pulse_epoch '${el.id}' kf[${k}].atUs out of range`);
          if (k > 0) {
            const prev = el.keyframes[k - 1]!;
            if (kf.qRef <= prev.qRef) errors.push(`pulse_epoch '${el.id}' kf[${k}].qRef not strictly increasing`);
            if (kf.atUs <= prev.atUs + prev.holdUs) errors.push(`pulse_epoch '${el.id}' kf[${k}].atUs <= prev atUs+holdUs`);
          }
          if (Math.abs(kf.rampSkew) >= 1) errors.push(`pulse_epoch '${el.id}' kf[${k}].rampSkew must satisfy |skew| < 1`);
        }
      }
    }
  }
  for (let i = 0; i < doc.l2MicroSpans.length; i++) {
    const ms = doc.l2MicroSpans[i]!;
    if (!epochIds.has(ms.epochId)) errors.push(`l2MicroSpans[${i}] references unknown pulse_epoch '${ms.epochId}'`);
    if (ms.qStart.num * ms.qEnd.den >= ms.qEnd.num * ms.qStart.den) {
      errors.push(`l2MicroSpans[${i}] requires qStart < qEnd`);
    }
    if (ms.swing !== null && (ms.swing.gridDiv < 1 || ms.swing.ratio < 0.45 - 1e-9 || ms.swing.ratio > 0.8 + 1e-9)) {
      errors.push(`l2MicroSpans[${i}] invalid swing`);
    }
  }
  return errors;
}

export function normalizeGrammarSignature(raw: unknown): GrammarHypothesisSignature {
  const obj = asRecord(raw, "GrammarHypothesisSignature");
  const scopeUs = normalizeUsPair(obj["scopeUs"], "signature.scopeUs");
  const tabuLayer: TabuLayer = obj["tabuLayer"] === "L2_only" ? "L2_only" : "L0_L1";
  const topoRaw = asRecord(obj["topoSig"] ?? {}, "signature.topoSig");
  const breakBins100ms = (Array.isArray(topoRaw["breakBins100ms"]) ? topoRaw["breakBins100ms"] : []).map((b, i) => {
    if (!Array.isArray(b) || b.length !== 2) throw new KernelError("INVALID_SCALAR", `Invalid breakBins100ms[${i}]`);
    return [assertSafeInt(b[0], `breakBins100ms[${i}][0]`), assertSafeInt(b[1], `breakBins100ms[${i}][1]`)] as const;
  });
  const fermataHolds = (Array.isArray(topoRaw["fermataHolds"]) ? topoRaw["fermataHolds"] : []).map((x, i) => {
    if (Array.isArray(x) && x.length === 2) {
      return { atBin100ms: assertSafeInt(x[0], `fermataHolds[${i}][0]`), holdBin50ms: assertSafeInt(x[1], `fermataHolds[${i}][1]`) };
    }
    const xo = asRecord(x, `fermataHolds[${i}]`);
    return {
      atBin100ms: assertSafeInt(xo["atBin100ms"], `fermataHolds[${i}].atBin100ms`),
      holdBin50ms: assertSafeInt(xo["holdBin50ms"], `fermataHolds[${i}].holdBin50ms`),
    };
  });
  const phaseResets = (Array.isArray(topoRaw["phaseResets"]) ? topoRaw["phaseResets"] : []).map((x, i) => {
    if (Array.isArray(x) && x.length === 2) {
      return { atBin100ms: assertSafeInt(x[0], `phaseResets[${i}][0]`), jumpOctant: assertSafeInt(x[1], `phaseResets[${i}][1]`) };
    }
    const xo = asRecord(x, `phaseResets[${i}]`);
    return {
      atBin100ms: assertSafeInt(xo["atBin100ms"], `phaseResets[${i}].atBin100ms`),
      jumpOctant: assertSafeInt(xo["jumpOctant"], `phaseResets[${i}].jumpOctant`),
    };
  });
  const standaloneBins50ms = (Array.isArray(topoRaw["standaloneBins50ms"]) ? topoRaw["standaloneBins50ms"] : []).map(
    (s, i) => assertSafeInt(s, `standaloneBins50ms[${i}]`),
  );

  const warpRaw = obj["warpSig"];
  const warpSig: WarpSig | null =
    warpRaw === undefined || warpRaw === null
      ? null
      : (() => {
          const w = asRecord(warpRaw, "signature.warpSig");
          return {
            pulsedBeatCount: assertSafeInt(w["pulsedBeatCount"], "warpSig.pulsedBeatCount"),
            c0MeanLog2Ibi: assertFiniteNum(w["c0MeanLog2Ibi"], "warpSig.c0MeanLog2Ibi"),
            c1RampOctaves: assertFiniteNum(w["c1RampOctaves"], "warpSig.c1RampOctaves"),
            c2ArchOctaves: assertFiniteNum(w["c2ArchOctaves"], "warpSig.c2ArchOctaves"),
            ibiSpreadOctaves: assertFiniteNum(w["ibiSpreadOctaves"] ?? 0, "warpSig.ibiSpreadOctaves"),
            legendreResidRmsOct: assertFiniteNum(w["legendreResidRmsOct"] ?? 0, "warpSig.legendreResidRmsOct"),
            localWarpMaxDevMs: assertFiniteNum(w["localWarpMaxDevMs"] ?? 0, "warpSig.localWarpMaxDevMs"),
          };
        })();

  const phaseRaw = obj["phaseSig"];
  const phaseSig: PhaseSig | null =
    phaseRaw === undefined || phaseRaw === null
      ? null
      : (() => {
          const p = asRecord(phaseRaw, "signature.phaseSig");
          return {
            warpNormalizedPhase01: assertFiniteNum(p["warpNormalizedPhase01"], "phaseSig.warpNormalizedPhase01"),
            hexadecantBin: assertSafeInt(p["hexadecantBin"], "phaseSig.hexadecantBin"),
          };
        })();

  const microSig: MicroSigItem[] = (Array.isArray(obj["microSig"]) ? obj["microSig"] : []).map((mRaw, i) => {
    const m = asRecord(mRaw, `signature.microSig[${i}]`);
    const rr = m["relRange01"];
    if (!Array.isArray(rr) || rr.length !== 2) throw new KernelError("INVALID_SCALAR", `Invalid microSig[${i}].relRange01`);
    const cgRaw = m["cyclicGrouping"];
    const tupletsRaw = Array.isArray(m["spanTuplets"]) ? m["spanTuplets"] : [];
    return {
      relRange01: [assertFiniteNum(rr[0], "relRange01[0]"), assertFiniteNum(rr[1], "relRange01[1]")] as const,
      divisions: (Array.isArray(m["divisions"]) ? m["divisions"] : [1]).map((d, di) =>
        assertSafeInt(d, `microSig[${i}].divisions[${di}]`),
      ),
      cyclicGrouping:
        cgRaw === undefined || cgRaw === null
          ? null
          : Array.isArray(cgRaw)
            ? cgRaw.map((x, xi) => assertSafeInt(x, `microSig[${i}].cyclicGrouping[${xi}]`))
            : null,
      spanTuplets: tupletsRaw.map((t, ti) => {
        if (!Array.isArray(t) || t.length !== 2) throw new KernelError("INVALID_SCALAR", `Invalid spanTuplets[${ti}]`);
        return [assertSafeInt(t[0], `spanTuplets[${ti}][0]`), assertSafeInt(t[1], `spanTuplets[${ti}][1]`)] as const;
      }),
      swingGridDiv:
        m["swingGridDiv"] === undefined || m["swingGridDiv"] === null
          ? null
          : assertSafeInt(m["swingGridDiv"], `microSig[${i}].swingGridDiv`),
      swingRatio: assertFiniteNum(m["swingRatio"] ?? 0.5, `microSig[${i}].swingRatio`),
      emitSubdivisions: Boolean(m["emitSubdivisions"] ?? true),
    };
  });

  return {
    scopeUs,
    tabuLayer,
    topoSig: { breakBins100ms, fermataHolds, phaseResets, standaloneBins50ms },
    warpSig,
    phaseSig,
    microSig,
    key: String(obj["key"] ?? ""),
  };
}
