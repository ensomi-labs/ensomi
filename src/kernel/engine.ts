import { advanceLayerRevisions, findSegment, getEntityRevision, isOfferStale, isOfferSuppressed } from "../signals/store.ts";
import {
  type AudioBinding, type Beat, type BeatId, type Boundary, type BoundaryId, type ChallengeAuthorization,
  type ConstraintIntent, type DeltaOp, type EntityDiff, type JournalEntry, KernelError, type KernelErrorCode,
  type KernelState, type LayerName, type Offer, type OfferGroup, type OfferId, type OfferPreview,
  type OfferProposal, type OfferProposalId, type OfferScope, type OfferValidationCode,
  type OfferValidationResult, type Provenance, type ProvenanceKind, type PublishedOfferRecord,
  type RangeUs, type RecentEdit, type RejectedSuppression, type Revision, type Segment, type SegmentId,
  type Sound, type SoundAnchor, type SoundFacet, type SoundId, type Span, type SpanId, type StateDelta,
  type TraceTransaction, type TransitionOriginContext, type TxId, type Unbeat, type UnbeatId, type Us,
  entityId, rangeUs, revision, txId, us,
} from "../types/index.ts";
import { hasChallengeAuth, projectInterval, sameAnchors, verifyTransitionLaws } from "./laws.ts";

const IGNORED_REV_KEYS = new Set(["revision", "txId", "intentTxId", "createdAtRev", "priorRevision"]);
const ALL_FACETS: readonly SoundFacet[] = ["occurrence", "anchor", "voice", "span"];

export function dedupSoundAnchors(anchors: readonly SoundAnchor[]): readonly SoundAnchor[] {
  if (anchors.length <= 1) return anchors;
  const out: SoundAnchor[] = [];
  const idxByKey = new Map<string, number>();
  for (const a of anchors) {
    const k = `${a.role}@${a.atUs}`;
    const prevIdx = idxByKey.get(k);
    if (prevIdx === undefined) {
      idxByKey.set(k, out.length);
      out.push(a);
    } else {
      const prev = out[prevIdx]!;
      if (prev.confidence !== undefined && a.confidence !== undefined) {
        if (a.confidence > prev.confidence) out[prevIdx] = a;
      } else if (prev.confidence !== undefined && a.confidence === undefined) {
        out[prevIdx] = a;
      }
    }
  }
  return out.length === anchors.length ? anchors : out;
}

export const bumpEntityCounter = (counter: number, raw: string): number => {
  const m = /^e(\d+)$/.exec(raw);
  return m !== null && Number(m[1]) >= counter ? Number(m[1]) + 1 : counter;
};

export function bumpCounterForOps(counter: number, ops: readonly DeltaOp[]): number {
  let c = counter;
  for (const op of ops) {
    if ("id" in op) c = bumpEntityCounter(c, op.id);
    if (op.kind === "place_boundary") { c = bumpEntityCounter(c, op.leftSegmentId); c = bumpEntityCounter(c, op.rightSegmentId); }
    else if (op.kind === "remove_boundary") c = bumpEntityCounter(c, op.mergedSegmentId);
  }
  return c;
}

export function semanticEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => semanticEqual(x, b[i]));
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (!IGNORED_REV_KEYS.has(k) && !semanticEqual(Reflect.get(a, k), Reflect.get(b, k))) return false;
  return true;
}

export function createInitialKernelState(audio: AudioBinding, opts?: { readonly rootSegmentId?: SegmentId }): KernelState {
  if (audio.durationUs <= 0) throw new KernelError("INVALID_SCALAR", "Audio durationUs must be > 0");
  const rootId = opts?.rootSegmentId ?? entityId("segment", "e1");
  const z = revision(0);
  return {
    audio, beats: new Map(), unbeats: new Map(), sounds: new Map(), boundaries: new Map(),
    segments: [{ id: rootId, startUs: us(0), endUs: audio.durationUs, regime: "auto", kinematics: "unknown", revision: revision(1) }],
    spans: new Map(), offers: new Map(), offerProposals: new Map(), suppressedRejections: [], trace: [], journal: [],
    retractedTxIds: new Set(), orphanedTxIds: new Set(), undoStack: [], redoStack: [], retiredIds: new Set(),
    layerRevisions: { sounds: z, segmentation: z, pulse: z, offers: z },
    nextRevision: revision(2), nextTxId: txId(1), nextEntityCounter: bumpEntityCounter(1, rootId),
  };
}

export const activeEntityExists = (s: KernelState, id: string): boolean =>
  s.beats.has(id as BeatId) || s.unbeats.has(id as UnbeatId) || s.sounds.has(id as SoundId) ||
  s.boundaries.has(id as BoundaryId) || s.segments.some((g) => g.id === id) || s.spans.has(id as SpanId);

function makeProvenance(context: TransitionOriginContext, commitTxId: TxId, provKind?: ProvenanceKind): Provenance {
  if (context.kind === "offer") {
    if (provKind !== undefined) throw new KernelError("INVALID_OPERATION", `Offer cannot set provenance '${provKind}'`);
    return { kind: "offer", offerId: context.offerId, txId: commitTxId, scope: context.scope };
  }
  return provKind === "import" ? { kind: "import" } : provKind === "rule" ? { kind: "rule", txId: commitTxId } : { kind: "user", txId: commitTxId };
}

function applySingleDelta(before: KernelState, delta: StateDelta, context: TransitionOriginContext, commitTxId: TxId): { state: KernelState; dirtyLayers: ReadonlySet<LayerName> } {
  let [beats, unbeats, sounds] = [before.beats, before.unbeats, before.sounds];
  let [boundaries, segments, spans, retired] = [before.boundaries, before.segments, before.spans, before.retiredIds];
  let nextRev = before.nextRevision as number;
  const dirty = new Set<LayerName>();

  const mutBeats = () => (beats === before.beats ? (beats = new Map(before.beats)) : (beats as Map<BeatId, Beat>));
  const mutUnbeats = () => (unbeats === before.unbeats ? (unbeats = new Map(before.unbeats)) : (unbeats as Map<UnbeatId, Unbeat>));
  const mutSounds = () => (sounds === before.sounds ? (sounds = new Map(before.sounds)) : (sounds as Map<SoundId, Sound>));
  const mutBoundaries = () => (boundaries === before.boundaries ? (boundaries = new Map(before.boundaries)) : (boundaries as Map<BoundaryId, Boundary>));
  const mutSegments = () => (segments === before.segments ? (segments = [...before.segments]) : (segments as Segment[]));
  const mutSpans = () => (spans === before.spans ? (spans = new Map(before.spans)) : (spans as Map<SpanId, Span>));
  const mutRetired = () => (retired === before.retiredIds ? (retired = new Set(before.retiredIds)) : (retired as Set<string>));
  const allocRev = (): Revision => revision(nextRev++);

  for (const op of delta.ops) {
    switch (op.kind) {
      case "reset_entities": {
        for (const m of [beats, unbeats, sounds, boundaries, spans]) for (const k of m.keys()) mutRetired().add(k);
        for (const g of segments) mutRetired().add(g.id);
        [beats, unbeats, sounds, boundaries, spans] = [new Map(), new Map(), new Map(), new Map(), new Map()];
        segments = [{ id: op.rootSegmentId, startUs: us(0), endUs: before.audio.durationUs, regime: "auto", kinematics: "unknown", revision: allocRev() }];
        dirty.add("sounds"); dirty.add("segmentation"); dirty.add("pulse");
        break;
      }
      case "upsert_beat": {
        const prev = beats.get(op.id);
        if (op.boundTo && !sounds.has(op.boundTo.soundId)) throw new KernelError("MISSING_ENTITY", `Missing sound ${op.boundTo.soundId}`);
        const bound = op.boundTo === null ? undefined : (op.boundTo ?? prev?.boundTo);
        const flags = op.flags ?? prev?.flags;
        const intent = op.intent === null ? undefined : (op.intent ?? prev?.intent);
        const provenance = makeProvenance(context, commitTxId, op.provenanceKind);
        const samePos = prev !== undefined && prev.atUs === op.atUs && prev.boundTo?.soundId === bound?.soundId && prev.boundTo?.anchorRole === bound?.anchorRole && prev.boundTo?.anchorAtUs === bound?.anchorAtUs;
        if (samePos && prev.intent === intent && prev.provenance.kind === provenance.kind && prev.flags === flags) break;
        mutBeats().set(op.id, { id: op.id, atUs: op.atUs, provenance, revision: allocRev(), ...(intent !== undefined ? { intent } : {}), ...(bound !== undefined ? { boundTo: bound } : {}), ...(flags !== undefined ? { flags } : {}) });
        dirty.add("pulse");
        break;
      }
      case "remove_beat": {
        if (!beats.has(op.id)) throw new KernelError("MISSING_ENTITY", `Missing beat ${op.id}`);
        mutBeats().delete(op.id); mutRetired().add(op.id); dirty.add("pulse");
        break;
      }
      case "upsert_unbeat": {
        const prev = unbeats.get(op.id);
        const intent = op.intent === null ? undefined : (op.intent ?? prev?.intent);
        const pb = op.replacesBeatId !== undefined ? before.beats.get(op.replacesBeatId) : undefined;
        const replaces = prev?.replaces ?? (op.replacesBeatId !== undefined ? { beatId: op.replacesBeatId, creationTxId: before.trace.find((t) => t.createdIds.includes(op.replacesBeatId!))?.txId ?? commitTxId, priorRevision: pb?.revision ?? revision(1), atUs: pb?.atUs ?? op.atUs } : undefined);
        mutUnbeats().set(op.id, { id: op.id, atUs: op.atUs, provenance: makeProvenance(context, commitTxId, op.provenanceKind), revision: allocRev(), ...(intent !== undefined ? { intent } : {}), ...(replaces !== undefined ? { replaces } : {}) });
        dirty.add("pulse");
        break;
      }
      case "remove_unbeat": {
        if (!unbeats.has(op.id)) throw new KernelError("MISSING_ENTITY", `Missing unbeat ${op.id}`);
        mutUnbeats().delete(op.id); mutRetired().add(op.id); dirty.add("pulse");
        break;
      }
      case "upsert_sound": {
        const prev = sounds.get(op.id);
        const chars = op.characteristics === null ? undefined : (op.characteristics ?? prev?.characteristics);
        const vg = op.voiceGroupId === null ? undefined : (op.voiceGroupId ?? prev?.voiceGroupId);
        const nextIntents: Partial<Record<SoundFacet, ConstraintIntent>> = { ...(prev?.intents ?? {}) };
        if (op.facetIntents !== undefined) {
          for (const f of ALL_FACETS) {
            const v = op.facetIntents[f];
            if (v === null) delete nextIntents[f]; else if (v !== undefined) nextIntents[f] = v;
          }
        }
        const cleanAnchors = dedupSoundAnchors(op.anchors);
        mutSounds().set(op.id, {
          id: op.id, startUs: op.startUs, endUs: op.endUs, endKind: nextIntents.span !== undefined && op.endKind === "estimated" ? "observed" : op.endKind,
          provenance: makeProvenance(context, commitTxId, op.provenanceKind), anchors: cleanAnchors, revision: allocRev(),
          ...(chars !== undefined ? { characteristics: chars } : {}), ...(vg !== undefined ? { voiceGroupId: vg } : {}),
          ...(Object.keys(nextIntents).length > 0 ? { intents: nextIntents } : {}),
        });
        dirty.add("sounds");
        break;
      }
      case "remove_sound": {
        if (!sounds.has(op.id)) throw new KernelError("MISSING_ENTITY", `Missing sound ${op.id}`);
        mutSounds().delete(op.id); mutRetired().add(op.id); dirty.add("sounds");
        break;
      }
      case "place_boundary": {
        const hostIdx = segments.findIndex((g) => g.startUs < op.atUs && op.atUs < g.endUs);
        if (hostIdx < 0) throw new KernelError("INVALID_PARTITION", `Boundary ${op.atUs} outside interior segment`);
        const host = segments[hostIdx]!;
        const [rBnd, rL, rR] = [allocRev(), allocRev(), allocRev()];
        const intent = op.intent === null ? undefined : op.intent;
        mutBoundaries().set(op.id, { id: op.id, atUs: op.atUs, provenance: makeProvenance(context, commitTxId, op.provenanceKind), revision: rBnd, ...(intent !== undefined ? { intent } : {}) });
        mutRetired().add(host.id);
        const keep = context.kind === "user" && host.approval !== undefined;
        mutSegments().splice(
          hostIdx, 1,
          { id: op.leftSegmentId, startUs: host.startUs, endUs: op.atUs, regime: host.regime, kinematics: host.kinematics, revision: rL, ...(keep ? { approval: { id: op.leftApprovalId ?? entityId("approval", `app_${commitTxId}_L_${op.leftSegmentId}`), txId: commitTxId, createdAtRev: rL } } : {}) },
          { id: op.rightSegmentId, startUs: op.atUs, endUs: host.endUs, regime: host.regime, kinematics: host.kinematics, revision: rR, ...(keep ? { approval: { id: op.rightApprovalId ?? entityId("approval", `app_${commitTxId}_R_${op.rightSegmentId}`), txId: commitTxId, createdAtRev: rR } } : {}) },
        );
        dirty.add("segmentation");
        break;
      }
      case "move_boundary": {
        const bnd = boundaries.get(op.id);
        if (!bnd) throw new KernelError("MISSING_ENTITY", `Missing boundary ${op.id}`);
        const intent = op.intent === null ? undefined : (op.intent ?? bnd.intent);
        if (bnd.atUs === op.atUs && intent === bnd.intent) break;
        const leftIdx = segments.findIndex((g) => g.endUs === bnd.atUs);
        const [left, right] = leftIdx >= 0 ? [segments[leftIdx], segments[leftIdx + 1]] : [undefined, undefined];
        if (!left || !right || right.startUs !== bnd.atUs || op.atUs <= left.startUs || op.atUs >= right.endUs) throw new KernelError("INVALID_PARTITION", `Invalid boundary move ${op.id}`);
        const [rBnd, rL, rR] = [allocRev(), allocRev(), allocRev()];
        mutBoundaries().set(op.id, { id: op.id, atUs: op.atUs, provenance: makeProvenance(context, commitTxId, op.provenanceKind), revision: rBnd, ...(intent !== undefined ? { intent } : {}) });
        const segArr = mutSegments();
        segArr[leftIdx] = { ...left, endUs: op.atUs, revision: rL };
        segArr[leftIdx + 1] = { ...right, startUs: op.atUs, revision: rR };
        dirty.add("segmentation");
        break;
      }
      case "remove_boundary": {
        const bnd = boundaries.get(op.id);
        const leftIdx = bnd ? segments.findIndex((g) => g.endUs === bnd.atUs) : -1;
        const [left, right] = leftIdx >= 0 ? [segments[leftIdx], segments[leftIdx + 1]] : [undefined, undefined];
        if (!bnd || !left || !right || right.startUs !== bnd.atUs) throw new KernelError("MISSING_ENTITY", `Cannot remove boundary ${op.id}`);
        mutBoundaries().delete(op.id); mutRetired().add(op.id); mutRetired().add(left.id); mutRetired().add(right.id);
        const rM = allocRev();
        const bothKept = context.kind === "user" && left.approval !== undefined && right.approval !== undefined;
        mutSegments().splice(leftIdx, 2, {
          id: op.mergedSegmentId, startUs: left.startUs, endUs: right.endUs,
          regime: left.regime === right.regime ? left.regime : "auto", kinematics: left.kinematics === right.kinematics ? left.kinematics : "unknown", revision: rM,
          ...(bothKept ? { approval: { id: op.mergedApprovalId ?? entityId("approval", `app_${commitTxId}_M_${op.mergedSegmentId}`), txId: commitTxId, createdAtRev: rM } } : {}),
        });
        dirty.add("segmentation");
        break;
      }
      case "update_segment": {
        const idx = segments.findIndex((g) => g.id === op.id);
        if (idx < 0) throw new KernelError("MISSING_ENTITY", `Missing segment ${op.id}`);
        const seg = segments[idx]!;
        const approval = op.approval === null ? undefined : (op.approval ?? seg.approval);
        const { approval: _old, ...rest } = seg;
        mutSegments()[idx] = { ...rest, regime: op.regime ?? seg.regime, kinematics: op.kinematics ?? seg.kinematics, revision: allocRev(), ...(approval !== undefined ? { approval } : {}) };
        dirty.add("segmentation");
        break;
      }
      case "upsert_span": {
        const prev = spans.get(op.id);
        const approval = op.approval === null ? undefined : (op.approval ?? prev?.approval);
        mutSpans().set(op.id, { id: op.id, startUs: op.startUs, endUs: op.endUs, policy: op.policy, revision: allocRev(), ...(approval !== undefined ? { approval } : {}) });
        dirty.add("segmentation");
        break;
      }
      case "remove_span": {
        if (!spans.has(op.id)) throw new KernelError("MISSING_ENTITY", `Missing span ${op.id}`);
        mutSpans().delete(op.id); mutRetired().add(op.id); dirty.add("segmentation");
        break;
      }
      case "set_intent": {
        const r = allocRev();
        if (op.targetKind === "beat") {
          const b = beats.get(op.id as BeatId);
          if (!b) throw new KernelError("MISSING_ENTITY", `Missing beat ${op.id}`);
          const { intent: _i, ...rest } = b;
          mutBeats().set(b.id, { ...rest, revision: r, ...(op.intent !== null ? { intent: op.intent } : {}) }); dirty.add("pulse");
        } else if (op.targetKind === "unbeat") {
          const u = unbeats.get(op.id as UnbeatId);
          if (!u) throw new KernelError("MISSING_ENTITY", `Missing unbeat ${op.id}`);
          const { intent: _i, ...rest } = u;
          mutUnbeats().set(u.id, { ...rest, revision: r, ...(op.intent !== null ? { intent: op.intent } : {}) }); dirty.add("pulse");
        } else if (op.targetKind === "boundary") {
          const bnd = boundaries.get(op.id as BoundaryId);
          if (!bnd) throw new KernelError("MISSING_ENTITY", `Missing boundary ${op.id}`);
          const { intent: _i, ...rest } = bnd;
          mutBoundaries().set(bnd.id, { ...rest, revision: r, ...(op.intent !== null ? { intent: op.intent } : {}) }); dirty.add("segmentation");
        } else {
          const s = sounds.get(op.id as SoundId);
          if (!s) throw new KernelError("MISSING_ENTITY", `Missing sound ${op.id}`);
          const facet: SoundFacet = op.facet ?? "occurrence";
          const nextI: Partial<Record<SoundFacet, ConstraintIntent>> = { ...(s.intents ?? {}) };
          if (op.intent === null) delete nextI[facet]; else nextI[facet] = op.intent;
          const { intents: _old, ...rest } = s;
          mutSounds().set(s.id, { ...rest, revision: r, endKind: op.intent !== null && facet === "span" && s.endKind === "estimated" ? "observed" : s.endKind, ...(Object.keys(nextI).length > 0 ? { intents: nextI } : {}) });
          dirty.add("sounds");
        }
        break;
      }
    }
  }

  let candidate: KernelState = { ...before, beats, unbeats, sounds, boundaries, segments, spans, retiredIds: retired, nextRevision: revision(nextRev) };
  if (context.kind === "offer") {
    for (const seg of before.segments) {
      if (seg.approval && hasChallengeAuth(context.challenges, context.authorizations, "reopen_keep", seg.id)) {
        const idx = candidate.segments.findIndex((g) => g.id === seg.id);
        if (idx >= 0 && candidate.segments[idx]!.approval && projectInterval(before, seg.startUs, seg.endUs) !== projectInterval(candidate, seg.startUs, seg.endUs)) {
          const { approval: _a, ...rest } = candidate.segments[idx]!;
          mutSegments()[idx] = { ...rest, revision: allocRev() }; dirty.add("segmentation");
          candidate = { ...candidate, segments, nextRevision: revision(nextRev) };
        }
      }
    }
    for (const sp of before.spans.values()) {
      if (sp.policy === "keep" && sp.approval && hasChallengeAuth(context.challenges, context.authorizations, "reopen_keep", sp.id)) {
        const curSp = candidate.spans.get(sp.id);
        if (curSp?.approval && projectInterval(before, sp.startUs, sp.endUs) !== projectInterval(candidate, sp.startUs, sp.endUs)) {
          const { approval: _a, ...rest } = curSp;
          mutSpans().set(sp.id, { ...rest, policy: "free", revision: allocRev() }); dirty.add("segmentation");
          candidate = { ...candidate, spans, nextRevision: revision(nextRev) };
        }
      }
    }
  }
  verifyTransitionLaws(before, candidate, context, delta.ops);
  return { state: candidate, dirtyLayers: dirty };
}

export function applyDelta(before: KernelState, delta: StateDelta, context: TransitionOriginContext, commitTxId: TxId): { state: KernelState; dirtyLayers: ReadonlySet<LayerName> } {
  if (context.kind === "offer" && context.steps !== undefined && context.steps.length > 0) {
    let cur = before;
    const allDirty = new Set<LayerName>();
    for (const step of context.steps) {
      const stepRes = applySingleDelta(cur, step.delta, { kind: "offer", offerId: step.offerId, scope: step.scope, challenges: step.challenges, authorizations: context.authorizations }, commitTxId);
      cur = stepRes.state;
      for (const l of stepRes.dirtyLayers) allDirty.add(l);
    }
    return { state: cur, dirtyLayers: allDirty };
  }
  return applySingleDelta(before, delta, context, commitTxId);
}

export function commitTransaction(
  state: KernelState, label: string, delta: StateDelta, context: TransitionOriginContext,
  prereqIds: readonly string[], createdIds: readonly string[], nextEntityCounter: number,
): { state: KernelState; txId: TxId; tx: TraceTransaction; noOp: boolean } {
  for (const pid of prereqIds) if (!activeEntityExists(state, pid)) throw new KernelError("MISSING_ENTITY", `Missing prerequisite '${pid}'`);
  const curTx = state.nextTxId;
  const { state: applied, dirtyLayers } = applyDelta(state, delta, context, curTx);
  const tx: TraceTransaction = { txId: curTx, label, delta, context, prereqIds, createdIds };
  if (dirtyLayers.size === 0) return { state, txId: curTx, tx, noOp: true };
  const dirty = new Set(dirtyLayers);
  if (context.kind === "offer") dirty.add("offers");
  return {
    txId: curTx, tx, noOp: false,
    state: {
      ...applied, trace: [...state.trace, tx], journal: [...state.journal, { kind: "tx", tx }],
      undoStack: [...state.undoStack, curTx], redoStack: [],
      layerRevisions: advanceLayerRevisions(state.layerRevisions, dirty),
      nextTxId: txId(curTx + 1), nextEntityCounter,
    },
  };
}

function collectWriteFootprint(state: KernelState, delta: StateDelta) {
  const [entityIds, pulsePoints, beatPoints, breakRanges] = [new Set<string>(), new Set<number>(), [] as number[], [] as Array<[number, number]>];
  for (const op of delta.ops) {
    if ("id" in op) entityIds.add(op.id);
    if (op.kind === "upsert_beat") { pulsePoints.add(op.atUs); beatPoints.push(op.atUs); }
    else if (op.kind === "upsert_unbeat") { pulsePoints.add(op.atUs); if (op.replacesBeatId !== undefined) entityIds.add(op.replacesBeatId); }
    else if (op.kind === "place_boundary") {
      entityIds.add(op.leftSegmentId); entityIds.add(op.rightSegmentId);
      const host = state.segments.find((g) => g.startUs < op.atUs && op.atUs < g.endUs);
      if (host) entityIds.add(host.id);
    } else if (op.kind === "move_boundary" || op.kind === "remove_boundary") {
      if (op.kind === "remove_boundary") entityIds.add(op.mergedSegmentId);
      const bnd = state.boundaries.get(op.id);
      if (bnd) for (const g of state.segments) if (g.endUs === bnd.atUs || g.startUs === bnd.atUs) entityIds.add(g.id);
    } else if (op.kind === "update_segment" && op.regime === "break") {
      const seg = findSegment(state, op.id);
      if (seg) breakRanges.push([seg.startUs, seg.endUs]);
    }
  }
  return { entityIds, pulsePoints, beatPoints, breakRanges };
}

export function deltasConflict(state: KernelState, a: StateDelta, b: StateDelta): boolean {
  const [fa, fb] = [collectWriteFootprint(state, a), collectWriteFootprint(state, b)];
  for (const id of fa.entityIds) if (fb.entityIds.has(id)) return true;
  for (const pt of fa.pulsePoints) if (fb.pulsePoints.has(pt)) return true;
  for (const [lo, hi] of fa.breakRanges) if (fb.beatPoints.some((t) => t >= lo && t <= hi)) return true;
  for (const [lo, hi] of fb.breakRanges) if (fa.beatPoints.some((t) => t >= lo && t <= hi)) return true;
  return false;
}

function transitiveDependsOn(offers: ReadonlyMap<OfferId, { readonly dependsOn: readonly OfferId[] }>, from: OfferId, target: OfferId): boolean {
  const visited = new Set<OfferId>();
  const stack = [...(offers.get(from)?.dependsOn ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === target) return true;
    if (!visited.has(cur)) { visited.add(cur); for (const nxt of offers.get(cur)?.dependsOn ?? []) stack.push(nxt); }
  }
  return false;
}

export function verifyOfferDag(offers: ReadonlyMap<OfferId, { readonly dependsOn: readonly OfferId[] }>): void {
  const color = new Map<OfferId, 0 | 1 | 2>();
  const dfs = (id: OfferId): void => {
    color.set(id, 1);
    for (const dep of offers.get(id)?.dependsOn ?? []) {
      if (!offers.has(dep)) throw new KernelError("INVALID_OPERATION", `Offer ${id} dependsOn unknown offer ${dep}`);
      const c = color.get(dep) ?? 0;
      if (c === 1) throw new KernelError("INVALID_OPERATION", `Cycle in Offer dependsOn graph at ${dep}`);
      if (c === 0) dfs(dep);
    }
    color.set(id, 2);
  };
  for (const id of offers.keys()) if ((color.get(id) ?? 0) === 0) dfs(id);
}

export function cascadeInvalidations(offers: Map<OfferId, Offer>, seedIds: Iterable<OfferId>, resolvedByOfferId: OfferId): void {
  const bad = new Set<OfferId>(seedIds);
  for (let changed = true; changed; ) {
    changed = false;
    for (const [oid, o] of offers) {
      if (o.status === "pending" && o.dependsOn.some((d) => bad.has(d))) {
        offers.set(oid, { ...o, status: "invalidated", resolvedByOfferId }); bad.add(oid); changed = true;
      }
    }
  }
}

export function resolveOfferBatch(
  state: KernelState,
  offerIds: readonly OfferId[],
): { readonly ok: true; readonly targetOfferIds: readonly OfferId[]; readonly chain: readonly Offer[] } | { readonly ok: false; readonly code: OfferValidationCode; readonly message: string } {
  if (offerIds.length === 0) return { ok: false, code: "INVALID_OFFER", message: "Offer batch must be non-empty" };
  const targetOfferIds = Array.from(new Set(offerIds));
  const ordered: Offer[] = [];
  const [seen, visiting] = [new Set<OfferId>(), new Set<OfferId>()];

  const visitPrereq = (id: OfferId): { code: OfferValidationCode; message: string } | null => {
    const dep = state.offers.get(id);
    if (dep === undefined) return { code: "INVALID_OFFER", message: `Missing prerequisite ${id}` };
    if (dep.status === "accepted") return null;
    if (dep.status !== "pending") return { code: "BLOCKED_BY_DEPENDENCY", message: `Prerequisite ${id} is ${dep.status}` };
    if (isOfferStale(dep, state) || isOfferSuppressed(dep.delta.ops, state)) return { code: "BLOCKED_BY_DEPENDENCY", message: `Prerequisite ${id} is stale or suppressed` };
    if (seen.has(id)) return null;
    if (visiting.has(id)) return { code: "INVALID_OFFER", message: `Cycle at ${id}` };
    visiting.add(id);
    for (const d of dep.dependsOn) { const err = visitPrereq(d); if (err !== null) return err; }
    visiting.delete(id); seen.add(id); ordered.push(dep);
    return null;
  };

  for (const targetId of targetOfferIds) {
    const target = state.offers.get(targetId);
    if (target === undefined) return { ok: false, code: "INVALID_OFFER", message: `Unknown offer ${targetId}` };
    if (target.status !== "pending") return { ok: false, code: "INVALID_OFFER", message: `Offer ${targetId} is ${target.status}` };
    for (const d of target.dependsOn) { const err = visitPrereq(d); if (err !== null) return { ok: false, ...err }; }
    if (isOfferStale(target, state)) return { ok: false, code: "STALE_OFFER", message: `Stale offer ${targetId}` };
    if (isOfferSuppressed(target.delta.ops, state)) return { ok: false, code: "SUPPRESSED_OFFER", message: `Suppressed offer ${targetId}` };
    if (!seen.has(targetId)) { seen.add(targetId); ordered.push(target); }
  }

  for (let i = 0; i < ordered.length; i++) {
    const a = ordered[i]!;
    for (let j = i + 1; j < ordered.length; j++) {
      const b = ordered[j]!;
      if (transitiveDependsOn(state.offers, a.id, b.id) || transitiveDependsOn(state.offers, b.id, a.id)) continue;
      if (a.conflictsWith.includes(b.id) || b.conflictsWith.includes(a.id) || deltasConflict(state, a.delta, b.delta)) {
        return { ok: false, code: "CONFLICTING_OFFERS", message: `Conflicting offers in batch: ${a.id} and ${b.id}` };
      }
    }
  }

  return { ok: true, targetOfferIds, chain: ordered };
}

function buildBatchContext(chain: readonly Offer[], primaryOfferId: OfferId, authorizations: readonly ChallengeAuthorization[]): { delta: StateDelta; context: TransitionOriginContext } {
  const primary = chain.find((o) => o.id === primaryOfferId) ?? chain[0]!;
  return {
    delta: { ops: chain.flatMap((o) => o.delta.ops) },
    context: {
      kind: "offer",
      offerId: primary.id,
      scope: primary.scope.kind,
      challenges: chain.flatMap((o) => o.challenges),
      authorizations,
      steps: chain.map((o) => ({ offerId: o.id, scope: o.scope.kind, delta: o.delta, challenges: o.challenges })),
    },
  };
}

export function validateOffersInState(
  state: KernelState,
  offerIds: readonly OfferId[],
  authorizations: readonly ChallengeAuthorization[] = [],
): OfferValidationResult {
  const resolved = resolveOfferBatch(state, offerIds);
  if (!resolved.ok) {
    return { valid: false, stale: resolved.code === "STALE_OFFER", suppressed: resolved.code === "SUPPRESSED_OFFER", code: resolved.code, message: resolved.message };
  }
  const { delta, context } = buildBatchContext(resolved.chain, resolved.targetOfferIds[0]!, authorizations);
  try {
    applyDelta(state, delta, context, state.nextTxId);
    return { valid: true, stale: false, suppressed: false };
  } catch (err) {
    const code = err instanceof KernelError && (err.code === "PROTECTED_CLAMP" || err.code === "PROTECTED_KEEP") ? err.code : "INVALID_OFFER";
    return { valid: false, stale: false, suppressed: false, code, message: err instanceof Error ? err.message : String(err) };
  }
}

function collectTouchedObserveIds(before: KernelState, after: KernelState): readonly string[] {
  const out: string[] = [];
  for (const b of before.beats.values()) {
    const nb = after.beats.get(b.id);
    if (b.intent === "observe" && (!nb || nb.atUs !== b.atUs || nb.intent !== b.intent || nb.boundTo?.soundId !== b.boundTo?.soundId || nb.boundTo?.anchorAtUs !== b.boundTo?.anchorAtUs)) out.push(b.id);
  }
  for (const u of before.unbeats.values()) if (u.intent === "observe" && (after.unbeats.get(u.id)?.atUs !== u.atUs || after.unbeats.get(u.id)?.intent !== u.intent)) out.push(u.id);
  for (const bnd of before.boundaries.values()) if (bnd.intent === "observe" && (after.boundaries.get(bnd.id)?.atUs !== bnd.atUs || after.boundaries.get(bnd.id)?.intent !== bnd.intent)) out.push(bnd.id);
  for (const s of before.sounds.values()) {
    if (!s.intents) continue;
    const ns = after.sounds.get(s.id);
    if (ALL_FACETS.some((f) => s.intents?.[f] === "observe" && (!ns || ns.intents?.[f] !== "observe" || (f === "occurrence" || f === "anchor" ? ns.startUs !== s.startUs || !sameAnchors(ns.anchors, s.anchors) : f === "voice" ? ns.voiceGroupId !== s.voiceGroupId : ns.endUs !== s.endUs || ns.endKind !== s.endKind)))) out.push(s.id);
  }
  return out;
}

export function previewOffersInState(
  state: KernelState,
  offerIds: readonly OfferId[],
  authorizations: readonly ChallengeAuthorization[] = [],
): OfferPreview {
  const targetOfferIds = Array.from(new Set(offerIds));
  for (const oid of targetOfferIds) if (!state.offers.has(oid)) throw new KernelError("MISSING_ENTITY", `Missing offer ${oid}`);
  const resolved = resolveOfferBatch(state, targetOfferIds);
  const includedOfferIds = resolved.ok ? resolved.chain.map((o) => o.id) : targetOfferIds;
  const validation = validateOffersInState(state, targetOfferIds, authorizations);
  if (!validation.valid || !resolved.ok) {
    return {
      targetOfferIds, includedOfferIds, validation, addedIds: [], updatedIds: [], removedIds: [], touchedObserveIds: [],
      afterBeats: Array.from(state.beats.values()), afterUnbeats: Array.from(state.unbeats.values()),
      afterSounds: Array.from(state.sounds.values()), afterBoundaries: Array.from(state.boundaries.values()),
      afterSegments: state.segments, afterSpans: Array.from(state.spans.values()),
    };
  }
  const { delta, context } = buildBatchContext(resolved.chain, resolved.targetOfferIds[0]!, authorizations);
  const { state: after } = applyDelta(state, delta, context, state.nextTxId);
  const keysOf = (s: KernelState) => new Set<string>([...s.beats.keys(), ...s.unbeats.keys(), ...s.sounds.keys(), ...s.boundaries.keys(), ...s.segments.map((g) => g.id), ...s.spans.keys()]);
  const [bIds, aIds] = [keysOf(state), keysOf(after)];
  return {
    targetOfferIds, includedOfferIds, validation,
    addedIds: Array.from(aIds).filter((id) => !bIds.has(id)),
    updatedIds: Array.from(aIds).filter((id) => bIds.has(id) && getEntityRevision(after, id) !== getEntityRevision(state, id)),
    removedIds: Array.from(bIds).filter((id) => !aIds.has(id)),
    touchedObserveIds: collectTouchedObserveIds(state, after),
    afterBeats: Array.from(after.beats.values()), afterUnbeats: Array.from(after.unbeats.values()),
    afterSounds: Array.from(after.sounds.values()), afterBoundaries: Array.from(after.boundaries.values()),
    afterSegments: after.segments, afterSpans: Array.from(after.spans.values()),
  };
}

function collectGroupLeafOffers(group: OfferGroup): readonly OfferId[] {
  return [...group.offerIds, ...(group.groups ?? []).flatMap(collectGroupLeafOffers)];
}

function collectProposalLeafOffers(proposal: OfferProposal): readonly OfferId[] {
  return [...proposal.offerIds, ...proposal.groups.flatMap(collectGroupLeafOffers)];
}

function collectGroupIdsIntoSet(groups: readonly OfferGroup[], into: Set<string>): void {
  for (const g of groups) {
    into.add(g.id);
    if (g.groups !== undefined) collectGroupIdsIntoSet(g.groups, into);
  }
}

export function applyPublishOffersRecords(
  state: KernelState,
  records: readonly PublishedOfferRecord[],
  proposals?: readonly OfferProposal[],
  nextCounter?: number,
): { state: KernelState; published: readonly Offer[]; publishedProposals: readonly OfferProposal[] } {
  let counter = nextCounter ?? state.nextEntityCounter;
  const usedIds = new Set<string>([
    ...state.beats.keys(), ...state.unbeats.keys(), ...state.sounds.keys(), ...state.boundaries.keys(),
    ...state.segments.map((g) => g.id), ...state.spans.keys(), ...state.retiredIds,
    ...state.offers.keys(), ...state.offerProposals.keys(),
  ]);
  const claimedOfferIds = new Set<OfferId>();
  for (const existingProp of state.offerProposals.values()) {
    collectGroupIdsIntoSet(existingProp.groups, usedIds);
    for (const oid of collectProposalLeafOffers(existingProp)) claimedOfferIds.add(oid);
  }

  const nextOffers = new Map<OfferId, Offer>(state.offers);
  const nextProposals = new Map<OfferProposalId, OfferProposal>(state.offerProposals);
  const publishedIds: OfferId[] = [];
  const publishedProposals: OfferProposal[] = [];

  for (const rec of records) {
    if (usedIds.has(rec.id)) throw new KernelError(state.retiredIds.has(rec.id) ? "RETIRED_ID_REUSE" : "DUPLICATE_ID", `Duplicate or retired offer ID ${rec.id}`);
    usedIds.add(rec.id);
    counter = bumpCounterForOps(bumpEntityCounter(counter, rec.id), rec.delta.ops);
    nextOffers.set(rec.id, { ...rec, status: "pending" });
    publishedIds.push(rec.id);
  }

  for (const prop of proposals ?? []) {
    if (usedIds.has(prop.id)) throw new KernelError(state.retiredIds.has(prop.id) ? "RETIRED_ID_REUSE" : "DUPLICATE_ID", `Duplicate or retired proposal ID ${prop.id}`);
    usedIds.add(prop.id);
    counter = bumpEntityCounter(counter, prop.id);
    const seenInProp = new Set<OfferId>();
    const claimOffer = (oid: OfferId, ownerLabel: string): void => {
      if (!nextOffers.has(oid)) throw new KernelError("INVALID_OPERATION", `${ownerLabel} references unknown offer ${oid}`);
      if (seenInProp.has(oid)) throw new KernelError("INVALID_OPERATION", `Offer ${oid} duplicated inside proposal ${prop.id}`);
      if (claimedOfferIds.has(oid)) throw new KernelError("INVALID_OPERATION", `Offer ${oid} claimed by multiple proposals`);
      seenInProp.add(oid);
      claimedOfferIds.add(oid);
    };
    for (const oid of prop.offerIds) claimOffer(oid, `Proposal ${prop.id}`);

    const visitGroup = (grp: OfferGroup, pathSet: Set<OfferGroup>): void => {
      if (pathSet.has(grp)) throw new KernelError("INVALID_OPERATION", `Cycle in OfferGroup tree at ${grp.id}`);
      if (usedIds.has(grp.id)) throw new KernelError(state.retiredIds.has(grp.id) ? "RETIRED_ID_REUSE" : "DUPLICATE_ID", `Duplicate or retired group ID ${grp.id}`);
      usedIds.add(grp.id);
      counter = bumpEntityCounter(counter, grp.id);
      for (const oid of grp.offerIds) claimOffer(oid, `Group ${grp.id}`);
      pathSet.add(grp);
      for (const child of grp.groups ?? []) visitGroup(child, pathSet);
      pathSet.delete(grp);
    };
    for (const grp of prop.groups) visitGroup(grp, new Set());
    nextProposals.set(prop.id, prop);
    publishedProposals.push(prop);
  }

  verifyOfferDag(nextOffers);

  for (const oid of publishedIds) {
    for (const supId of nextOffers.get(oid)!.supersedes) {
      if (supId === oid) throw new KernelError("INVALID_OPERATION", `Offer ${oid} cannot supersede itself`);
      const prev = nextOffers.get(supId);
      if (prev && prev.status === "pending") nextOffers.set(supId, { ...prev, status: "superseded", resolvedByOfferId: oid });
    }
  }

  for (const prop of publishedProposals) {
    const resolverId = collectProposalLeafOffers(prop)[0];
    for (const supPropId of prop.supersedesProposals ?? []) {
      if (supPropId === prop.id) throw new KernelError("INVALID_OPERATION", `Proposal ${prop.id} cannot supersede itself`);
      const oldProp = nextProposals.get(supPropId);
      if (oldProp !== undefined) {
        for (const oldOid of collectProposalLeafOffers(oldProp)) {
          const prev = nextOffers.get(oldOid);
          if (prev?.status === "pending") {
            nextOffers.set(oldOid, { ...prev, status: "superseded", ...(resolverId !== undefined ? { resolvedByOfferId: resolverId } : {}) });
          }
        }
      }
    }
  }

  const addConflictPair = (aId: OfferId, bId: OfferId): void => {
    const [ao, bo] = [nextOffers.get(aId), nextOffers.get(bId)];
    if (!ao || !bo) return;
    if (!ao.conflictsWith.includes(bId)) nextOffers.set(aId, { ...ao, conflictsWith: [...ao.conflictsWith, bId] });
    if (!bo.conflictsWith.includes(aId)) nextOffers.set(bId, { ...bo, conflictsWith: [...bo.conflictsWith, aId] });
  };

  for (const oid of publishedIds) {
    for (const cid of nextOffers.get(oid)!.conflictsWith) {
      if (cid === oid || transitiveDependsOn(nextOffers, oid, cid) || transitiveDependsOn(nextOffers, cid, oid)) {
        throw new KernelError("INVALID_OPERATION", `Invalid conflict declaration between ${oid} and ${cid}`);
      }
      addConflictPair(oid, cid);
    }
  }

  const compileSiblingGroupConflicts = (groups: readonly OfferGroup[]): void => {
    for (let i = 0; i < groups.length; i++) {
      const ga = groups[i]!;
      compileSiblingGroupConflicts(ga.groups ?? []);
      if (ga.alternativeGroup === undefined || ga.alternativeGroup.length === 0) continue;
      const leavesA = collectGroupLeafOffers(ga);
      for (let j = i + 1; j < groups.length; j++) {
        const gb = groups[j]!;
        if (gb.alternativeGroup !== ga.alternativeGroup) continue;
        const leavesB = collectGroupLeafOffers(gb);
        for (const aId of leavesA) {
          for (const bId of leavesB) {
            if (aId === bId || nextOffers.get(aId)?.status !== "pending" || nextOffers.get(bId)?.status !== "pending") continue;
            if (transitiveDependsOn(nextOffers, aId, bId) || transitiveDependsOn(nextOffers, bId, aId)) continue;
            addConflictPair(aId, bId);
          }
        }
      }
    }
  };
  for (const prop of publishedProposals) compileSiblingGroupConflicts(prop.groups);

  const allProposals = Array.from(nextProposals.values());
  for (const prop of publishedProposals) {
    if (prop.alternativeGroup === undefined || prop.alternativeGroup.length === 0) continue;
    const leavesA = collectProposalLeafOffers(prop);
    for (const peerProp of allProposals) {
      if (peerProp.id === prop.id || peerProp.alternativeGroup !== prop.alternativeGroup) continue;
      const leavesB = collectProposalLeafOffers(peerProp);
      for (const aId of leavesA) {
        for (const bId of leavesB) {
          if (aId === bId || nextOffers.get(aId)?.status !== "pending" || nextOffers.get(bId)?.status !== "pending") continue;
          if (transitiveDependsOn(nextOffers, aId, bId) || transitiveDependsOn(nextOffers, bId, aId)) continue;
          addConflictPair(aId, bId);
        }
      }
    }
  }

  const pendingOffers = Array.from(nextOffers.values()).filter((x) => x.status === "pending");
  for (const oid of publishedIds) {
    const cur = nextOffers.get(oid)!;
    if (cur.status !== "pending") continue;
    for (const peer of pendingOffers) {
      if (peer.id === oid || nextOffers.get(peer.id)?.status !== "pending" || transitiveDependsOn(nextOffers, oid, peer.id) || transitiveDependsOn(nextOffers, peer.id, oid)) continue;
      const sameAlt = cur.alternativeGroup !== undefined && cur.alternativeGroup.length > 0 && cur.alternativeGroup === peer.alternativeGroup;
      if (sameAlt || deltasConflict(state, cur.delta, peer.delta)) addConflictPair(oid, peer.id);
    }
  }

  const finalRecords: PublishedOfferRecord[] = publishedIds.map((id) => { const { status: _s, resolvedByOfferId: _r, ...rec } = nextOffers.get(id)!; return rec; });
  const journalEntry: JournalEntry = {
    kind: "publish_offers",
    offers: finalRecords,
    ...(publishedProposals.length > 0 ? { proposals: publishedProposals } : {}),
  };
  return {
    published: publishedIds.map((id) => nextOffers.get(id)!),
    publishedProposals,
    state: {
      ...state,
      offers: nextOffers,
      offerProposals: publishedProposals.length > 0 ? nextProposals : state.offerProposals,
      journal: [...state.journal, journalEntry],
      layerRevisions: advanceLayerRevisions(state.layerRevisions, ["offers"]),
      nextEntityCounter: counter,
    },
  };
}

function applyAcceptedOfferStatuses(offers: Map<OfferId, Offer>, acceptedIds: readonly OfferId[], primaryOfferId: OfferId): void {
  const acceptedSet = new Set<OfferId>(acceptedIds);
  const invalidatedSeeds: OfferId[] = [];
  for (const aid of acceptedIds) {
    const ao = offers.get(aid);
    if (ao) offers.set(aid, { ...ao, status: "accepted", resolvedByOfferId: primaryOfferId });
  }
  for (const aid of acceptedIds) {
    for (const cid of offers.get(aid)?.conflictsWith ?? []) {
      const peer = !acceptedSet.has(cid) ? offers.get(cid) : undefined;
      if (peer?.status === "pending") { offers.set(cid, { ...peer, status: "invalidated", resolvedByOfferId: primaryOfferId }); invalidatedSeeds.push(cid); }
    }
  }
  if (invalidatedSeeds.length > 0) cascadeInvalidations(offers, invalidatedSeeds, primaryOfferId);
}

const validationCodeToError = (code?: OfferValidationCode): KernelErrorCode =>
  code === "STALE_OFFER" || code === "SUPPRESSED_OFFER" || code === "BLOCKED_BY_DEPENDENCY" ||
  code === "CONFLICTING_OFFERS" || code === "PROTECTED_CLAMP" || code === "PROTECTED_KEEP"
    ? code
    : "INVALID_OPERATION";

export function applyAcceptOffersInState(
  state: KernelState,
  offerIds: readonly OfferId[],
  authorizations: readonly ChallengeAuthorization[] = [],
): { state: KernelState; txId: TxId; acceptedOfferIds: readonly OfferId[] } {
  if (offerIds.length === 0) throw new KernelError("INVALID_OPERATION", "acceptOffers requires at least one offer ID");
  const targetOfferIds = Array.from(new Set(offerIds));
  for (const oid of targetOfferIds) {
    const offer = state.offers.get(oid);
    if (offer === undefined) throw new KernelError("MISSING_ENTITY", `Missing offer ${oid}`);
    if (offer.status !== "pending") throw new KernelError("INVALID_OFFER_STATE", `Offer ${oid} is ${offer.status}`);
  }
  const resolved = resolveOfferBatch(state, targetOfferIds);
  if (!resolved.ok) throw new KernelError(validationCodeToError(resolved.code), resolved.message);
  const val = validateOffersInState(state, targetOfferIds, authorizations);
  if (!val.valid) throw new KernelError(validationCodeToError(val.code), val.message ?? "Offer batch rejected");

  const chain = resolved.chain;
  const primaryId = targetOfferIds[0]!;
  const { delta, context } = buildBatchContext(chain, primaryId, authorizations);
  const [createdSet, prereqSet] = [new Set<string>(), new Set<string>()];
  for (const step of chain) {
    for (const [k, r] of Object.entries(step.readStamp.entities)) if (r > 0 && !createdSet.has(k)) prereqSet.add(k);
    for (const op of step.delta.ops) {
      if ((op.kind === "upsert_beat" || op.kind === "upsert_unbeat" || op.kind === "upsert_sound" || op.kind === "upsert_span") && !activeEntityExists(state, op.id)) createdSet.add(op.id);
      else if (op.kind === "place_boundary") { createdSet.add(op.id); createdSet.add(op.leftSegmentId); createdSet.add(op.rightSegmentId); }
      else if (op.kind === "remove_boundary") createdSet.add(op.mergedSegmentId);
    }
  }
  let counter = state.nextEntityCounter;
  for (const cid of createdSet) counter = bumpEntityCounter(counter, cid);
  const acceptedOfferIds = chain.map((o) => o.id);
  const label = targetOfferIds.length === 1 ? `acceptOffer:${primaryId}` : `acceptOffers:${targetOfferIds.join(",")}`;
  const { state: committed, txId: tid, tx, noOp } = commitTransaction(state, label, delta, context, Array.from(prereqSet), Array.from(createdSet), counter);
  const nextOffers = new Map(committed.offers);
  applyAcceptedOfferStatuses(nextOffers, acceptedOfferIds, primaryId);
  const finalState: KernelState = noOp
    ? { ...committed, offers: nextOffers, trace: [...state.trace, tx], journal: [...state.journal, { kind: "tx", tx }], undoStack: [...state.undoStack, tid], redoStack: [], layerRevisions: advanceLayerRevisions(state.layerRevisions, ["offers"]), nextTxId: txId(tid + 1), nextEntityCounter: counter }
    : { ...committed, offers: nextOffers };
  return { state: finalState, txId: tid, acceptedOfferIds };
}

export function applyRejectOffersInState(state: KernelState, offerIds: readonly OfferId[]): KernelState {
  if (offerIds.length === 0) throw new KernelError("INVALID_OPERATION", "rejectOffers requires at least one offer ID");
  const uniqueIds = Array.from(new Set(offerIds));
  for (const oid of uniqueIds) {
    const offer = state.offers.get(oid);
    if (offer === undefined) throw new KernelError("MISSING_ENTITY", `Missing offer ${oid}`);
    if (offer.status !== "pending") throw new KernelError("INVALID_OFFER_STATE", `Offer ${oid} is ${offer.status}`);
  }
  const nextOffers = new Map(state.offers);
  const newRejections: RejectedSuppression[] = [];
  for (const oid of uniqueIds) {
    const offer = nextOffers.get(oid)!;
    nextOffers.set(oid, { ...offer, status: "rejected", resolvedByOfferId: oid });
    newRejections.push({ offerId: oid, readStamp: offer.readStamp, ops: offer.delta.ops });
  }
  cascadeInvalidations(nextOffers, uniqueIds, uniqueIds[0]!);
  return {
    ...state,
    offers: nextOffers,
    suppressedRejections: [...state.suppressedRejections, ...newRejections],
    journal: [...state.journal, { kind: "reject_offers", offerIds: uniqueIds }],
    layerRevisions: advanceLayerRevisions(state.layerRevisions, ["offers"]),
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

export function applyUnrejectOffersInState(seedState: KernelState, currentState: KernelState, offerIds: readonly OfferId[]): KernelState {
  if (offerIds.length === 0) throw new KernelError("INVALID_OPERATION", "unrejectOffers requires at least one offer ID");
  const uniqueIds = Array.from(new Set(offerIds));
  for (const oid of uniqueIds) {
    const offer = currentState.offers.get(oid);
    if (offer === undefined) throw new KernelError("MISSING_ENTITY", `Missing offer ${oid}`);
    if (offer.status !== "rejected") throw new KernelError("INVALID_OFFER_STATE", `Offer ${oid} is ${offer.status}`);
  }
  return replayWithRetractions(
    seedState,
    currentState,
    currentState.retractedTxIds,
    currentState.undoStack,
    currentState.redoStack,
    { kind: "unreject_offers", offerIds: uniqueIds },
  );
}

function replayWithRetractions(seedState: KernelState, currentState: KernelState, nextRetracted: ReadonlySet<TxId>, nextUndoStack: readonly TxId[], nextRedoStack: readonly TxId[], appendedEntry: JournalEntry): KernelState {
  let replay: KernelState = { ...seedState, nextRevision: seedState.nextRevision };
  const [nextOrphaned, offers, proposalsMap, rejections] = [new Set<TxId>(), new Map<OfferId, Offer>(), new Map<OfferProposalId, OfferProposal>(), [] as RejectedSuppression[]];
  const replayList = currentState.journal.length > 0 ? currentState.journal : currentState.trace.map((tx): JournalEntry => ({ kind: "tx", tx }));
  const cancelledRejections = computeCancelledRejections(
    appendedEntry.kind === "unreject_offers" ? [...replayList, appendedEntry] : replayList,
  );

  for (let idx = 0; idx < replayList.length; idx++) {
    const item = replayList[idx]!;
    if (item.kind === "publish_offers") {
      for (const rec of item.offers) {
        offers.set(rec.id, { ...rec, status: "pending" });
        for (const supId of rec.supersedes) if (offers.get(supId)?.status === "pending") offers.set(supId, { ...offers.get(supId)!, status: "superseded", resolvedByOfferId: rec.id });
        for (const cid of rec.conflictsWith) { const peer = offers.get(cid); if (peer && !peer.conflictsWith.includes(rec.id)) offers.set(cid, { ...peer, conflictsWith: [...peer.conflictsWith, rec.id] }); }
      }
      for (const prop of item.proposals ?? []) {
        proposalsMap.set(prop.id, prop);
        const resolverId = collectProposalLeafOffers(prop)[0];
        for (const supPropId of prop.supersedesProposals ?? []) {
          const oldProp = proposalsMap.get(supPropId);
          if (oldProp !== undefined) {
            for (const oldOid of collectProposalLeafOffers(oldProp)) {
              const prev = offers.get(oldOid);
              if (prev?.status === "pending") offers.set(oldOid, { ...prev, status: "superseded", ...(resolverId !== undefined ? { resolvedByOfferId: resolverId } : {}) });
            }
          }
        }
      }
    } else if (item.kind === "reject_offers") {
      const cancelledAtIdx = cancelledRejections.get(idx);
      const validIds: OfferId[] = [];
      for (const oid of item.offerIds) {
        if (cancelledAtIdx?.has(oid)) continue;
        const target = offers.get(oid);
        if (target) {
          offers.set(oid, { ...target, status: "rejected", resolvedByOfferId: oid });
          rejections.push({ offerId: oid, readStamp: target.readStamp, ops: target.delta.ops });
          validIds.push(oid);
        }
      }
      if (validIds.length > 0) cascadeInvalidations(offers, validIds, validIds[0]!);
    } else if (item.kind === "tx" && !nextRetracted.has(item.tx.txId)) {
      const tx = item.tx;
      const stepIds = tx.context.kind === "offer" ? (tx.context.steps?.map((s) => s.offerId) ?? [tx.context.offerId]) : [];
      if (!tx.prereqIds.every((pid) => activeEntityExists(replay, pid)) || !stepIds.every((oid) => !offers.has(oid) || offers.get(oid)?.status === "pending")) { nextOrphaned.add(tx.txId); continue; }
      try {
        replay = { ...applyDelta(replay, tx.delta, tx.context, tx.txId).state, trace: [...replay.trace, tx] };
        if (tx.context.kind === "offer") applyAcceptedOfferStatuses(offers, stepIds, tx.context.offerId);
      } catch { nextOrphaned.add(tx.txId); }
    }
  }
  if (currentState.journal.length === 0) for (const [oid, o] of currentState.offers) if (!offers.has(oid)) offers.set(oid, o);

  let monoRev = currentState.nextRevision as number;
  const harmonizeMap = <K extends string, V extends { readonly revision: Revision }>(prevM: ReadonlyMap<K, V>, nextM: ReadonlyMap<K, V>): ReadonlyMap<K, V> => {
    let diff = prevM.size !== nextM.size;
    const out = new Map<K, V>();
    for (const [k, v] of nextM) { const p = prevM.get(k); if (p !== undefined && semanticEqual(p, v)) out.set(k, p); else { diff = true; out.set(k, { ...v, revision: revision(monoRev++) }); } }
    return diff ? out : prevM;
  };
  const prevSegMap = new Map(currentState.segments.map((g) => [g.id, g]));
  let segDiff = currentState.segments.length !== replay.segments.length;
  const nextSegs = replay.segments.map((g, i) => {
    const p = prevSegMap.get(g.id);
    if (p !== undefined && semanticEqual(p, g)) { if (currentState.segments[i] !== p) segDiff = true; return p; }
    segDiff = true; return { ...g, revision: revision(monoRev++) };
  });
  const segments = segDiff ? nextSegs : currentState.segments;
  const [beats, unbeats, sounds] = [harmonizeMap(currentState.beats, replay.beats), harmonizeMap(currentState.unbeats, replay.unbeats), harmonizeMap(currentState.sounds, replay.sounds)];
  const [boundaries, spans] = [harmonizeMap(currentState.boundaries, replay.boundaries), harmonizeMap(currentState.spans, replay.spans)];

  let offersChanged = offers.size !== currentState.offers.size;
  const harmonizedOffers = new Map<OfferId, Offer>();
  for (const [oid, o] of offers) {
    const prevO = currentState.offers.get(oid);
    if (prevO && prevO.status === o.status && prevO.resolvedByOfferId === o.resolvedByOfferId && prevO.conflictsWith.length === o.conflictsWith.length) harmonizedOffers.set(oid, prevO);
    else { offersChanged = true; harmonizedOffers.set(oid, o); }
  }

  const dirtyLayers = new Set<LayerName>();
  if (sounds !== currentState.sounds) dirtyLayers.add("sounds");
  if (boundaries !== currentState.boundaries || segments !== currentState.segments || spans !== currentState.spans) dirtyLayers.add("segmentation");
  if (beats !== currentState.beats || unbeats !== currentState.unbeats) dirtyLayers.add("pulse");
  if (offersChanged) dirtyLayers.add("offers");

  return {
    ...currentState, beats, unbeats, sounds, boundaries, segments, spans,
    offers: offersChanged ? harmonizedOffers : currentState.offers,
    suppressedRejections: currentState.journal.length > 0 ? rejections : currentState.suppressedRejections,
    journal: [...currentState.journal, appendedEntry], retiredIds: replay.retiredIds,
    retractedTxIds: nextRetracted, orphanedTxIds: nextOrphaned, undoStack: nextUndoStack, redoStack: nextRedoStack,
    layerRevisions: advanceLayerRevisions(currentState.layerRevisions, dirtyLayers), nextRevision: revision(monoRev),
  };
}

export function retractTransactionInState(seedState: KernelState, currentState: KernelState, targetTxId: TxId, opts?: { readonly viaUndo?: boolean }): KernelState {
  if (!currentState.trace.some((t) => t.txId === targetTxId)) throw new KernelError("MISSING_ENTITY", `Unknown tx ${targetTxId}`);
  if (currentState.retractedTxIds.has(targetTxId)) throw new KernelError("INVALID_OPERATION", `Tx ${targetTxId} already retracted`);
  const viaUndo = opts?.viaUndo === true;
  return replayWithRetractions(seedState, currentState, new Set(currentState.retractedTxIds).add(targetTxId), currentState.undoStack.filter((id) => id !== targetTxId), viaUndo ? [...currentState.redoStack, targetTxId] : currentState.redoStack.filter((id) => id !== targetTxId), { kind: "retract", targetTxId, ...(viaUndo ? { viaUndo: true } : {}) });
}

export function unretractTransactionInState(seedState: KernelState, currentState: KernelState, targetTxId: TxId, opts?: { readonly viaRedo?: boolean }): KernelState {
  if (!currentState.trace.some((t) => t.txId === targetTxId)) throw new KernelError("MISSING_ENTITY", `Unknown tx ${targetTxId}`);
  if (!currentState.retractedTxIds.has(targetTxId)) throw new KernelError("INVALID_OPERATION", `Tx ${targetTxId} is not retracted`);
  const nextRetracted = new Set(currentState.retractedTxIds); nextRetracted.delete(targetTxId);
  const viaRedo = opts?.viaRedo === true;
  const nextUndo = currentState.undoStack.includes(targetTxId) ? currentState.undoStack : [...currentState.undoStack, targetTxId].sort((a, b) => a - b);
  return replayWithRetractions(seedState, currentState, nextRetracted, nextUndo, currentState.redoStack.filter((id) => id !== targetTxId), { kind: "unretract", targetTxId, ...(viaRedo ? { viaRedo: true } : {}) });
}

function computeEntityDiffs(before: KernelState, after: KernelState): readonly EntityDiff[] {
  const diffs: EntityDiff[] = [];
  for (const id of new Set<BeatId>([...before.beats.keys(), ...after.beats.keys()])) {
    const [b, a] = [before.beats.get(id) ?? null, after.beats.get(id) ?? null];
    if (b !== a) diffs.push({ kind: "beat", id, before: b, after: a });
  }
  for (const id of new Set<UnbeatId>([...before.unbeats.keys(), ...after.unbeats.keys()])) {
    const [b, a] = [before.unbeats.get(id) ?? null, after.unbeats.get(id) ?? null];
    if (b !== a) diffs.push({ kind: "unbeat", id, before: b, after: a });
  }
  for (const id of new Set<SoundId>([...before.sounds.keys(), ...after.sounds.keys()])) {
    const [b, a] = [before.sounds.get(id) ?? null, after.sounds.get(id) ?? null];
    if (b !== a) diffs.push({ kind: "sound", id, before: b, after: a });
  }
  for (const id of new Set<BoundaryId>([...before.boundaries.keys(), ...after.boundaries.keys()])) {
    const [b, a] = [before.boundaries.get(id) ?? null, after.boundaries.get(id) ?? null];
    if (b !== a) diffs.push({ kind: "boundary", id, before: b, after: a });
  }
  const [bSegs, aSegs] = [new Map(before.segments.map((g) => [g.id, g])), new Map(after.segments.map((g) => [g.id, g]))];
  for (const id of new Set<SegmentId>([...bSegs.keys(), ...aSegs.keys()])) {
    const [b, a] = [bSegs.get(id) ?? null, aSegs.get(id) ?? null];
    if (b !== a) diffs.push({ kind: "segment", id, before: b, after: a });
  }
  for (const id of new Set<SpanId>([...before.spans.keys(), ...after.spans.keys()])) {
    const [b, a] = [before.spans.get(id) ?? null, after.spans.get(id) ?? null];
    if (b !== a) diffs.push({ kind: "span", id, before: b, after: a });
  }
  return diffs;
}

function computeDiffScope(durationUs: Us, ops: readonly DeltaOp[], diffs: readonly EntityDiff[]): RangeUs {
  let [lo, hi] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  const mark = (start: number, end: number): void => {
    if (start < lo) lo = start;
    if (end > hi) hi = end;
  };
  const includeSegments = ops.some((op) => op.kind === "update_segment" || op.kind === "remove_boundary" || op.kind === "reset_entities");
  for (const d of diffs) {
    if (d.kind === "beat" || d.kind === "unbeat" || d.kind === "boundary") {
      if (d.before !== null) mark(d.before.atUs, d.before.atUs);
      if (d.after !== null) mark(d.after.atUs, d.after.atUs);
    } else if (d.kind === "sound" || d.kind === "span" || (d.kind === "segment" && includeSegments)) {
      if (d.before !== null) mark(d.before.startUs, d.before.endUs);
      if (d.after !== null) mark(d.after.startUs, d.after.endUs);
    }
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return rangeUs(0, durationUs);
  return rangeUs(Math.max(0, lo), Math.min(durationUs, hi));
}

export function extractRecentEdits(seedState: KernelState, state: KernelState, maxCount?: number): readonly RecentEdit[] {
  if (maxCount !== undefined && maxCount <= 0) return [];
  let cur: KernelState = { ...seedState, nextRevision: seedState.nextRevision };
  const publishedOffers = new Map<OfferId, PublishedOfferRecord>();
  const edits: RecentEdit[] = [];
  const entries = state.journal.length > 0 ? state.journal : state.trace.map((tx): JournalEntry => ({ kind: "tx", tx }));
  const cancelledRejections = computeCancelledRejections(entries);

  for (let idx = 0; idx < entries.length; idx++) {
    const entry = entries[idx]!;
    if (entry.kind === "publish_offers") {
      for (const rec of entry.offers) publishedOffers.set(rec.id, rec);
    } else if (entry.kind === "reject_offers") {
      const cancelledAtIdx = cancelledRejections.get(idx);
      const activeIds: OfferId[] = [];
      const rejectedOffers: Array<{ readonly id: OfferId; readonly scope: OfferScope; readonly delta: StateDelta }> = [];
      for (const oid of entry.offerIds) {
        if (cancelledAtIdx?.has(oid)) continue;
        activeIds.push(oid);
        const rec = publishedOffers.get(oid) ?? state.offers.get(oid);
        if (rec !== undefined) rejectedOffers.push({ id: rec.id, scope: rec.scope, delta: rec.delta });
      }
      if (activeIds.length > 0) edits.push({ kind: "reject_offers", offerIds: activeIds, rejectedOffers });
    } else if (entry.kind === "tx") {
      const tx = entry.tx;
      if (state.retractedTxIds.has(tx.txId) || state.orphanedTxIds.has(tx.txId)) continue;
      try {
        const { state: next } = applyDelta(cur, tx.delta, tx.context, tx.txId);
        const diffs = computeEntityDiffs(cur, next);
        const scope = computeDiffScope(cur.audio.durationUs, tx.delta.ops, diffs);
        if (tx.context.kind === "offer") {
          const acceptedOfferIds = tx.context.steps?.map((s) => s.offerId) ?? [tx.context.offerId];
          edits.push({ kind: "accept_offers", txId: tx.txId, acceptedOfferIds, scope, diffs });
        } else {
          edits.push({ kind: "user_tx", txId: tx.txId, label: tx.label, scope, diffs });
        }
        cur = { ...next, trace: [...cur.trace, tx] };
      } catch {
        // Skip orphaned/unreplayable tx
      }
    }
  }

  return maxCount !== undefined && edits.length > maxCount ? edits.slice(edits.length - maxCount) : edits;
}

export function applyJournalEntry(seedState: KernelState, state: KernelState, entry: JournalEntry): KernelState {
  if (entry.kind === "publish_offers") return applyPublishOffersRecords(state, entry.offers, entry.proposals).state;
  if (entry.kind === "reject_offers") return applyRejectOffersInState(state, entry.offerIds);
  if (entry.kind === "unreject_offers") return applyUnrejectOffersInState(seedState, state, entry.offerIds);
  if (entry.kind === "retract") return retractTransactionInState(seedState, state, entry.targetTxId, entry.viaUndo === true ? { viaUndo: true } : undefined);
  if (entry.kind === "unretract") return unretractTransactionInState(seedState, state, entry.targetTxId, entry.viaRedo === true ? { viaRedo: true } : undefined);
  const tx = entry.tx;
  let counter = bumpCounterForOps(state.nextEntityCounter, tx.delta.ops);
  for (const cid of tx.createdIds) counter = bumpEntityCounter(counter, cid);
  const { state: applied, dirtyLayers } = applyDelta(state, tx.delta, tx.context, tx.txId);
  const dirty = new Set(dirtyLayers);
  let nextOffers = applied.offers;
  if (tx.context.kind === "offer") {
    dirty.add("offers");
    const m = new Map(applied.offers);
    applyAcceptedOfferStatuses(m, tx.context.steps?.map((s) => s.offerId) ?? [tx.context.offerId], tx.context.offerId);
    nextOffers = m;
  }
  return { ...applied, offers: nextOffers, trace: [...state.trace, tx], journal: [...state.journal, entry], undoStack: [...state.undoStack, tx.txId], redoStack: [], layerRevisions: advanceLayerRevisions(state.layerRevisions, dirty), nextTxId: txId(Math.max(state.nextTxId, tx.txId + 1)), nextEntityCounter: counter };
}

export function foldKernelJournal(audio: AudioBinding, journal: readonly JournalEntry[], opts?: { readonly rootSegmentId?: SegmentId }): KernelState {
  const seed = createInitialKernelState(audio, opts);
  return journal.reduce((cur, entry) => applyJournalEntry(seed, cur, entry), seed);
}

export const normalizeOfferScope = (audio: AudioBinding, scope?: OfferScope): OfferScope =>
  scope ?? { kind: "song", range: { startUs: us(0), endUs: audio.durationUs } };
