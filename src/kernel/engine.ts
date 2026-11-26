import { advanceLayerRevisions, getEntityRevision, isOfferStale, isOfferSuppressed } from "../signals/store.ts";
import {
  type Beat, type BeatId, type Boundary, type BoundaryId, type ChallengeAuthorization, KernelError,
  type KernelState, type LayerName, type Offer, type OfferPreview, type OfferValidationResult,
  type Revision, type Segment, type SegmentId, type Sound, type SoundClass, type SoundClassId,
  type SoundFacet, type SoundId, type SoundVerdict, type Span, type SpanId, type StateDelta,
  type TraceTransaction, type TransitionOriginContext, type TxId, type Unbeat, type UnbeatId,
  type Us, revision, txId, us,
} from "../types/index.ts";
import { hasChallengeAuth, sameAnchors, verifyTransitionLaws } from "./laws.ts";

const LAYER_RANK: Record<LayerName, number> = { audio: 0, evidence: 1, sounds: 2, segmentation: 3, pulse: 4, views: 5 };
const IGNORED_REV_KEYS = new Set(["revision", "atRev", "createdAtRev", "priorRevision"]);

function semanticEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => semanticEqual(x, b[i]));
  }
  const [ao, bo] = [a as Record<string, unknown>, b as Record<string, unknown>];
  for (const k of new Set([...Object.keys(ao), ...Object.keys(bo)])) {
    if (!IGNORED_REV_KEYS.has(k) && !semanticEqual(ao[k], bo[k])) return false;
  }
  return true;
}

export function createInitialKernelState(): KernelState {
  const z = revision(0);
  return {
    audio: null, audioEpoch: 0, beats: new Map(), unbeats: new Map(), sounds: new Map(),
    soundClasses: new Map(), boundaries: new Map(), segments: new Map(), spans: new Map(),
    offers: new Map(), suppressedRejections: [], trace: [], retractedTxIds: new Set(),
    orphanedTxIds: new Set(), retiredIds: new Set(),
    layerRevisions: { audio: z, evidence: z, sounds: z, segmentation: z, pulse: z, views: z },
    nextRevision: revision(1), nextTxId: txId(1), nextEntityCounter: 1,
  };
}

export const activeEntityExists = (s: KernelState, id: string): boolean =>
  s.beats.has(id as BeatId) || s.unbeats.has(id as UnbeatId) || s.sounds.has(id as SoundId) ||
  s.soundClasses.has(id as SoundClassId) || s.boundaries.has(id as BoundaryId) ||
  s.segments.has(id as SegmentId) || s.spans.has(id as SpanId);

export function applyDelta(
  before: KernelState, delta: StateDelta, context: TransitionOriginContext, commitTxId: TxId,
): { state: KernelState; earliestDirty: LayerName | null } {
  let [audio, audioEpoch] = [before.audio, before.audioEpoch];
  let beats = before.beats;
  let unbeats = before.unbeats;
  let sounds = before.sounds;
  let soundClasses = before.soundClasses;
  let boundaries = before.boundaries;
  let segments = before.segments;
  let spans = before.spans;
  let retired = before.retiredIds;
  let nextRev = before.nextRevision as number;
  let dirty: LayerName | null = null;

  const mutBeats = () => (beats === before.beats ? (beats = new Map(before.beats)) : (beats as Map<BeatId, Beat>));
  const mutUnbeats = () => (unbeats === before.unbeats ? (unbeats = new Map(before.unbeats)) : (unbeats as Map<UnbeatId, Unbeat>));
  const mutSounds = () => (sounds === before.sounds ? (sounds = new Map(before.sounds)) : (sounds as Map<SoundId, Sound>));
  const mutClasses = () => (soundClasses === before.soundClasses ? (soundClasses = new Map(before.soundClasses)) : (soundClasses as Map<SoundClassId, SoundClass>));
  const mutBoundaries = () => (boundaries === before.boundaries ? (boundaries = new Map(before.boundaries)) : (boundaries as Map<BoundaryId, Boundary>));
  const mutSegments = () => (segments === before.segments ? (segments = new Map(before.segments)) : (segments as Map<SegmentId, Segment>));
  const mutSpans = () => (spans === before.spans ? (spans = new Map(before.spans)) : (spans as Map<SpanId, Span>));
  const mutRetired = () => (retired === before.retiredIds ? (retired = new Set(before.retiredIds)) : (retired as Set<string>));

  const mark = (l: LayerName): void => { dirty = dirty === null || LAYER_RANK[l] < LAYER_RANK[dirty] ? l : dirty; };
  const allocRev = (): Revision => revision(nextRev++);
  const clearOnly = (id: string, f?: SoundFacet): boolean =>
    context.kind === "offer" && hasChallengeAuth(context.challenges, context.authorizations, "clear_verdict", id, f) &&
    !hasChallengeAuth(context.challenges, context.authorizations, "confirm_replacement", id, f);
  const reopenAt = (lo: Us, hi: Us): void => {
    if (context.kind !== "user") return;
    for (const [sid, seg] of segments) {
      if (seg.approval !== undefined && seg.startUs <= hi && lo <= seg.endUs) {
        const { approval: _a, ...rest } = seg;
        mutSegments().set(sid, { ...rest, revision: allocRev() });
        mark("segmentation");
      }
    }
    for (const [spId, sp] of spans) {
      if (sp.policy === "keep" && sp.approval !== undefined && sp.startUs <= hi && lo <= sp.endUs) {
        const { approval: _a, ...rest } = sp;
        mutSpans().set(spId, { ...rest, revision: allocRev() });
        mark("segmentation");
      }
    }
  };

  for (const op of delta.ops) {
    switch (op.kind) {
      case "bind_audio":
      case "reset_entities": {
        const nextAudio = op.kind === "bind_audio" ? op.audio : audio;
        if (nextAudio === null) throw new KernelError("INVALID_OPERATION", "Audio must be bound before reset");
        for (const m of [beats, unbeats, sounds, soundClasses, boundaries, segments, spans]) for (const k of m.keys()) mutRetired().add(k);
        audio = nextAudio;
        if (op.kind === "bind_audio") audioEpoch += 1;
        [beats, unbeats, sounds, soundClasses, boundaries, spans] = [new Map(), new Map(), new Map(), new Map(), new Map(), new Map()];
        segments = new Map([[op.rootSegmentId, { id: op.rootSegmentId, startUs: us(0), endUs: nextAudio.durationUs, regime: "auto", kinematics: "unknown", revision: allocRev() }]]);
        mark(op.kind === "bind_audio" ? "audio" : "sounds");
        break;
      }
      case "upsert_beat": {
        const prev = beats.get(op.id);
        if (op.boundTo && !sounds.has(op.boundTo.soundId)) throw new KernelError("MISSING_ENTITY", `Missing sound ${op.boundTo.soundId}`);
        const bound = op.boundTo === null ? undefined : (op.boundTo ?? prev?.boundTo);
        const flags = op.flags ?? prev?.flags;
        const samePosBind = prev !== undefined && prev.atUs === op.atUs && prev.boundTo?.soundId === bound?.soundId && prev.boundTo?.anchorRole === bound?.anchorRole && prev.boundTo?.anchorAtUs === bound?.anchorAtUs;
        if (samePosBind && prev.origin === op.origin && op.verdictKind === undefined && prev.flags === flags) break;
        const r = allocRev();
        const verdict = op.verdictKind !== undefined ? { kind: op.verdictKind, txId: commitTxId, atRev: r } : (!samePosBind && prev?.verdict !== undefined && clearOnly(op.id) ? undefined : prev?.verdict);
        mutBeats().set(op.id, { id: op.id, atUs: op.atUs, origin: op.origin, revision: r, ...(verdict ? { verdict } : {}), ...(bound ? { boundTo: bound } : {}), ...(flags ? { flags } : {}) });
        if (prev && prev.atUs !== op.atUs) reopenAt(prev.atUs, prev.atUs);
        reopenAt(op.atUs, op.atUs); mark("pulse");
        break;
      }
      case "remove_beat": {
        const prev = beats.get(op.id);
        if (!prev) throw new KernelError("MISSING_ENTITY", `Missing beat ${op.id}`);
        mutBeats().delete(op.id); mutRetired().add(op.id); reopenAt(prev.atUs, prev.atUs); mark("pulse");
        break;
      }
      case "upsert_unbeat": {
        const prev = unbeats.get(op.id);
        const r = allocRev();
        const verdict = op.verdictKind !== undefined ? { kind: op.verdictKind, txId: commitTxId, atRev: r } : (prev?.verdict !== undefined && prev.atUs !== op.atUs && clearOnly(op.id) ? undefined : prev?.verdict);
        const pb = op.replacesBeatId !== undefined ? before.beats.get(op.replacesBeatId) : undefined;
        const replaces = prev?.replaces ?? (op.replacesBeatId !== undefined
          ? { beatId: op.replacesBeatId, creationTxId: before.trace.find((t) => t.createdIds.includes(op.replacesBeatId!))?.txId ?? commitTxId, priorRevision: pb?.revision ?? revision(1), atUs: pb?.atUs ?? op.atUs }
          : undefined);
        const excl = op.exclusionUs ?? prev?.exclusionUs;
        mutUnbeats().set(op.id, { id: op.id, atUs: op.atUs, origin: op.origin, revision: r, ...(verdict ? { verdict } : {}), ...(excl !== undefined ? { exclusionUs: excl } : {}), ...(replaces ? { replaces } : {}) });
        if (prev && prev.atUs !== op.atUs) reopenAt(prev.atUs, prev.atUs);
        reopenAt(op.atUs, op.atUs); mark("pulse");
        break;
      }
      case "remove_unbeat": {
        const prev = unbeats.get(op.id);
        if (!prev) throw new KernelError("MISSING_ENTITY", `Missing unbeat ${op.id}`);
        mutUnbeats().delete(op.id); mutRetired().add(op.id); reopenAt(prev.atUs, prev.atUs); mark("pulse");
        break;
      }
      case "upsert_sound": {
        const prev = sounds.get(op.id);
        const r = allocRev();
        const [chars, vg, cid] = [op.characteristics ?? prev?.characteristics, op.voiceGroupId ?? prev?.voiceGroupId, op.classId ?? prev?.classId];
        const verdicts: Partial<Record<SoundFacet, SoundVerdict>> = { ...(prev?.verdicts ?? {}) };
        if (prev?.verdicts) {
          for (const f of Object.keys(prev.verdicts) as SoundFacet[]) {
            const mod = f === "anchor" || f === "occurrence" ? op.startUs !== prev.startUs || !sameAnchors(op.anchors, prev.anchors) : f === "voice" ? vg !== prev.voiceGroupId || cid !== prev.classId : op.endUs !== prev.endUs || op.endKind !== prev.endKind;
            if (mod && op.confirmFacet !== f && clearOnly(op.id, f)) delete verdicts[f];
          }
        }
        if (op.confirmFacet !== undefined) verdicts[op.confirmFacet] = { facet: op.confirmFacet, kind: "placed", txId: commitTxId, atRev: r };
        const snd: Sound = {
          id: op.id, startUs: op.startUs, endUs: op.endUs, endKind: op.endKind, origin: op.origin, anchors: op.anchors, revision: r,
          ...(chars ? { characteristics: chars } : {}), ...(vg !== undefined ? { voiceGroupId: vg } : {}), ...(cid ? { classId: cid } : {}),
          ...(Object.keys(verdicts).length > 0 ? { verdicts } : {}),
        };
        mutSounds().set(op.id, snd);
        if (prev && (prev.startUs !== op.startUs || prev.endUs !== op.endUs)) reopenAt(prev.startUs, prev.endUs);
        reopenAt(op.startUs, op.endUs); mark("sounds");
        break;
      }
      case "remove_sound": {
        const prev = sounds.get(op.id);
        if (!prev) throw new KernelError("MISSING_ENTITY", `Missing sound ${op.id}`);
        mutSounds().delete(op.id); mutRetired().add(op.id);
        if (context.kind === "offer") {
          for (const b of beats.values()) {
            if (b.boundTo?.soundId === op.id && b.verdict !== undefined && clearOnly(b.id)) {
              const { verdict: _v, ...rest } = b;
              mutBeats().set(b.id, { ...rest, revision: allocRev() });
            }
          }
        }
        reopenAt(prev.startUs, prev.endUs); mark("sounds");
        break;
      }
      case "upsert_sound_class": {
        mutClasses().set(op.id, { id: op.id, origin: op.origin, revision: allocRev(), ...(op.label !== undefined ? { label: op.label } : {}) });
        mark("sounds");
        break;
      }
      case "place_boundary": {
        const host = Array.from(segments.values()).find((g) => g.startUs < op.atUs && op.atUs < g.endUs);
        if (!host) throw new KernelError("INVALID_PARTITION", `Boundary ${op.atUs} outside interior segment`);
        const [rBnd, rL, rR] = [allocRev(), allocRev(), allocRev()];
        const bnd: Boundary = { id: op.id, atUs: op.atUs, origin: op.origin, revision: rBnd, ...(op.verdictKind ? { verdict: { kind: op.verdictKind, txId: commitTxId, atRev: rBnd } } : {}) };
        mutBoundaries().set(op.id, bnd); mutSegments().delete(host.id); mutRetired().add(host.id);
        mutSegments().set(op.leftSegmentId, { id: op.leftSegmentId, startUs: host.startUs, endUs: op.atUs, regime: host.regime, kinematics: host.kinematics, revision: rL });
        mutSegments().set(op.rightSegmentId, { id: op.rightSegmentId, startUs: op.atUs, endUs: host.endUs, regime: host.regime, kinematics: host.kinematics, revision: rR });
        reopenAt(op.atUs, op.atUs); mark("segmentation");
        break;
      }
      case "move_boundary": {
        const bnd = boundaries.get(op.id);
        if (!bnd) throw new KernelError("MISSING_ENTITY", `Missing boundary ${op.id}`);
        if (bnd.atUs === op.atUs && (op.verdictKind === undefined || bnd.verdict?.kind === op.verdictKind)) break;
        const left = Array.from(segments.values()).find((g) => g.endUs === bnd.atUs);
        const right = Array.from(segments.values()).find((g) => g.startUs === bnd.atUs);
        if (!left || !right || op.atUs <= left.startUs || op.atUs >= right.endUs) throw new KernelError("INVALID_PARTITION", `Invalid boundary move ${op.id}`);
        const [rBnd, rL, rR] = [allocRev(), allocRev(), allocRev()];
        const { verdict: prevV, ...bndRest } = bnd;
        const verdict = op.verdictKind !== undefined ? { kind: op.verdictKind, txId: commitTxId, atRev: rBnd } : (bnd.atUs !== op.atUs && prevV !== undefined && clearOnly(op.id) ? undefined : prevV);
        mutBoundaries().set(op.id, { ...bndRest, atUs: op.atUs, revision: rBnd, ...(verdict ? { verdict } : {}) });
        const { approval: _la, ...lClean } = left;
        const { approval: _ra, ...rClean } = right;
        mutSegments().set(left.id, { ...(context.kind === "user" ? lClean : left), endUs: op.atUs, revision: rL });
        mutSegments().set(right.id, { ...(context.kind === "user" ? rClean : right), startUs: op.atUs, revision: rR });
        reopenAt(us(Math.min(bnd.atUs, op.atUs)), us(Math.max(bnd.atUs, op.atUs))); mark("segmentation");
        break;
      }
      case "remove_boundary": {
        const bnd = boundaries.get(op.id);
        const left = bnd ? Array.from(segments.values()).find((g) => g.endUs === bnd.atUs) : undefined;
        const right = bnd ? Array.from(segments.values()).find((g) => g.startUs === bnd.atUs) : undefined;
        if (!bnd || !left || !right) throw new KernelError("MISSING_ENTITY", `Cannot remove boundary ${op.id}`);
        mutBoundaries().delete(op.id); mutSegments().delete(left.id); mutSegments().delete(right.id);
        mutRetired().add(op.id); mutRetired().add(left.id); mutRetired().add(right.id);
        mutSegments().set(op.mergedSegmentId, { id: op.mergedSegmentId, startUs: left.startUs, endUs: right.endUs, regime: left.regime === right.regime ? left.regime : "auto", kinematics: left.kinematics === right.kinematics ? left.kinematics : "unknown", revision: allocRev() });
        reopenAt(bnd.atUs, bnd.atUs); mark("segmentation");
        break;
      }
      case "update_segment": {
        const seg = segments.get(op.id);
        if (!seg) throw new KernelError("MISSING_ENTITY", `Missing segment ${op.id}`);
        const approval = op.approval === null ? undefined : (op.approval ?? seg.approval);
        const { approval: _old, ...rest } = seg;
        mutSegments().set(op.id, { ...rest, regime: op.regime ?? seg.regime, kinematics: op.kinematics ?? seg.kinematics, revision: allocRev(), ...(approval ? { approval } : {}) });
        mark("segmentation");
        break;
      }
      case "upsert_span": {
        const prev = spans.get(op.id);
        const approval = op.approval === null ? undefined : (op.approval ?? prev?.approval);
        mutSpans().set(op.id, { id: op.id, startUs: op.startUs, endUs: op.endUs, policy: op.policy, revision: allocRev(), ...(approval ? { approval } : {}) });
        mark("segmentation");
        break;
      }
      case "remove_span": {
        if (!spans.has(op.id)) throw new KernelError("MISSING_ENTITY", `Missing span ${op.id}`);
        mutSpans().delete(op.id); mutRetired().add(op.id); mark("segmentation");
        break;
      }
      case "set_verdict": {
        const r = allocRev();
        const stamp = op.verdictKind !== null ? { kind: op.verdictKind, txId: commitTxId, atRev: r } : undefined;
        if (op.targetKind === "beat") {
          const b = beats.get(op.id as BeatId);
          if (!b) throw new KernelError("MISSING_ENTITY", `Missing beat ${op.id}`);
          const { verdict: _v, ...rest } = b;
          mutBeats().set(b.id, { ...rest, revision: r, ...(stamp ? { verdict: stamp } : {}) }); mark("pulse");
        } else if (op.targetKind === "unbeat") {
          const u = unbeats.get(op.id as UnbeatId);
          if (!u) throw new KernelError("MISSING_ENTITY", `Missing unbeat ${op.id}`);
          const { verdict: _v, ...rest } = u;
          mutUnbeats().set(u.id, { ...rest, revision: r, ...(stamp ? { verdict: stamp } : {}) }); mark("pulse");
        } else if (op.targetKind === "boundary") {
          const bnd = boundaries.get(op.id as BoundaryId);
          if (!bnd) throw new KernelError("MISSING_ENTITY", `Missing boundary ${op.id}`);
          const { verdict: _v, ...rest } = bnd;
          mutBoundaries().set(bnd.id, { ...rest, revision: r, ...(stamp ? { verdict: stamp } : {}) }); mark("segmentation");
        } else {
          const s = sounds.get(op.id as SoundId);
          if (!s) throw new KernelError("MISSING_ENTITY", `Missing sound ${op.id}`);
          const facet: SoundFacet = op.facet ?? "occurrence";
          const nextV: Partial<Record<SoundFacet, SoundVerdict>> = { ...(s.verdicts ?? {}) };
          if (op.verdictKind === null) delete nextV[facet];
          else nextV[facet] = { facet, kind: op.verdictKind, txId: commitTxId, atRev: r };
          const { verdicts: _old, ...rest } = s;
          mutSounds().set(s.id, { ...rest, revision: r, endKind: op.verdictKind !== null && facet === "span" && s.endKind === "estimated" ? "observed" : s.endKind, ...(Object.keys(nextV).length > 0 ? { verdicts: nextV } : {}) });
          mark("sounds");
        }
        break;
      }
    }
  }
  const candidate: KernelState = { ...before, audio, audioEpoch, beats, unbeats, sounds, soundClasses, boundaries, segments, spans, retiredIds: retired, nextRevision: revision(nextRev) };
  verifyTransitionLaws(before, candidate, context, delta.ops);
  return { state: candidate, earliestDirty: dirty };
}

export function commitTransaction(
  state: KernelState, label: string, delta: StateDelta, context: TransitionOriginContext,
  prereqIds: readonly string[], createdIds: readonly string[], nextEntityCounter: number,
): { state: KernelState; txId: TxId; noOp: boolean } {
  for (const pid of prereqIds) if (!activeEntityExists(state, pid)) throw new KernelError("MISSING_ENTITY", `Missing prerequisite '${pid}'`);
  const curTx = state.nextTxId;
  const { state: applied, earliestDirty } = applyDelta(state, delta, context, curTx);
  if (earliestDirty === null) return { state, txId: curTx, noOp: true };
  const layerRevisions = advanceLayerRevisions(state.layerRevisions, earliestDirty);
  if (delta.ops.some((o) => o.kind === "bind_audio")) {
    return { txId: curTx, noOp: false, state: { ...applied, offers: new Map(), suppressedRejections: [], trace: [], retractedTxIds: new Set(), orphanedTxIds: new Set(), layerRevisions, nextEntityCounter } };
  }
  return { txId: curTx, noOp: false, state: { ...applied, trace: [...state.trace, { txId: curTx, label, delta, context, prereqIds, createdIds }], layerRevisions, nextTxId: txId(curTx + 1), nextEntityCounter } };
}

export function validateOfferInState(state: KernelState, offer: Offer, authorizations: readonly ChallengeAuthorization[] = []): OfferValidationResult {
  if (isOfferStale(offer, state)) return { valid: false, stale: true, suppressed: false, code: "STALE_OFFER", message: "Stale offer" };
  if (isOfferSuppressed(offer.delta.ops, state)) return { valid: false, stale: false, suppressed: true, code: "SUPPRESSED_OFFER", message: "Suppressed offer" };
  try {
    applyDelta(state, offer.delta, { kind: "offer", offerId: offer.id, challenges: offer.challenges, authorizations }, state.nextTxId);
    return { valid: true, stale: false, suppressed: false };
  } catch (err) {
    const code = err instanceof KernelError && (err.code === "PROTECTED_VERIFIED" || err.code === "PROTECTED_KEEP") ? err.code : "INVALID_OFFER";
    return { valid: false, stale: false, suppressed: false, code, message: err instanceof Error ? err.message : String(err) };
  }
}

export function previewOfferInState(state: KernelState, offer: Offer, authorizations: readonly ChallengeAuthorization[] = []): OfferPreview {
  const validation = validateOfferInState(state, offer, authorizations);
  if (!validation.valid) {
    return { offerId: offer.id, validation, addedIds: [], updatedIds: [], removedIds: [], afterBeats: Array.from(state.beats.values()), afterUnbeats: Array.from(state.unbeats.values()), afterSounds: Array.from(state.sounds.values()), afterBoundaries: Array.from(state.boundaries.values()), afterSegments: Array.from(state.segments.values()) };
  }
  const { state: after } = applyDelta(state, offer.delta, { kind: "offer", offerId: offer.id, challenges: offer.challenges, authorizations }, state.nextTxId);
  const bIds = new Set<string>([...state.beats.keys(), ...state.unbeats.keys(), ...state.sounds.keys(), ...state.soundClasses.keys(), ...state.boundaries.keys(), ...state.segments.keys(), ...state.spans.keys()]);
  const aIds = new Set<string>([...after.beats.keys(), ...after.unbeats.keys(), ...after.sounds.keys(), ...after.soundClasses.keys(), ...after.boundaries.keys(), ...after.segments.keys(), ...after.spans.keys()]);
  return {
    offerId: offer.id, validation,
    addedIds: Array.from(aIds).filter((id) => !bIds.has(id)),
    updatedIds: Array.from(aIds).filter((id) => bIds.has(id) && getEntityRevision(after, id) !== getEntityRevision(state, id)),
    removedIds: Array.from(bIds).filter((id) => !aIds.has(id)),
    afterBeats: Array.from(after.beats.values()), afterUnbeats: Array.from(after.unbeats.values()),
    afterSounds: Array.from(after.sounds.values()), afterBoundaries: Array.from(after.boundaries.values()), afterSegments: Array.from(after.segments.values()),
  };
}

export function retractTransactionInState(seedState: KernelState, currentState: KernelState, targetTxId: TxId): KernelState {
  if (!currentState.trace.some((t) => t.txId === targetTxId)) throw new KernelError("MISSING_ENTITY", `Unknown tx ${targetTxId}`);
  if (currentState.retractedTxIds.has(targetTxId)) throw new KernelError("INVALID_OPERATION", `Tx ${targetTxId} already retracted`);
  const nextRetracted = new Set(currentState.retractedTxIds).add(targetTxId);
  const nextOrphaned = new Set<TxId>();
  let replay: KernelState = { ...seedState, nextRevision: seedState.nextRevision };

  for (const tx of currentState.trace) {
    if (nextRetracted.has(tx.txId)) continue;
    if (!tx.prereqIds.every((pid) => activeEntityExists(replay, pid))) { nextOrphaned.add(tx.txId); continue; }
    try { replay = { ...applyDelta(replay, tx.delta, tx.context, tx.txId).state, trace: [...replay.trace, tx] }; } catch { nextOrphaned.add(tx.txId); }
  }

  let monoRev = currentState.nextRevision as number;
  const harmonize = <K extends string, V extends { readonly revision: Revision }>(prevM: ReadonlyMap<K, V>, nextM: ReadonlyMap<K, V>): ReadonlyMap<K, V> => {
    const out = new Map<K, V>();
    for (const [k, v] of nextM) {
      const p = prevM.get(k);
      out.set(k, p !== undefined && semanticEqual(p, v) ? p : { ...v, revision: revision(monoRev++) });
    }
    return out;
  };

  const [beats, unbeats, sounds, soundClasses] = [harmonize(currentState.beats, replay.beats), harmonize(currentState.unbeats, replay.unbeats), harmonize(currentState.sounds, replay.sounds), harmonize(currentState.soundClasses, replay.soundClasses)];
  const [boundaries, segments, spans] = [harmonize(currentState.boundaries, replay.boundaries), harmonize(currentState.segments, replay.segments), harmonize(currentState.spans, replay.spans)];
  const everIds = new Set<string>([...currentState.retiredIds, ...currentState.beats.keys(), ...currentState.unbeats.keys(), ...currentState.sounds.keys(), ...currentState.soundClasses.keys(), ...currentState.boundaries.keys(), ...currentState.segments.keys(), ...currentState.spans.keys(), ...currentState.trace.flatMap((t) => t.createdIds)]);
  const activeNow = new Set<string>([...beats.keys(), ...unbeats.keys(), ...sounds.keys(), ...soundClasses.keys(), ...boundaries.keys(), ...segments.keys(), ...spans.keys()]);
  const retiredIds = new Set(Array.from(everIds).filter((id) => !activeNow.has(id)));

  const segChanged = boundaries.size !== currentState.boundaries.size || segments.size !== currentState.segments.size || spans.size !== currentState.spans.size ||
    Array.from(boundaries.entries()).some(([k, v]) => v.revision !== currentState.boundaries.get(k)?.revision) ||
    Array.from(segments.entries()).some(([k, v]) => v.revision !== currentState.segments.get(k)?.revision) ||
    Array.from(spans.entries()).some(([k, v]) => v.revision !== currentState.spans.get(k)?.revision);
  const sndChanged = sounds.size !== currentState.sounds.size || soundClasses.size !== currentState.soundClasses.size ||
    Array.from(sounds.entries()).some(([k, v]) => v.revision !== currentState.sounds.get(k)?.revision) ||
    Array.from(soundClasses.entries()).some(([k, v]) => v.revision !== currentState.soundClasses.get(k)?.revision);
  return {
    ...currentState, beats, unbeats, sounds, soundClasses, boundaries, segments, spans,
    retiredIds, retractedTxIds: nextRetracted, orphanedTxIds: nextOrphaned,
    layerRevisions: advanceLayerRevisions(currentState.layerRevisions, sndChanged ? "sounds" : segChanged ? "segmentation" : "pulse"),
    nextRevision: revision(monoRev),
  };
}
