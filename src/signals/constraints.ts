import { computed } from "alien-signals";
import {
  type Beat, type Boundary, type ConstraintIR, type KeptRegion, type KernelState, type RangeUs,
  type Segment, type Sound, type SoundFacet, type SoundId, type Span, type Unbeat, rangeUs, us,
} from "../types/index.ts";
import type { Us } from "../types/index.ts";
import type { ReactiveKernelStore, TrackedReader } from "./store.ts";

export interface CompletionStatus {
  readonly isFinished: boolean;
  readonly keptRanges: readonly RangeUs[];
  readonly unkeptRanges: readonly RangeUs[];
  readonly keptDurationUs: Us;
  readonly totalDurationUs: Us;
}

export type ScopeClipLeftReason = "song_start" | "segment" | "clamped_boundary" | "keep" | "radius";
export type ScopeClipRightReason = "song_end" | "segment" | "clamped_boundary" | "keep" | "radius";

export interface ExpandBoundedScopeOptions {
  readonly radiusUs?: Us | number;
  readonly clipToSegment?: boolean;
  readonly clipToClampedBoundary?: boolean;
}

export interface ExpandedBoundedScope {
  readonly scope: RangeUs;
  readonly clippedLeftBy: ScopeClipLeftReason;
  readonly clippedRightBy: ScopeClipRightReason;
  readonly leftPinBeat?: Beat;
  readonly rightPinBeat?: Beat;
}

const DEFAULT_BOUNDED_SCOPE_RADIUS_US = 8_000_000;

function computeCompletionFromParts(
  totalDurationUs: Us,
  segments: readonly Segment[],
  spans: Iterable<Span>,
): CompletionStatus {
  if (totalDurationUs <= 0) {
    return {
      isFinished: false,
      keptRanges: [],
      unkeptRanges: [],
      keptDurationUs: us(0),
      totalDurationUs,
    };
  }

  const raw: Array<{ startUs: number; endUs: number }> = [];
  for (const seg of segments) {
    if (seg.approval === undefined) continue;
    const lo = Math.max(0, seg.startUs);
    const hi = Math.min(totalDurationUs, seg.endUs);
    if (hi > lo) raw.push({ startUs: lo, endUs: hi });
  }
  for (const sp of spans) {
    if (sp.policy !== "keep" || sp.approval === undefined) continue;
    const lo = Math.max(0, sp.startUs);
    const hi = Math.min(totalDurationUs, sp.endUs);
    if (hi > lo) raw.push({ startUs: lo, endUs: hi });
  }

  raw.sort((a, b) => a.startUs - b.startUs || a.endUs - b.endUs);

  const keptRanges: RangeUs[] = [];
  for (const r of raw) {
    const prev = keptRanges[keptRanges.length - 1];
    if (prev !== undefined && r.startUs <= prev.endUs) {
      if (r.endUs > prev.endUs) {
        keptRanges[keptRanges.length - 1] = rangeUs(prev.startUs, r.endUs);
      }
    } else {
      keptRanges.push(rangeUs(r.startUs, r.endUs));
    }
  }

  const unkeptRanges: RangeUs[] = [];
  let cursor = 0;
  let keptTotal = 0;
  for (const r of keptRanges) {
    if (r.startUs > cursor) unkeptRanges.push(rangeUs(cursor, r.startUs));
    keptTotal += r.endUs - r.startUs;
    cursor = r.endUs;
  }
  if (cursor < totalDurationUs) {
    unkeptRanges.push(rangeUs(cursor, totalDurationUs));
  }

  return {
    isFinished: totalDurationUs > 0 && unkeptRanges.length === 0,
    keptRanges,
    unkeptRanges,
    keptDurationUs: us(keptTotal),
    totalDurationUs,
  };
}

export function computeCompletionStatus(state: KernelState): CompletionStatus {
  return computeCompletionFromParts(state.audio.durationUs, state.segments, state.spans.values());
}

export function createCompletionSignal(store: ReactiveKernelStore, onCompute?: () => void): () => CompletionStatus {
  return computed<CompletionStatus>(() => {
    onCompute?.();
    return computeCompletionFromParts(store.state.audio.durationUs, store.segmentsSig(), store.spansSig().values());
  });
}

/**
 * `C5` `Keep`-safe bounded interval clipping and nearest-beat edge lookup only.
 *
 * Clips an edit trigger range against song bounds, optional enclosing segment bounds, and all
 * approved `Keep` intervals (guaranteeing `0 µs` overlap with any `Keep` interior), and returns
 * the nearest existing beat pointers at or outside each clipped edge. This helper does NOT assume
 * `clipToSegment` forbids standalone post-`break` beats, nor does it replace parametric keyframe
 * or regime-boundary states in the forthcoming Rhythm-Grammar IR.
 */
export function expandBoundedScope(
  state: KernelState,
  triggerRange: RangeUs,
  options?: ExpandBoundedScopeOptions,
): ExpandedBoundedScope | null {
  const dur = state.audio.durationUs;
  if (dur <= 0) return null;

  const radiusUs = options?.radiusUs !== undefined ? us(options.radiusUs) : us(DEFAULT_BOUNDED_SCOPE_RADIUS_US);
  const clipToSegment = options?.clipToSegment ?? true;
  const clipToClampedBoundary = options?.clipToClampedBoundary ?? false;

  const trigStart = Math.max(0, Math.min(dur, triggerRange.startUs));
  const trigEnd = Math.max(trigStart, Math.min(dur, triggerRange.endUs));
  const { keptRanges } = computeCompletionStatus(state);

  let coreStart = trigStart;
  let coreEnd = trigEnd;

  if (trigStart === trigEnd) {
    for (const k of keptRanges) {
      if (k.startUs < trigStart && trigStart < k.endUs) return null;
      if (trigStart === 0 && k.startUs === 0) return null;
      if (trigStart === dur && k.endUs === dur) return null;
    }
  } else {
    const unkeptPieces: Array<{ start: number; end: number }> = [];
    let cursor = trigStart;
    for (const k of keptRanges) {
      if (k.endUs <= cursor) continue;
      if (k.startUs >= trigEnd) break;
      if (k.startUs > cursor) unkeptPieces.push({ start: cursor, end: Math.min(trigEnd, k.startUs) });
      cursor = Math.max(cursor, k.endUs);
      if (cursor >= trigEnd) break;
    }
    if (cursor < trigEnd) unkeptPieces.push({ start: cursor, end: trigEnd });
    if (unkeptPieces.length === 0) return null;
    unkeptPieces.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
    coreStart = unkeptPieces[0]!.start;
    coreEnd = unkeptPieces[0]!.end;
  }

  let clampedBoundaryTimes: number[] = [];
  if (clipToClampedBoundary) {
    clampedBoundaryTimes = Array.from(state.boundaries.values())
      .filter((b) => b.intent === "clamp")
      .map((b) => b.atUs as number)
      .sort((a, b) => a - b);
    if (coreStart < coreEnd && clampedBoundaryTimes.length > 0) {
      const splitPieces: Array<{ start: number; end: number }> = [];
      let segCur = coreStart;
      for (const cb of clampedBoundaryTimes) {
        if (cb <= segCur) continue;
        if (cb >= coreEnd) break;
        splitPieces.push({ start: segCur, end: cb });
        segCur = cb;
      }
      if (segCur < coreEnd) splitPieces.push({ start: segCur, end: coreEnd });
      if (splitPieces.length > 1) {
        splitPieces.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
        coreStart = splitPieces[0]!.start;
        coreEnd = splitPieces[0]!.end;
      }
    }
  }

  let left: number;
  let clippedLeftBy: ScopeClipLeftReason;
  if (trigStart - radiusUs <= 0) {
    left = 0;
    clippedLeftBy = "song_start";
  } else {
    left = trigStart - radiusUs;
    clippedLeftBy = "radius";
  }

  let right: number;
  let clippedRightBy: ScopeClipRightReason;
  if (trigEnd + radiusUs >= dur) {
    right = dur;
    clippedRightBy = "song_end";
  } else {
    right = trigEnd + radiusUs;
    clippedRightBy = "radius";
  }

  if (clipToSegment) {
    let enclosing: Segment | undefined;
    if (coreStart === coreEnd) {
      const matching = state.segments.filter((g) => g.startUs <= coreStart && coreStart <= g.endUs);
      if (matching.length === 2) {
        const [leftSeg, rightSeg] = [matching[0]!, matching[1]!];
        const leftIsKept = keptRanges.some((k) => k.endUs === coreStart);
        const rightIsKept = keptRanges.some((k) => k.startUs === coreStart);
        enclosing = leftIsKept && !rightIsKept ? rightSeg : rightIsKept && !leftIsKept ? leftSeg : rightSeg;
      } else {
        enclosing = matching[0];
      }
    } else {
      enclosing = state.segments.find((g) => g.startUs <= coreStart && coreStart < g.endUs);
    }

    if (enclosing !== undefined) {
      if (enclosing.startUs > left || (enclosing.startUs === left && enclosing.startUs > 0 && clippedLeftBy === "radius")) {
        left = enclosing.startUs;
        clippedLeftBy = enclosing.startUs === 0 ? "song_start" : "segment";
      }
      if (enclosing.endUs < right || (enclosing.endUs === right && enclosing.endUs < dur && clippedRightBy === "radius")) {
        right = enclosing.endUs;
        clippedRightBy = enclosing.endUs === dur ? "song_end" : "segment";
      }
    }
  }

  if (clipToClampedBoundary && clampedBoundaryTimes.length > 0) {
    let maxLeftClamped = -1;
    let minRightClamped = Number.POSITIVE_INFINITY;
    for (const cb of clampedBoundaryTimes) {
      if (coreStart === coreEnd) {
        if (cb < coreStart && cb > maxLeftClamped) maxLeftClamped = cb;
        if (cb > coreEnd && cb < minRightClamped) minRightClamped = cb;
      } else {
        if (cb <= coreStart && cb > maxLeftClamped) maxLeftClamped = cb;
        if (cb >= coreEnd && cb < minRightClamped) minRightClamped = cb;
      }
    }
    if (maxLeftClamped > 0 && (maxLeftClamped > left || (maxLeftClamped === left && clippedLeftBy === "radius"))) {
      left = maxLeftClamped;
      clippedLeftBy = "clamped_boundary";
    }
    if (minRightClamped < dur && (minRightClamped < right || (minRightClamped === right && clippedRightBy === "radius"))) {
      right = minRightClamped;
      clippedRightBy = "clamped_boundary";
    }
  }

  let maxLeftKeepEnd = -1;
  let minRightKeepStart = Number.POSITIVE_INFINITY;
  for (const k of keptRanges) {
    if (k.endUs <= coreStart && k.endUs > maxLeftKeepEnd) maxLeftKeepEnd = k.endUs;
    if (k.startUs >= coreEnd && k.startUs < minRightKeepStart) minRightKeepStart = k.startUs;
  }

  if (maxLeftKeepEnd >= left && maxLeftKeepEnd > 0) {
    left = maxLeftKeepEnd;
    clippedLeftBy = "keep";
  }
  if (minRightKeepStart <= right && minRightKeepStart < dur) {
    right = minRightKeepStart;
    clippedRightBy = "keep";
  }

  if (left >= right) return null;

  let leftPinBeat: Beat | undefined;
  let rightPinBeat: Beat | undefined;
  for (const b of state.beats.values()) {
    if (b.atUs <= left) {
      if (leftPinBeat === undefined || b.atUs > leftPinBeat.atUs || (b.atUs === leftPinBeat.atUs && b.id < leftPinBeat.id)) {
        leftPinBeat = b;
      }
    }
    if (b.atUs >= right) {
      if (rightPinBeat === undefined || b.atUs < rightPinBeat.atUs || (b.atUs === rightPinBeat.atUs && b.id < rightPinBeat.id)) {
        rightPinBeat = b;
      }
    }
  }

  return {
    scope: rangeUs(left, right),
    clippedLeftBy,
    clippedRightBy,
    ...(leftPinBeat !== undefined ? { leftPinBeat } : {}),
    ...(rightPinBeat !== undefined ? { rightPinBeat } : {}),
  };
}

export function isBindingStale(beat: Beat, getSound: (id: SoundId) => Sound | undefined): boolean {
  if (beat.boundTo === undefined) return false;
  const snd = getSound(beat.boundTo.soundId);
  if (snd === undefined) return true;
  const anchorAt = snd.anchors.find((a) => a.role === beat.boundTo?.anchorRole)?.atUs ?? snd.startUs;
  return anchorAt !== beat.boundTo.anchorAtUs || beat.atUs !== anchorAt;
}

export function collectKeptRegions(reader: TrackedReader, state?: KernelState): readonly KeptRegion[] {
  const fullRange: RangeUs = { startUs: us(0), endUs: reader.audio().durationUs };
  const segments = state !== undefined
    ? state.segments.filter((g) => g.approval !== undefined).map((g) => reader.segment(g.id) ?? g)
    : reader.segmentsInRange(fullRange);
  const spans = state !== undefined
    ? Array.from(state.spans.values()).filter((p) => p.policy === "keep" && p.approval !== undefined).map((p) => reader.span(p.id) ?? p)
    : reader.spansInRange(fullRange);
  const out: KeptRegion[] = [];
  for (const seg of segments) {
    if (seg.approval === undefined) continue;
    const range: RangeUs = { startUs: seg.startUs, endUs: seg.endUs };
    out.push({
      sourceKind: "segment",
      sourceId: seg.id,
      range,
      regime: seg.regime,
      kinematics: seg.kinematics,
      beats: reader.beatsInRange(range),
      unbeats: reader.unbeatsInRange(range),
      sounds: reader.soundsInRange(range),
      boundaries: reader.boundariesInRange(range),
    });
  }
  for (const sp of spans) {
    if (sp.policy !== "keep" || sp.approval === undefined) continue;
    const range: RangeUs = { startUs: sp.startUs, endUs: sp.endUs };
    out.push({
      sourceKind: "span",
      sourceId: sp.id,
      range,
      beats: reader.beatsInRange(range),
      unbeats: reader.unbeatsInRange(range),
      sounds: reader.soundsInRange(range),
      boundaries: reader.boundariesInRange(range),
    });
  }
  return out;
}

function appendSegmentationConstraints(ir: ConstraintIR[], segments: readonly Segment[], spans: readonly Span[], boundaries: readonly Boundary[]): void {
  for (const seg of segments) {
    const range = { startUs: seg.startUs, endUs: seg.endUs };
    if (seg.regime === "break") ir.push({ form: "forbid", variable: "pulse_exists", target: "beat", range, sourceId: seg.id });
    else if (seg.regime === "free") ir.push({ form: "observe", variable: "period", value: "free", range, sourceId: seg.id });
    if (seg.approval !== undefined) ir.push({ form: "freeze", range, reason: "segment_keep", sourceId: seg.id });
  }
  for (const sp of spans) {
    const range = { startUs: sp.startUs, endUs: sp.endUs };
    if (sp.policy === "keep" && sp.approval !== undefined) ir.push({ form: "freeze", range, reason: "span_keep", sourceId: sp.id });
    else if (sp.policy === "free") ir.push({ form: "observe", variable: "period", value: "free", range, sourceId: sp.id });
  }
  for (const bnd of boundaries) {
    if (bnd.intent !== undefined) ir.push({ form: bnd.intent, variable: "boundaries", value: bnd.atUs, range: { startUs: bnd.atUs, endUs: bnd.atUs }, sourceId: bnd.id });
  }
}

/**
 * Parked (`d-poc-before-kernel-trim-20261207`): projects `Sound` facet intents into raw
 * `ConstraintIR`. Retained untouched pending beat/rhythm POC validation.
 */
function appendSoundConstraints(ir: ConstraintIR[], sounds: Iterable<Sound>): void {
  for (const s of sounds) {
    if (s.intents === undefined) continue;
    for (const f of ["occurrence", "anchor", "voice", "span"] as readonly SoundFacet[]) {
      const intent = s.intents[f];
      if (intent === undefined) continue;
      if (f === "occurrence" || f === "anchor") ir.push({ form: intent, variable: "offset", value: s.anchors[0]?.atUs ?? s.startUs, range: { startUs: s.startUs, endUs: s.startUs }, sourceId: s.id });
      else if (f === "span") ir.push({ form: intent, variable: "period", value: s.endUs - s.startUs, range: { startUs: s.startUs, endUs: s.endUs }, sourceId: s.id });
      else ir.push({ form: intent, variable: "level", value: s.voiceGroupId ?? "voice", range: { startUs: s.startUs, endUs: s.endUs }, sourceId: s.id });
    }
  }
}

/**
 * Raw entity-level pulse `ConstraintIR` projection only — NOT the Human Intent Interpretation Layer.
 *
 * Emits pointwise `observe`/`clamp` (`variable: "offset"`) records for beats and `forbid` records
 * for unbeats. Downstream grammar-space solvers must lift raw edits + `recentEdits` +
 * `observe`/`clamp` marks into typed soft constraints over rhythm-grammar subspaces (topology,
 * unfolded warp/gauge, microstructure/swing/groupings) rather than consuming `variable: "offset"`
 * as literal 1D beat-curve wells.
 */
function appendPulseConstraints(ir: ConstraintIR[], beats: readonly Beat[], unbeats: readonly Unbeat[], getSound: (id: SoundId) => Sound | undefined): void {
  for (const b of beats) {
    if (b.intent === undefined && b.boundTo === undefined) continue;
    const stale = isBindingStale(b, getSound);
    const pt = { startUs: b.atUs, endUs: b.atUs };
    if (b.intent !== undefined) ir.push({ form: b.intent, variable: "offset", value: b.atUs, range: pt, sourceId: b.id, ...(stale ? { staleBinding: true } : {}) });
    if (b.boundTo !== undefined) ir.push({ form: b.intent ?? "observe", variable: "sound_binding", value: `${b.boundTo.soundId}:${b.boundTo.anchorRole}`, range: pt, sourceId: b.id, ...(stale ? { staleBinding: true } : {}) });
  }
  for (const u of unbeats) ir.push({ form: "forbid", variable: "pulse_exists", target: "beat", range: { startUs: u.atUs, endUs: u.atUs }, sourceId: u.id });
}

/**
 * Raw entity-level `ConstraintIR` projection over `scope` — NOT the Human Intent Interpretation
 * Layer.
 *
 * Projects low-level kernel protection marks (`observe`, `clamp`, `forbid`, `freeze`) from flat
 * entities in range. Grammar-space solvers should pair this with `recentEdits` and run an explicit
 * Intent Interpretation pass to produce typed soft constraints over rhythm-grammar subspaces rather
 * than feeding pointwise `variable: "offset"` records directly into a 1D activation curve.
 */
export function compileConstraintsInRange(reader: TrackedReader, scope: RangeUs): readonly ConstraintIR[] {
  const ir: ConstraintIR[] = [];
  const [segments, spans, boundaries, sounds] = [reader.segmentsInRange(scope), reader.spansInRange(scope), reader.boundariesInRange(scope), reader.soundsInRange(scope)];
  const soundMap = new Map<SoundId, Sound>();
  for (const s of sounds) soundMap.set(s.id, s);
  const [beats, unbeats] = [reader.beatsInRange(scope), reader.unbeatsInRange(scope)];
  appendSegmentationConstraints(ir, segments, spans, boundaries);
  appendSoundConstraints(ir, sounds);
  appendPulseConstraints(ir, beats, unbeats, (id) => soundMap.get(id) ?? reader.sound(id));
  return ir;
}

export function createConstraintsSignal(store: ReactiveKernelStore, onCompute?: () => void): () => readonly ConstraintIR[] {
  const segPart = computed<readonly ConstraintIR[]>(() => {
    const ir: ConstraintIR[] = [];
    appendSegmentationConstraints(
      ir,
      store.segmentsSig(),
      Array.from(store.spansSig().values()).sort((a, b) => a.startUs - b.startUs),
      Array.from(store.boundariesSig().values()).sort((a, b) => a.atUs - b.atUs),
    );
    return ir;
  });
  const soundPart = computed<readonly ConstraintIR[]>(() => {
    const ir: ConstraintIR[] = [];
    appendSoundConstraints(ir, store.soundsSig().values());
    return ir;
  });
  const pulsePart = computed<readonly ConstraintIR[]>(() => {
    const ir: ConstraintIR[] = [];
    const sounds = store.soundsSig();
    appendPulseConstraints(
      ir,
      Array.from(store.beatsSig().values()).sort((a, b) => a.atUs - b.atUs),
      Array.from(store.unbeatsSig().values()).sort((a, b) => a.atUs - b.atUs),
      (id) => sounds.get(id),
    );
    return ir;
  });
  return computed<readonly ConstraintIR[]>(() => {
    onCompute?.();
    return [...segPart(), ...soundPart(), ...pulsePart()];
  });
}
