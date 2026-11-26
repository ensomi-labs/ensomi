import { computed, effect, effectScope, endBatch, signal, startBatch } from "alien-signals";
import {
  type AudioBinding, type Beat, type BeatId, type Boundary, type BoundaryId, type DeltaOp,
  type KernelState, type LayerName, type LayerRevisions, type Offer, type OfferId,
  type RangeReadEntry, type RangeUs, type ReadStamp, type RejectedSuppression, type Revision,
  type Segment, type SegmentId, type Sound, type SoundClass, type SoundClassId, type SoundId,
  type Span, type SpanId, type TraceTransaction, type TxId, type Unbeat, type UnbeatId, revision,
} from "../types/index.ts";

const LAYER_ORDER: readonly LayerName[] = ["audio", "evidence", "sounds", "segmentation", "pulse", "views"];

export function advanceLayerRevisions(current: LayerRevisions, earliestDirty: LayerName): LayerRevisions {
  const idx = LAYER_ORDER.indexOf(earliestDirty);
  return {
    audio: idx <= 0 ? revision(current.audio + 1) : current.audio,
    evidence: idx <= 1 ? revision(current.evidence + 1) : current.evidence,
    sounds: idx <= 2 ? revision(current.sounds + 1) : current.sounds,
    segmentation: idx <= 3 ? revision(current.segmentation + 1) : current.segmentation,
    pulse: idx <= 4 ? revision(current.pulse + 1) : current.pulse,
    views: idx <= 5 ? revision(current.views + 1) : current.views,
  };
}

export const getEntityRevision = (state: KernelState, id: string): Revision =>
  state.beats.get(id as BeatId)?.revision ?? state.unbeats.get(id as UnbeatId)?.revision ??
  state.sounds.get(id as SoundId)?.revision ?? state.soundClasses.get(id as SoundClassId)?.revision ??
  state.boundaries.get(id as BoundaryId)?.revision ?? state.segments.get(id as SegmentId)?.revision ??
  state.spans.get(id as SpanId)?.revision ?? revision(0);

export function computeRangeSignature(state: KernelState, kind: RangeReadEntry["kind"], r: RangeUs): string {
  if (kind === "beats") {
    return Array.from(state.beats.values()).filter((b) => b.atUs >= r.startUs && b.atUs <= r.endUs).map((b) => `${b.id}:${b.revision}`).sort().join(",");
  }
  if (kind === "sounds") {
    return Array.from(state.sounds.values()).filter((s) => s.startUs <= r.endUs && s.endUs >= r.startUs).map((s) => `${s.id}:${s.revision}`).sort().join(",");
  }
  return Array.from(state.segments.values()).filter((s) => s.startUs < r.endUs && s.endUs > r.startUs).map((s) => `${s.id}:${s.revision}`).sort().join(",");
}

export function isStampStale(stamp: ReadStamp, state: KernelState): boolean {
  if (stamp.audioEpoch !== state.audioEpoch) return true;
  for (const layer of LAYER_ORDER) {
    const expected = stamp.layers[layer];
    if (expected !== undefined && state.layerRevisions[layer] !== expected) return true;
  }
  for (const [id, expectedRev] of Object.entries(stamp.entities)) {
    if (getEntityRevision(state, id) !== expectedRev) return true;
  }
  for (const entry of stamp.ranges ?? []) {
    if (computeRangeSignature(state, entry.kind, entry.range) !== entry.signature) return true;
  }
  return false;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  const ka = Object.keys(a as Record<string, unknown>);
  const kb = Object.keys(b as Record<string, unknown>);
  return ka.length === kb.length && ka.every((k) =>
    Object.prototype.hasOwnProperty.call(b, k) &&
    deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
  );
}

export function sameDeltaOps(a: readonly DeltaOp[], b: readonly DeltaOp[]): boolean {
  return deepEqual(a, b);
}

export function isOfferSuppressed(offerOps: readonly DeltaOp[], state: KernelState): boolean {
  return state.suppressedRejections.some((r) => !isStampStale(r.readStamp, state) && sameDeltaOps(offerOps, r.ops));
}

export function isOfferStale(offer: Offer, state: KernelState): boolean {
  return isStampStale(offer.readStamp, state);
}

export interface TrackedReader {
  audio(): AudioBinding | null;
  layer(name: LayerName): Revision;
  beat(id: BeatId): Beat | undefined;
  unbeat(id: UnbeatId): Unbeat | undefined;
  sound(id: SoundId): Sound | undefined;
  boundary(id: BoundaryId): Boundary | undefined;
  segment(id: SegmentId): Segment | undefined;
  span(id: SpanId): Span | undefined;
  beatsInRange(range: RangeUs): readonly Beat[];
  soundsInRange(range: RangeUs): readonly Sound[];
  segmentsInRange(range: RangeUs): readonly Segment[];
}

export class ReactiveKernelStore {
  private currentState: KernelState;
  readonly audioSig;
  readonly audioEpochSig;
  readonly beatsSig;
  readonly unbeatsSig;
  readonly soundsSig;
  readonly soundClassesSig;
  readonly boundariesSig;
  readonly segmentsSig;
  readonly spansSig;
  readonly offersSig;
  readonly rejectionsSig;
  readonly traceSig;
  readonly retractedSig;
  readonly orphanedSig;
  readonly audioRevSig;
  readonly evidenceRevSig;
  readonly soundsRevSig;
  readonly segmentationRevSig;
  readonly pulseRevSig;
  readonly viewsRevSig;
  private readonly entityRevSigs = new Map<string, ReturnType<typeof signal<Revision>>>();

  constructor(initial: KernelState) {
    this.currentState = initial;
    this.audioSig = signal<AudioBinding | null>(initial.audio);
    this.audioEpochSig = signal<number>(initial.audioEpoch);
    this.beatsSig = signal<ReadonlyMap<BeatId, Beat>>(initial.beats);
    this.unbeatsSig = signal<ReadonlyMap<UnbeatId, Unbeat>>(initial.unbeats);
    this.soundsSig = signal<ReadonlyMap<SoundId, Sound>>(initial.sounds);
    this.soundClassesSig = signal<ReadonlyMap<SoundClassId, SoundClass>>(initial.soundClasses);
    this.boundariesSig = signal<ReadonlyMap<BoundaryId, Boundary>>(initial.boundaries);
    this.segmentsSig = signal<ReadonlyMap<SegmentId, Segment>>(initial.segments);
    this.spansSig = signal<ReadonlyMap<SpanId, Span>>(initial.spans);
    this.offersSig = signal<ReadonlyMap<OfferId, Offer>>(initial.offers);
    this.rejectionsSig = signal<readonly RejectedSuppression[]>(initial.suppressedRejections);
    this.traceSig = signal<readonly TraceTransaction[]>(initial.trace);
    this.retractedSig = signal<ReadonlySet<TxId>>(initial.retractedTxIds);
    this.orphanedSig = signal<ReadonlySet<TxId>>(initial.orphanedTxIds);
    this.audioRevSig = signal<Revision>(initial.layerRevisions.audio);
    this.evidenceRevSig = signal<Revision>(initial.layerRevisions.evidence);
    this.soundsRevSig = signal<Revision>(initial.layerRevisions.sounds);
    this.segmentationRevSig = signal<Revision>(initial.layerRevisions.segmentation);
    this.pulseRevSig = signal<Revision>(initial.layerRevisions.pulse);
    this.viewsRevSig = signal<Revision>(initial.layerRevisions.views);
  }

  get state(): KernelState {
    return this.currentState;
  }

  entityRevisionSignal(id: string): ReturnType<typeof signal<Revision>> {
    let sig = this.entityRevSigs.get(id);
    if (sig === undefined) {
      sig = signal(getEntityRevision(this.currentState, id));
      this.entityRevSigs.set(id, sig);
    }
    return sig;
  }

  commitState(next: KernelState): void {
    const prev = this.currentState;
    if (prev === next) return;
    this.currentState = next;
    startBatch();
    try {
      if (prev.audio !== next.audio) this.audioSig(next.audio);
      if (prev.audioEpoch !== next.audioEpoch) this.audioEpochSig(next.audioEpoch);
      if (prev.beats !== next.beats) this.beatsSig(next.beats);
      if (prev.unbeats !== next.unbeats) this.unbeatsSig(next.unbeats);
      if (prev.sounds !== next.sounds) this.soundsSig(next.sounds);
      if (prev.soundClasses !== next.soundClasses) this.soundClassesSig(next.soundClasses);
      if (prev.boundaries !== next.boundaries) this.boundariesSig(next.boundaries);
      if (prev.segments !== next.segments) this.segmentsSig(next.segments);
      if (prev.spans !== next.spans) this.spansSig(next.spans);
      if (prev.offers !== next.offers) this.offersSig(next.offers);
      if (prev.suppressedRejections !== next.suppressedRejections) this.rejectionsSig(next.suppressedRejections);
      if (prev.trace !== next.trace) this.traceSig(next.trace);
      if (prev.retractedTxIds !== next.retractedTxIds) this.retractedSig(next.retractedTxIds);
      if (prev.orphanedTxIds !== next.orphanedTxIds) this.orphanedSig(next.orphanedTxIds);
      if (prev.layerRevisions.audio !== next.layerRevisions.audio) this.audioRevSig(next.layerRevisions.audio);
      if (prev.layerRevisions.evidence !== next.layerRevisions.evidence) this.evidenceRevSig(next.layerRevisions.evidence);
      if (prev.layerRevisions.sounds !== next.layerRevisions.sounds) this.soundsRevSig(next.layerRevisions.sounds);
      if (prev.layerRevisions.segmentation !== next.layerRevisions.segmentation) this.segmentationRevSig(next.layerRevisions.segmentation);
      if (prev.layerRevisions.pulse !== next.layerRevisions.pulse) this.pulseRevSig(next.layerRevisions.pulse);
      if (prev.layerRevisions.views !== next.layerRevisions.views) this.viewsRevSig(next.layerRevisions.views);
      for (const [id, sig] of this.entityRevSigs) {
        const nextRev = getEntityRevision(next, id);
        if (sig() !== nextRev) sig(nextRev);
      }
    } finally {
      endBatch();
    }
  }

  withReadTracking<T>(fn: (reader: TrackedReader) => T): { result: T; stamp: ReadStamp } {
    const layers: Partial<Record<LayerName, Revision>> = {};
    const entities: Record<string, Revision> = {};
    const ranges: RangeReadEntry[] = [];
    const snap = this.currentState;
    const stamp: { audioEpoch: number; layers: Partial<Record<LayerName, Revision>>; entities: Record<string, Revision>; ranges?: readonly RangeReadEntry[] } = {
      audioEpoch: snap.audioEpoch, layers, entities,
    };
    const rec = (id: string): void => {
      entities[id] = this.currentState === snap ? this.entityRevisionSignal(id)() : getEntityRevision(snap, id);
    };
    const recRange = (kind: RangeReadEntry["kind"], r: RangeUs): void => {
      ranges.push({ kind, range: { startUs: r.startUs, endUs: r.endUs }, signature: computeRangeSignature(snap, kind, r) });
      stamp.ranges = ranges;
    };
    const reader: TrackedReader = {
      audio: () => ((layers.audio = this.currentState === snap ? this.audioRevSig() : snap.layerRevisions.audio), snap.audio),
      layer: (name) => ((layers[name] = snap.layerRevisions[name]), snap.layerRevisions[name]),
      beat: (id) => (rec(id), snap.beats.get(id)),
      unbeat: (id) => (rec(id), snap.unbeats.get(id)),
      sound: (id) => (rec(id), snap.sounds.get(id)),
      boundary: (id) => (rec(id), snap.boundaries.get(id)),
      segment: (id) => (rec(id), snap.segments.get(id)),
      span: (id) => (rec(id), snap.spans.get(id)),
      beatsInRange: (r) => (recRange("beats", r), Array.from(snap.beats.values()).filter((b) => b.atUs >= r.startUs && b.atUs <= r.endUs).map((b) => (rec(b.id), b)).sort((a, b) => a.atUs - b.atUs)),
      soundsInRange: (r) => (recRange("sounds", r), Array.from(snap.sounds.values()).filter((s) => s.startUs <= r.endUs && s.endUs >= r.startUs).map((s) => (rec(s.id), s)).sort((a, b) => a.startUs - b.startUs)),
      segmentsInRange: (r) => (recRange("segments", r), Array.from(snap.segments.values()).filter((s) => s.startUs < r.endUs && s.endUs > r.startUs).map((s) => (rec(s.id), s)).sort((a, b) => a.startUs - b.startUs)),
    };
    return { result: fn(reader), stamp };
  }

  createDerived<T>(getter: () => T): () => T { return computed(getter); }
  watch(fn: () => void): () => void { return effectScope(() => { effect(fn); }); }
}
