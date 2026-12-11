// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

import { computeCompletionStatus } from "../signals/constraints.ts";
import {
  type Beat,
  type BeatFlags,
  type BeatId,
  type BoundaryId,
  type DeltaOp,
  type EntityId,
  type EntityKind,
  type KernelState,
  type OfferGroup,
  type RangeUs,
  type SegmentId,
  type SegmentRegime,
  type StateDelta,
  type Us,
  entityId,
  us,
} from "../types/index.ts";
import type { RenderedBeat, RenderedGrammar, RhythmGrammarDocument } from "./types.ts";

export interface RenderGrammarToKernelDeltaOptions {
  /** Sync un-kept `L1BreakSpan` regime/boundaries safely inside `scope`. Default: `true`. */
  readonly syncBreakSegments?: boolean;
  /** Optional starting entity counter for deterministic ID allocation. */
  readonly nextEntityCounter?: number;
}

export interface RenderGrammarDeltaResult {
  readonly delta: StateDelta;
  readonly matchedObserveIds: readonly BeatId[];
  readonly removedObserveIds: readonly BeatId[];
  readonly preservedClampIds: readonly BeatId[];
  readonly reusedOfferBeatIds: readonly BeatId[];
  readonly removedOfferBeatIds: readonly BeatId[];
  readonly addedBeatIds: readonly BeatId[];
  readonly nextEntityCounter: number;
}

const DEFAULT_FALLBACK_PERIOD_US = 500_000;
const MIN_CAPTURE_RADIUS_US = 60_000;
const MAX_CAPTURE_RADIUS_US = 500_000;

function collectGroupIds(groups: readonly OfferGroup[], into: Set<string>): void {
  for (const g of groups) {
    into.add(g.id);
    if (g.groups !== undefined) collectGroupIds(g.groups, into);
  }
}

function collectAllUsedIds(state: KernelState): Set<string> {
  const used = new Set<string>([
    ...state.beats.keys(),
    ...state.unbeats.keys(),
    ...state.sounds.keys(),
    ...state.boundaries.keys(),
    ...state.segments.map((g) => g.id),
    ...state.spans.keys(),
    ...state.offers.keys(),
    ...state.offerProposals.keys(),
    ...state.retiredIds,
  ]);
  for (const prop of state.offerProposals.values()) collectGroupIds(prop.groups, used);
  return used;
}

function computeMedianRenderedPeriodUs(beats: readonly RenderedBeat[]): number {
  if (beats.length < 2) return DEFAULT_FALLBACK_PERIOD_US;
  const ibis: number[] = [];
  for (let i = 0; i < beats.length - 1; i++) {
    const a = beats[i]!;
    const b = beats[i + 1]!;
    const dt = b.atUs - a.atUs - a.holdUs;
    if (dt > 0) ibis.push(dt);
  }
  if (ibis.length === 0) return DEFAULT_FALLBACK_PERIOD_US;
  ibis.sort((x, y) => x - y);
  const mid = Math.floor(ibis.length / 2);
  return ibis.length % 2 === 1 ? ibis[mid]! : 0.5 * (ibis[mid - 1]! + ibis[mid]!);
}

function computeLocalPeriodUs(beats: readonly RenderedBeat[], idx: number, fallbackPeriodUs: number): number {
  const cur = beats[idx]!;
  let leftDt: number | undefined;
  let rightDt: number | undefined;
  if (idx > 0) {
    const prev = beats[idx - 1]!;
    if (!cur.isStandalone && !prev.isStandalone && prev.epochId === cur.epochId) {
      const dt = cur.atUs - prev.atUs - prev.holdUs;
      if (dt > 0) leftDt = dt;
    }
  }
  if (idx + 1 < beats.length) {
    const next = beats[idx + 1]!;
    if (!cur.isStandalone && !next.isStandalone && next.epochId === cur.epochId) {
      const dt = next.atUs - cur.atUs - cur.holdUs;
      if (dt > 0) rightDt = dt;
    }
  }
  if (leftDt !== undefined && rightDt !== undefined) return Math.min(leftDt, rightDt);
  if (leftDt !== undefined) return leftDt;
  if (rightDt !== undefined) return rightDt;
  return fallbackPeriodUs;
}

function computeDesiredFlags(existing: BeatFlags | undefined, downbeat: boolean | null): BeatFlags | undefined {
  if (downbeat === null) return existing;
  return { ...(existing ?? {}), downbeat };
}

function sameBeatFlags(a: BeatFlags | undefined, b: BeatFlags | undefined): boolean {
  return (
    (a?.downbeat ?? undefined) === (b?.downbeat ?? undefined) &&
    (a?.phraseReset ?? undefined) === (b?.phraseReset ?? undefined) &&
    (a?.fermata ?? undefined) === (b?.fermata ?? undefined)
  );
}

function subtractRanges(
  baseLo: number,
  baseHi: number,
  subtract: readonly RangeUs[],
): Array<{ readonly startUs: Us; readonly endUs: Us }> {
  if (baseHi <= baseLo) return [];
  const out: Array<{ readonly startUs: Us; readonly endUs: Us }> = [];
  let cursor = baseLo;
  for (const r of subtract) {
    if (r.endUs <= cursor) continue;
    if (r.startUs >= baseHi) break;
    if (r.startUs > cursor) out.push({ startUs: us(cursor), endUs: us(Math.min(baseHi, r.startUs)) });
    cursor = Math.max(cursor, r.endUs);
    if (cursor >= baseHi) break;
  }
  if (cursor < baseHi) out.push({ startUs: us(cursor), endUs: us(baseHi) });
  return out;
}

/**
 * Seam-2 Fix: Deterministic ID-preserving compiler from a candidate `RhythmGrammarDocument` +
 * `RenderedGrammar` over `scope` into a `KernelState` `StateDelta` that satisfies
 * `verifyTransitionLaws` with zero `PROTECTED_CLAMP` and zero `PROTECTED_KEEP` errors:
 *
 * - Rule D1 (`Keep` Zero-Op): emits zero `DeltaOp`s for any entity touching any approved `Keep`
 *   closed interval `[lo, hi]`.
 * - Rule D2 (`Clamp` Identity Preservation): every `Beat` with `intent === "clamp"` maps 1-to-1
 *   to its exact `atUs` with zero `DeltaOp`s (never delete+reinsert).
 * - Rule D3 (`Observe` Correspondence): un-clamped `observe` beats within `<= 0.45 * localPeriodUs`
 *   reuse their existing `BeatId` via `upsert_beat` so `previewOffersInState` accurately populates
 *   `touchedObserveIds`. Unmatched prior un-clamped beats inside `scope` outside `Keep` are removed
 *   via `remove_beat`, and fresh beats allocate deterministic unused IDs.
 */
export function renderGrammarToKernelDelta(
  currentState: KernelState,
  candidateDoc: RhythmGrammarDocument,
  rendered: RenderedGrammar,
  scope: RangeUs,
  options?: RenderGrammarToKernelDeltaOptions,
): RenderGrammarDeltaResult {
  const usedIds = collectAllUsedIds(currentState);
  let counter = Math.max(currentState.nextEntityCounter, options?.nextEntityCounter ?? currentState.nextEntityCounter);
  const allocId = <K extends EntityKind>(kind: K): EntityId<K> => {
    while (usedIds.has(`e${counter}`)) counter += 1;
    const raw = `e${counter++}`;
    usedIds.add(raw);
    return entityId(kind, raw);
  };

  const { keptRanges } = computeCompletionStatus(currentState);
  const inClosedKeep = (t: number): boolean => keptRanges.some((k) => t >= k.startUs && t <= k.endUs);
  const overlapsKeep = (lo: number, hi: number): boolean => keptRanges.some((k) => lo < k.endUs && hi > k.startUs);

  const ops: DeltaOp[] = [];
  const matchedObserveIds: BeatId[] = [];
  const removedObserveIds: BeatId[] = [];
  const preservedClampIds: BeatId[] = [];
  const reusedOfferBeatIds: BeatId[] = [];
  const removedOfferBeatIds: BeatId[] = [];
  const addedBeatIds: BeatId[] = [];

  const sortedRenderedBeats = [...rendered.beats].sort((a, b) => a.atUs - b.atUs);
  const fallbackPeriodUs = computeMedianRenderedPeriodUs(sortedRenderedBeats);

  const renderedInScopeIndices: number[] = [];
  for (let i = 0; i < sortedRenderedBeats.length; i++) {
    const rb = sortedRenderedBeats[i]!;
    if (rb.atUs < scope.startUs || rb.atUs > scope.endUs) continue;
    if (inClosedKeep(rb.atUs)) continue; // Rule D1: never emit beats inside closed Keep
    renderedInScopeIndices.push(i);
  }

  const consumedRendered = new Set<number>();
  const handledExisting = new Set<BeatId>();

  // Phase 1: Rule D1 (Keep Zero-Op) & Rule D2 (Clamp Identity Preservation)
  const existingBeatsSorted = Array.from(currentState.beats.values()).sort(
    (a, b) => a.atUs - b.atUs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  for (const b of existingBeatsSorted) {
    if (inClosedKeep(b.atUs)) {
      handledExisting.add(b.id);
      continue;
    }
    if (b.intent === "clamp") {
      handledExisting.add(b.id);
      preservedClampIds.push(b.id);
      // Consume matching rendered beat at exact b.atUs (prefer pinnedBeatId match)
      let matchIdx: number | undefined;
      for (const rIdx of renderedInScopeIndices) {
        if (consumedRendered.has(rIdx)) continue;
        const rb = sortedRenderedBeats[rIdx]!;
        if (rb.atUs === b.atUs) {
          matchIdx = rIdx;
          if (rb.pinnedBeatId === b.id) break;
        }
      }
      if (matchIdx !== undefined) consumedRendered.add(matchIdx);
    }
  }

  const captureRadiusFor = (rIdx: number): number => {
    const localPeriod = computeLocalPeriodUs(sortedRenderedBeats, rIdx, fallbackPeriodUs);
    return Math.max(MIN_CAPTURE_RADIUS_US, Math.min(MAX_CAPTURE_RADIUS_US, Math.round(0.45 * localPeriod)));
  };

  // Phase 2: Rule D3a (1-to-1 Observe Beat Correspondence)
  const observeBeats = existingBeatsSorted.filter(
    (b) => !handledExisting.has(b.id) && b.intent === "observe" && b.atUs >= scope.startUs && b.atUs <= scope.endUs,
  );
  if (observeBeats.length > 0) {
    interface Pair {
      readonly rIdx: number;
      readonly beat: Beat;
      readonly dist: number;
    }
    const pairs: Pair[] = [];
    for (const rIdx of renderedInScopeIndices) {
      if (consumedRendered.has(rIdx)) continue;
      const rb = sortedRenderedBeats[rIdx]!;
      const rad = captureRadiusFor(rIdx);
      for (const b of observeBeats) {
        const dist = Math.abs(rb.atUs - b.atUs);
        if (dist <= rad) pairs.push({ rIdx, beat: b, dist });
      }
    }
    pairs.sort(
      (x, y) =>
        x.dist - y.dist ||
        sortedRenderedBeats[x.rIdx]!.atUs - sortedRenderedBeats[y.rIdx]!.atUs ||
        x.beat.atUs - y.beat.atUs ||
        (x.beat.id < y.beat.id ? -1 : x.beat.id > y.beat.id ? 1 : 0),
    );
    for (const p of pairs) {
      if (consumedRendered.has(p.rIdx) || handledExisting.has(p.beat.id)) continue;
      consumedRendered.add(p.rIdx);
      handledExisting.add(p.beat.id);
      matchedObserveIds.push(p.beat.id);
      const rb = sortedRenderedBeats[p.rIdx]!;
      const desiredFlags = computeDesiredFlags(p.beat.flags, rb.downbeat);
      // Clear intent: null so accepting an offer materializes the matched observe beat into a
      // regular offer beat (preventing solver-moved coordinates from re-entering activeDoors.coarseBeats),
      // while previewOffersInState still reports touchedObserveIds and undo/retract restores intent: "observe".
      ops.push({
        kind: "upsert_beat",
        id: p.beat.id,
        atUs: rb.atUs,
        intent: null,
        ...(desiredFlags !== undefined ? { flags: desiredFlags } : {}),
      });
    }
    for (const obs of observeBeats) {
      if (handledExisting.has(obs.id)) continue;
      handledExisting.add(obs.id);
      removedObserveIds.push(obs.id);
      ops.push({ kind: "remove_beat", id: obs.id });
    }
  }

  // Phase 3: Rule D3b (Un-clamped prior beats + fresh beat allocation)
  const unclampedExisting = existingBeatsSorted.filter(
    (b) => !handledExisting.has(b.id) && b.intent === undefined && b.atUs >= scope.startUs && b.atUs <= scope.endUs,
  );

  // 3.1: Exact-timestamp matches emit zero ops (preserves pure-deletion div2 & zero-op L2 offers)
  const exactPoolByAtUs = new Map<number, Beat[]>();
  for (const b of unclampedExisting) {
    const arr = exactPoolByAtUs.get(b.atUs);
    if (arr !== undefined) arr.push(b);
    else exactPoolByAtUs.set(b.atUs, [b]);
  }
  for (const rIdx of renderedInScopeIndices) {
    if (consumedRendered.has(rIdx)) continue;
    const rb = sortedRenderedBeats[rIdx]!;
    const pool = exactPoolByAtUs.get(rb.atUs);
    if (pool === undefined || pool.length === 0) continue;
    const matched = pool.shift()!;
    consumedRendered.add(rIdx);
    handledExisting.add(matched.id);
    reusedOfferBeatIds.push(matched.id);
    const desiredFlags = computeDesiredFlags(matched.flags, rb.downbeat);
    if (!sameBeatFlags(matched.flags, desiredFlags)) {
      ops.push({
        kind: "upsert_beat",
        id: matched.id,
        atUs: rb.atUs,
        ...(desiredFlags !== undefined ? { flags: desiredFlags } : {}),
      });
    }
  }

  // 3.2: Closest-pair reuse for remaining un-clamped beats within capture radius
  const remainingUnclamped = unclampedExisting.filter((b) => !handledExisting.has(b.id));
  if (remainingUnclamped.length > 0) {
    interface UnclampedPair {
      readonly rIdx: number;
      readonly beat: Beat;
      readonly dist: number;
    }
    const pairs: UnclampedPair[] = [];
    for (const rIdx of renderedInScopeIndices) {
      if (consumedRendered.has(rIdx)) continue;
      const rb = sortedRenderedBeats[rIdx]!;
      const rad = captureRadiusFor(rIdx);
      for (const b of remainingUnclamped) {
        const dist = Math.abs(rb.atUs - b.atUs);
        if (dist <= rad) pairs.push({ rIdx, beat: b, dist });
      }
    }
    pairs.sort(
      (x, y) =>
        x.dist - y.dist ||
        sortedRenderedBeats[x.rIdx]!.atUs - sortedRenderedBeats[y.rIdx]!.atUs ||
        x.beat.atUs - y.beat.atUs ||
        (x.beat.id < y.beat.id ? -1 : x.beat.id > y.beat.id ? 1 : 0),
    );
    for (const p of pairs) {
      if (consumedRendered.has(p.rIdx) || handledExisting.has(p.beat.id)) continue;
      consumedRendered.add(p.rIdx);
      handledExisting.add(p.beat.id);
      reusedOfferBeatIds.push(p.beat.id);
      const rb = sortedRenderedBeats[p.rIdx]!;
      const desiredFlags = computeDesiredFlags(p.beat.flags, rb.downbeat);
      ops.push({
        kind: "upsert_beat",
        id: p.beat.id,
        atUs: rb.atUs,
        ...(desiredFlags !== undefined ? { flags: desiredFlags } : {}),
      });
    }
  }

  // 3.3: Remove unmatched prior un-clamped beats inside scope outside Keep
  for (const b of unclampedExisting) {
    if (handledExisting.has(b.id)) continue;
    handledExisting.add(b.id);
    removedOfferBeatIds.push(b.id);
    ops.push({ kind: "remove_beat", id: b.id });
  }

  // 3.4: Allocate fresh deterministic BeatIds for remaining rendered beats
  for (const rIdx of renderedInScopeIndices) {
    if (consumedRendered.has(rIdx)) continue;
    consumedRendered.add(rIdx);
    const rb = sortedRenderedBeats[rIdx]!;
    const id = allocId("beat");
    addedBeatIds.push(id);
    const desiredFlags = rb.downbeat !== null ? { downbeat: rb.downbeat } : undefined;
    ops.push({
      kind: "upsert_beat",
      id,
      atUs: rb.atUs,
      ...(desiredFlags !== undefined ? { flags: desiredFlags } : {}),
    });
  }

  // Phase 4: Optional safe BreakSpan <-> Segment topology sync (never violating Keep or clamped Boundary)
  if (options?.syncBreakSegments !== false) {
    const dur = currentState.audio.durationUs;
    const rawBreaks: Array<{ readonly startUs: Us; readonly endUs: Us }> = [];
    for (const el of candidateDoc.l1Timeline) {
      if (el.kind !== "break_span") continue;
      const ovLo = Math.max(scope.startUs, el.rangeUs[0]);
      const ovHi = Math.min(scope.endUs, el.rangeUs[1]);
      if (ovHi <= ovLo) continue;
      for (const piece of subtractRanges(ovLo, ovHi, keptRanges)) {
        if (piece.endUs > piece.startUs) rawBreaks.push(piece);
      }
    }
    rawBreaks.sort((a, b) => a.startUs - b.startUs || a.endUs - b.endUs);

    const clampedBoundaryPts = Array.from(currentState.boundaries.values())
      .filter((b) => b.intent === "clamp")
      .map((b) => b.atUs as number);

    // Coalesce touching or <= 2 us / sub-ms standalone-beat-separated L1BreakSpans so
    // KernelState.segments never accumulates 0.000 s / 1-2 us auto sliver segments (#4).
    const coalescedBreaks: Array<{ startUs: Us; endUs: Us }> = [];
    for (const piece of rawBreaks) {
      const prev = coalescedBreaks[coalescedBreaks.length - 1];
      if (prev !== undefined) {
        const gap = piece.startUs - prev.endUs;
        const hasKeepBetween = keptRanges.some((k) => k.startUs < piece.startUs && k.endUs > prev.endUs);
        const hasClampedBetween = clampedBoundaryPts.some((cb) => cb > prev.endUs && cb < piece.startUs);
        const hasPulseBetween = candidateDoc.l1Timeline.some(
          (el) => el.kind === "pulse_epoch" && el.rangeUs[1] > prev.endUs && el.rangeUs[0] < piece.startUs,
        );
        if (!hasKeepBetween && !hasClampedBetween && (gap <= 2 || (!hasPulseBetween && gap <= 1_000))) {
          prev.endUs = us(Math.max(prev.endUs, piece.endUs));
          continue;
        }
      }
      coalescedBreaks.push({ startUs: piece.startUs, endUs: piece.endUs });
    }

    // Snap endpoints only to actual existing segment boundaries (0, dur, state.boundaries) so
    // a Keep-adjacent break starting at keep_hi + 1 never creates a 1 us sliver when a boundary
    // already sits at keep_hi, while never snapping onto an un-materialized Keep span endpoint.
    const existingBoundaryPts = Array.from(
      new Set<number>([
        0,
        dur as number,
        ...Array.from(currentState.boundaries.values(), (b) => b.atUs as number),
      ]),
    );
    const snapEndpointNearBoundary = (pt: Us, dir: "start" | "end"): Us => {
      for (const bp of existingBoundaryPts) {
        if (Math.abs(bp - pt) <= 2 && bp >= scope.startUs && bp <= scope.endUs) {
          if (dir === "start" && keptRanges.some((k) => bp >= k.startUs && bp < k.endUs)) continue;
          if (dir === "end" && keptRanges.some((k) => bp > k.startUs && bp <= k.endUs)) continue;
          return us(bp);
        }
      }
      return pt;
    };

    const targetBreaks: Array<{ readonly startUs: Us; readonly endUs: Us }> = [];
    for (const brk of coalescedBreaks) {
      const s = snapEndpointNearBoundary(brk.startUs, "start");
      const e = snapEndpointNearBoundary(brk.endUs, "end");
      if (e - s > 2) targetBreaks.push({ startUs: s, endUs: e });
    }

    const hasExistingBreakInScope = currentState.segments.some(
      (g) =>
        g.regime === "break" &&
        g.approval === undefined &&
        g.startUs < scope.endUs &&
        g.endUs > scope.startUs &&
        !overlapsKeep(g.startUs, g.endUs),
    );

    if (targetBreaks.length > 0 || hasExistingBreakInScope) {
      interface SimSeg {
        id: SegmentId;
        startUs: Us;
        endUs: Us;
        regime: SegmentRegime;
        approved: boolean;
      }
      const simSegs: SimSeg[] = currentState.segments.map((g) => ({
        id: g.id,
        startUs: g.startUs,
        endUs: g.endUs,
        regime: g.regime,
        approved: g.approval !== undefined,
      }));
      const simBoundaryPoints = new Set<number>(Array.from(currentState.boundaries.values(), (b) => b.atUs as number));

      const ensureSplitAt = (at: Us): void => {
        if (at <= 0 || at >= dur) return;
        if (simBoundaryPoints.has(at)) return;
        if (inClosedKeep(at)) return; // Rule D1: never place boundary on closed Keep endpoint/interior
        const idx = simSegs.findIndex((g) => g.startUs < at && at < g.endUs);
        if (idx < 0) return;
        const host = simSegs[idx]!;
        if (host.approved) return; // Never split an approved Keep segment
        if (at - host.startUs <= 2 || host.endUs - at <= 2) return; // Never create <= 2 us sliver segments
        const bndId: BoundaryId = allocId("boundary");
        const leftId: SegmentId = allocId("segment");
        const rightId: SegmentId = allocId("segment");
        ops.push({ kind: "place_boundary", id: bndId, atUs: at, leftSegmentId: leftId, rightSegmentId: rightId });
        simBoundaryPoints.add(at);
        simSegs.splice(
          idx,
          1,
          { id: leftId, startUs: host.startUs, endUs: at, regime: host.regime, approved: false },
          { id: rightId, startUs: at, endUs: host.endUs, regime: host.regime, approved: false },
        );
      };

      for (const brk of targetBreaks) {
        ensureSplitAt(brk.startUs);
        ensureSplitAt(brk.endUs);
      }

      for (const seg of simSegs) {
        if (seg.approved || overlapsKeep(seg.startUs, seg.endUs)) continue;
        if (seg.endUs <= scope.startUs || seg.startUs >= scope.endUs) continue;
        const coveredByBreak = targetBreaks.some((b) => b.startUs <= seg.startUs + 2 && seg.endUs <= b.endUs + 2 && b.startUs < seg.endUs && b.endUs > seg.startUs);
        if (coveredByBreak && seg.regime !== "break") {
          seg.regime = "break";
          ops.push({ kind: "update_segment", id: seg.id, regime: "break" });
        } else if (!coveredByBreak && seg.regime === "break") {
          seg.regime = "auto";
          ops.push({ kind: "update_segment", id: seg.id, regime: "auto" });
        }
      }
    }
  }

  return {
    delta: { ops },
    matchedObserveIds,
    removedObserveIds,
    preservedClampIds,
    reusedOfferBeatIds,
    removedOfferBeatIds,
    addedBeatIds,
    nextEntityCounter: counter,
  };
}
