// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

import { computed, effect, effectScope, endBatch, signal, startBatch } from "alien-signals";
import {
  type AudioBinding, type Beat, type BeatId, type Boundary, type BoundaryId, type DeltaOp,
  type KernelState, type LayerName, type LayerRevisions, type Offer, type OfferId,
  type OfferProposal, type OfferProposalId, type RangeReadEntry, type RangeReadKind, type RangeUs,
  type ReadStamp, type RejectedSuppression, type Revision, type Segment, type SegmentId, type Sound,
  type SoundId, type Span, type SpanId, type TraceTransaction, type TxId, type Unbeat, type UnbeatId, revision,
} from "../types/index.ts";

const ALL_LAYERS: readonly LayerName[] = ["sounds", "segmentation", "pulse", "offers"];

export function advanceLayerRevisions(current: LayerRevisions, dirty: Iterable<LayerName>): LayerRevisions {
  const s = dirty instanceof Set ? dirty : new Set(dirty);
  if (s.size === 0) return current;
  return {
    sounds: s.has("sounds") ? revision(current.sounds + 1) : current.sounds,
    segmentation: s.has("segmentation") ? revision(current.segmentation + 1) : current.segmentation,
    pulse: s.has("pulse") ? revision(current.pulse + 1) : current.pulse,
    offers: s.has("offers") ? revision(current.offers + 1) : current.offers,
  };
}

export const findSegment = (state: KernelState, id: SegmentId): Segment | undefined => state.segments.find((g) => g.id === id);

export const getEntityRevision = (state: KernelState, id: string): Revision =>
  state.beats.get(id as BeatId)?.revision ?? state.unbeats.get(id as UnbeatId)?.revision ??
  state.sounds.get(id as SoundId)?.revision ?? state.boundaries.get(id as BoundaryId)?.revision ??
  findSegment(state, id as SegmentId)?.revision ?? state.spans.get(id as SpanId)?.revision ?? revision(0);

const intervalHits = (startUs: number, endUs: number, r: RangeUs): boolean =>
  r.startUs === r.endUs ? startUs <= r.endUs && endUs >= r.startUs : startUs < r.endUs && endUs > r.startUs;

export function computeRangeSignature(state: KernelState, kind: RangeReadKind, r: RangeUs): string {
  if (kind === "beats") return Array.from(state.beats.values()).filter((b) => b.atUs >= r.startUs && b.atUs <= r.endUs).map((b) => `${b.id}:${b.revision}`).sort().join(",");
  if (kind === "unbeats") return Array.from(state.unbeats.values()).filter((u) => u.atUs >= r.startUs && u.atUs <= r.endUs).map((u) => `${u.id}:${u.revision}`).sort().join(",");
  if (kind === "sounds") return Array.from(state.sounds.values()).filter((s) => s.startUs <= r.endUs && s.endUs >= r.startUs).map((s) => `${s.id}:${s.revision}`).sort().join(",");
  if (kind === "boundaries") return Array.from(state.boundaries.values()).filter((b) => b.atUs >= r.startUs && b.atUs <= r.endUs).map((b) => `${b.id}:${b.revision}`).sort().join(",");
  if (kind === "segments") return state.segments.filter((g) => intervalHits(g.startUs, g.endUs, r)).map((g) => `${g.id}:${g.revision}`).join(",");
  return Array.from(state.spans.values()).filter((p) => intervalHits(p.startUs, p.endUs, r)).map((p) => `${p.id}:${p.revision}`).sort().join(",");
}

export function buildRangeReadStamp(
  state: KernelState,
  range: RangeUs,
  kinds: readonly RangeReadKind[],
  entityIds?: readonly string[],
): ReadStamp {
  const entities: Record<string, Revision> = {};
  for (const id of entityIds ?? []) entities[id] = getEntityRevision(state, id);
  const seenKinds = new Set<RangeReadKind>();
  const ranges: RangeReadEntry[] = [];
  for (const kind of kinds) {
    if (seenKinds.has(kind)) continue;
    seenKinds.add(kind);
    ranges.push({
      kind,
      range: { startUs: range.startUs, endUs: range.endUs },
      signature: computeRangeSignature(state, kind, range),
    });
  }
  return { layers: {}, entities, ...(ranges.length > 0 ? { ranges } : {}) };
}

export function isStampStale(stamp: ReadStamp, state: KernelState): boolean {
  for (const layer of ALL_LAYERS) if (stamp.layers[layer] !== undefined && state.layerRevisions[layer] !== stamp.layers[layer]) return true;
  for (const [id, expectedRev] of Object.entries(stamp.entities)) if (getEntityRevision(state, id) !== expectedRev) return true;
  for (const entry of stamp.ranges ?? []) if (computeRangeSignature(state, entry.kind, entry.range) !== entry.signature) return true;
  return false;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  const [ka, kb] = [Object.keys(a), Object.keys(b)];
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(Reflect.get(a, k), Reflect.get(b, k)));
}

export const sameDeltaOps = (a: readonly DeltaOp[], b: readonly DeltaOp[]): boolean => deepEqual(a, b);
export const isOfferSuppressed = (offerOps: readonly DeltaOp[], state: KernelState): boolean =>
  offerOps.length > 0 && state.suppressedRejections.some((r) => !isStampStale(r.readStamp, state) && sameDeltaOps(offerOps, r.ops));
export const isOfferStale = (offer: Offer, state: KernelState): boolean => isStampStale(offer.readStamp, state);

export interface TrackedReader {
  audio(): AudioBinding;
  layer(name: LayerName): Revision;
  beat(id: BeatId): Beat | undefined;
  unbeat(id: UnbeatId): Unbeat | undefined;
  sound(id: SoundId): Sound | undefined;
  boundary(id: BoundaryId): Boundary | undefined;
  segment(id: SegmentId): Segment | undefined;
  span(id: SpanId): Span | undefined;
  beatsInRange(range: RangeUs): readonly Beat[];
  unbeatsInRange(range: RangeUs): readonly Unbeat[];
  soundsInRange(range: RangeUs): readonly Sound[];
  boundariesInRange(range: RangeUs): readonly Boundary[];
  segmentsInRange(range: RangeUs): readonly Segment[];
  spansInRange(range: RangeUs): readonly Span[];
}

export class ReactiveKernelStore {
  private currentState: KernelState;
  readonly beatsSig; readonly unbeatsSig; readonly soundsSig;
  readonly boundariesSig; readonly segmentsSig; readonly spansSig; readonly offersSig;
  readonly proposalsSig; readonly rejectionsSig; readonly traceSig; readonly retractedSig; readonly orphanedSig;
  readonly undoStackSig; readonly redoStackSig; readonly soundsRevSig; readonly segmentationRevSig;
  readonly pulseRevSig; readonly offersRevSig;
  private readonly entityRevSigs = new Map<string, ReturnType<typeof signal<Revision>>>();

  constructor(initial: KernelState) {
    this.currentState = initial;
    this.beatsSig = signal<ReadonlyMap<BeatId, Beat>>(initial.beats);
    this.unbeatsSig = signal<ReadonlyMap<UnbeatId, Unbeat>>(initial.unbeats);
    this.soundsSig = signal<ReadonlyMap<SoundId, Sound>>(initial.sounds);
    this.boundariesSig = signal<ReadonlyMap<BoundaryId, Boundary>>(initial.boundaries);
    this.segmentsSig = signal<readonly Segment[]>(initial.segments);
    this.spansSig = signal<ReadonlyMap<SpanId, Span>>(initial.spans);
    this.offersSig = signal<ReadonlyMap<OfferId, Offer>>(initial.offers);
    this.proposalsSig = signal<ReadonlyMap<OfferProposalId, OfferProposal>>(initial.offerProposals);
    this.rejectionsSig = signal<readonly RejectedSuppression[]>(initial.suppressedRejections);
    this.traceSig = signal<readonly TraceTransaction[]>(initial.trace);
    this.retractedSig = signal<ReadonlySet<TxId>>(initial.retractedTxIds);
    this.orphanedSig = signal<ReadonlySet<TxId>>(initial.orphanedTxIds);
    this.undoStackSig = signal<readonly TxId[]>(initial.undoStack);
    this.redoStackSig = signal<readonly TxId[]>(initial.redoStack);
    this.soundsRevSig = signal<Revision>(initial.layerRevisions.sounds);
    this.segmentationRevSig = signal<Revision>(initial.layerRevisions.segmentation);
    this.pulseRevSig = signal<Revision>(initial.layerRevisions.pulse);
    this.offersRevSig = signal<Revision>(initial.layerRevisions.offers);
  }

  get state(): KernelState { return this.currentState; }

  entityRevisionSignal(id: string): ReturnType<typeof signal<Revision>> {
    let sig = this.entityRevSigs.get(id);
    if (sig === undefined) { sig = signal(getEntityRevision(this.currentState, id)); this.entityRevSigs.set(id, sig); }
    return sig;
  }

  commitState(next: KernelState): void {
    const prev = this.currentState;
    if (prev === next) return;
    this.currentState = next;
    startBatch();
    try {
      if (prev.beats !== next.beats) this.beatsSig(next.beats);
      if (prev.unbeats !== next.unbeats) this.unbeatsSig(next.unbeats);
      if (prev.sounds !== next.sounds) this.soundsSig(next.sounds);
      if (prev.boundaries !== next.boundaries) this.boundariesSig(next.boundaries);
      if (prev.segments !== next.segments) this.segmentsSig(next.segments);
      if (prev.spans !== next.spans) this.spansSig(next.spans);
      if (prev.offers !== next.offers) this.offersSig(next.offers);
      if (prev.offerProposals !== next.offerProposals) this.proposalsSig(next.offerProposals);
      if (prev.suppressedRejections !== next.suppressedRejections) this.rejectionsSig(next.suppressedRejections);
      if (prev.trace !== next.trace) this.traceSig(next.trace);
      if (prev.retractedTxIds !== next.retractedTxIds) this.retractedSig(next.retractedTxIds);
      if (prev.orphanedTxIds !== next.orphanedTxIds) this.orphanedSig(next.orphanedTxIds);
      if (prev.undoStack !== next.undoStack) this.undoStackSig(next.undoStack);
      if (prev.redoStack !== next.redoStack) this.redoStackSig(next.redoStack);
      if (prev.layerRevisions.sounds !== next.layerRevisions.sounds) this.soundsRevSig(next.layerRevisions.sounds);
      if (prev.layerRevisions.segmentation !== next.layerRevisions.segmentation) this.segmentationRevSig(next.layerRevisions.segmentation);
      if (prev.layerRevisions.pulse !== next.layerRevisions.pulse) this.pulseRevSig(next.layerRevisions.pulse);
      if (prev.layerRevisions.offers !== next.layerRevisions.offers) this.offersRevSig(next.layerRevisions.offers);
      for (const [id, sig] of this.entityRevSigs) {
        const nextRev = getEntityRevision(next, id);
        if (sig() !== nextRev) sig(nextRev);
      }
    } finally {
      endBatch();
    }
  }

  withReadTracking<T>(fn: (reader: TrackedReader) => T): { result: T; stamp: ReadStamp } {
    const [layers, entities, ranges] = [{} as Partial<Record<LayerName, Revision>>, {} as Record<string, Revision>, [] as RangeReadEntry[]];
    const snap = this.currentState;
    const stamp: { layers: Partial<Record<LayerName, Revision>>; entities: Record<string, Revision>; ranges?: readonly RangeReadEntry[] } = { layers, entities };
    const rec = (id: string): void => { entities[id] = this.currentState === snap ? this.entityRevisionSignal(id)() : getEntityRevision(snap, id); };
    const recRange = (kind: RangeReadKind, r: RangeUs): void => { ranges.push({ kind, range: { startUs: r.startUs, endUs: r.endUs }, signature: computeRangeSignature(snap, kind, r) }); stamp.ranges = ranges; };
    const reader: TrackedReader = {
      audio: () => snap.audio,
      layer: (name) => ((layers[name] = snap.layerRevisions[name]), snap.layerRevisions[name]),
      beat: (id) => (rec(id), snap.beats.get(id)),
      unbeat: (id) => (rec(id), snap.unbeats.get(id)),
      sound: (id) => (rec(id), snap.sounds.get(id)),
      boundary: (id) => (rec(id), snap.boundaries.get(id)),
      segment: (id) => (rec(id), findSegment(snap, id)),
      span: (id) => (rec(id), snap.spans.get(id)),
      beatsInRange: (r) => (recRange("beats", r), Array.from(snap.beats.values()).filter((b) => b.atUs >= r.startUs && b.atUs <= r.endUs).map((b) => (rec(b.id), b)).sort((a, b) => a.atUs - b.atUs)),
      unbeatsInRange: (r) => (recRange("unbeats", r), Array.from(snap.unbeats.values()).filter((u) => u.atUs >= r.startUs && u.atUs <= r.endUs).map((u) => (rec(u.id), u)).sort((a, b) => a.atUs - b.atUs)),
      soundsInRange: (r) => (recRange("sounds", r), Array.from(snap.sounds.values()).filter((s) => s.startUs <= r.endUs && s.endUs >= r.startUs).map((s) => (rec(s.id), s)).sort((a, b) => a.startUs - b.startUs)),
      boundariesInRange: (r) => (recRange("boundaries", r), Array.from(snap.boundaries.values()).filter((b) => b.atUs >= r.startUs && b.atUs <= r.endUs).map((b) => (rec(b.id), b)).sort((a, b) => a.atUs - b.atUs)),
      segmentsInRange: (r) => (recRange("segments", r), snap.segments.filter((g) => intervalHits(g.startUs, g.endUs, r)).map((g) => (rec(g.id), g))),
      spansInRange: (r) => (recRange("spans", r), Array.from(snap.spans.values()).filter((p) => intervalHits(p.startUs, p.endUs, r)).map((p) => (rec(p.id), p)).sort((a, b) => a.startUs - b.startUs)),
    };
    return { result: fn(reader), stamp };
  }

  createDerived<T>(getter: () => T): () => T { return computed(getter); }
  watch(fn: () => void): () => void { return effectScope(() => { effect(fn); }); }
}
