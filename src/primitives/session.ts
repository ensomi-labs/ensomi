import {
  activeEntityExists, commitTransaction, createInitialKernelState,
  previewOfferInState, retractTransactionInState, validateOfferInState,
} from "../kernel/engine.ts";
import { DagScheduler, type SpecialistRegistry } from "../kernel/scheduler.ts";
import { ReactiveKernelStore, type TrackedReader, advanceLayerRevisions, isOfferSuppressed } from "../signals/store.ts";
import { createKernelViews } from "../signals/views.ts";
import {
  type ApprovalId, type AudioBinding, type BeatFlags, type BeatId, type BoundaryId,
  type ChallengeAuthorization, type DeltaOp, type EntityKind, KernelError, type Offer,
  type OfferChallenge, type OfferId, type Origin, type RangeUs, type ReadStamp, type SegmentId,
  type SegmentKinematics, type SegmentRegime, type SignalLane, type SignalTrigger, type SnapRole,
  type SoundAnchor, type SoundCharacteristics, type SoundClassId, type SoundEndKind,
  type SoundFacet, type SoundId, type SpanId, type StateDelta, type TxId, type UnbeatId,
  type Us, type VerdictKind, entityId, rangeUs, us,
} from "../types/index.ts";

export interface DraftPayload {
  readonly beats?: ReadonlyArray<{ readonly id?: BeatId; readonly atUs: Us; readonly origin?: Origin; readonly flags?: BeatFlags }>;
  readonly sounds?: ReadonlyArray<{ readonly id?: SoundId; readonly startUs: Us; readonly endUs: Us; readonly endKind?: SoundEndKind; readonly anchors?: readonly SoundAnchor[] }>;
  readonly boundaries?: ReadonlyArray<{ readonly id?: BoundaryId; readonly atUs: Us }>;
  readonly resetDocument?: boolean;
}

export interface PublishOfferInput {
  readonly id?: OfferId;
  readonly batchId: string;
  readonly alternativeGroup: string;
  readonly lane?: SignalLane;
  readonly delta: StateDelta;
  readonly challenges?: readonly OfferChallenge[];
  readonly readStamp: ReadStamp;
  readonly summary?: string;
}

export function createKernelSession(options?: { specialists?: SpecialistRegistry }) {
  const store = new ReactiveKernelStore(createInitialKernelState());
  let seedState = store.state;
  const triggers: SignalTrigger[] = [];
  const views = createKernelViews(store, (offer) => validateOfferInState(store.state, offer));
  const scheduler = new DagScheduler(options?.specialists ? { handlers: options.specialists } : undefined);

  const bumpCounter = (counter: number, raw: string): number => {
    const m = /^e(\d+)$/.exec(raw);
    return m !== null && Number(m[1]) >= counter ? Number(m[1]) + 1 : counter;
  };

  const allocId = <K extends EntityKind>(kind: K, explicit?: string) => {
    const cur = store.state.nextEntityCounter;
    if (explicit !== undefined) return { id: entityId(kind, explicit), nextCounter: bumpCounter(cur, explicit) };
    return { id: entityId(kind, `e${cur}`), nextCounter: cur + 1 };
  };

  const emitTrigger = (lane: SignalLane, scope: RangeUs, reason: string): SignalTrigger => {
    const trig: SignalTrigger = { lane, scope, reason };
    triggers.push(trig);
    return trig;
  };

  const commitUser = (label: string, ops: readonly DeltaOp[], prereqIds: readonly string[] = [], createdIds: readonly string[] = [], nextCounter = store.state.nextEntityCounter, allowResetProtected = false): TxId => {
    const { state: next, txId: tid } = commitTransaction(
      store.state, label, { ops },
      allowResetProtected ? { kind: "user", allowResetProtected: true } : { kind: "user" },
      prereqIds, createdIds, nextCounter,
    );
    store.commitState(next);
    return tid;
  };

  return {
    store,
    views,
    scheduler,
    triggers: triggers as readonly SignalTrigger[],
    getState: () => store.state,
    withReadTracking: <T>(fn: (reader: TrackedReader) => T) => store.withReadTracking(fn),

    bindAudio(audio: AudioBinding, opts?: { rootSegmentId?: SegmentId }): SignalTrigger {
      const root = allocId("segment", opts?.rootSegmentId);
      commitUser("bindAudio", [{ kind: "bind_audio", audio, rootSegmentId: root.id }], [], [root.id], root.nextCounter, true);
      seedState = store.state;
      scheduler.setAudioEpoch(store.state.audioEpoch, audio.audioHash);
      return emitTrigger("song_open", rangeUs(0, audio.durationUs), "bind_audio");
    },

    applyDraft(draft: DraftPayload): SignalTrigger {
      if (store.state.audio === null) throw new KernelError("INVALID_OPERATION", "Bind audio before applyDraft");
      let counter = store.state.nextEntityCounter;
      const take = <K extends EntityKind>(k: K, exp?: string) => {
        if (exp !== undefined) { counter = bumpCounter(counter, exp); return entityId(k, exp); }
        return entityId(k, `e${counter++}`);
      };
      const rootId = take("segment");
      const ops: DeltaOp[] = [{ kind: "reset_entities", rootSegmentId: rootId }];
      const created: string[] = [rootId];
      for (const s of draft.sounds ?? []) {
        const sid = take("sound", s.id);
        created.push(sid);
        ops.push({ kind: "upsert_sound", id: sid, startUs: s.startUs, endUs: s.endUs, endKind: s.endKind ?? "estimated", origin: "import", anchors: s.anchors ?? [{ role: "transient_attack", atUs: s.startUs }] });
      }
      for (const bnd of [...(draft.boundaries ?? [])].sort((a, b) => a.atUs - b.atUs)) {
        const [bid, lId, rId] = [take("boundary", bnd.id), take("segment"), take("segment")];
        created.push(bid, lId, rId);
        ops.push({ kind: "place_boundary", id: bid, atUs: bnd.atUs, origin: "import", leftSegmentId: lId, rightSegmentId: rId });
      }
      for (const b of draft.beats ?? []) {
        const bid = take("beat", b.id);
        created.push(bid);
        ops.push({ kind: "upsert_beat", id: bid, atUs: b.atUs, origin: b.origin ?? "import", ...(b.flags !== undefined ? { flags: b.flags } : {}) });
      }
      commitUser("applyDraft", ops, [], created, counter, draft.resetDocument === true);
      return emitTrigger("heavy_recompute", rangeUs(0, store.state.audio.durationUs), "apply_draft");
    },

    placeBeat(params: { id?: BeatId; atUs: Us; origin?: Origin; verdictKind?: VerdictKind; flags?: BeatFlags }) {
      const { id, nextCounter } = allocId("beat", params.id);
      const tid = commitUser("placeBeat", [{ kind: "upsert_beat", id, atUs: params.atUs, origin: params.origin ?? "user", verdictKind: params.verdictKind ?? "placed", ...(params.flags !== undefined ? { flags: params.flags } : {}) }], [], [id], nextCounter);
      return { id, txId: tid, trigger: emitTrigger("micro_assist", rangeUs(params.atUs, params.atUs), "place_beat") };
    },

    placeUnbeat(params: { id?: UnbeatId; atUs: Us; exclusionUs?: Us; verdictKind?: VerdictKind }) {
      const ops: DeltaOp[] = [];
      for (const b of store.state.beats.values()) {
        if (b.atUs === params.atUs) {
          if (b.verdict !== undefined) throw new KernelError("PROTECTED_VERIFIED", `placeUnbeat refuses verified beat ${b.id}`);
          ops.push({ kind: "remove_beat", id: b.id });
        }
      }
      const { id, nextCounter } = allocId("unbeat", params.id);
      ops.push({ kind: "upsert_unbeat", id, atUs: params.atUs, origin: "user", verdictKind: params.verdictKind ?? "placed", ...(params.exclusionUs !== undefined ? { exclusionUs: params.exclusionUs } : {}) });
      const tid = commitUser("placeUnbeat", ops, [], [id], nextCounter);
      return { id, txId: tid, trigger: emitTrigger("heavy_recompute", rangeUs(params.atUs, params.atUs), "place_unbeat") };
    },

    placeSound(params: { id?: SoundId; startUs: Us; endUs: Us; endKind?: SoundEndKind; anchors?: readonly SoundAnchor[]; characteristics?: SoundCharacteristics; voiceGroupId?: string; classId?: SoundClassId; confirmAnchor?: boolean }) {
      const { id, nextCounter } = allocId("sound", params.id);
      const tid = commitUser("placeSound", [{
        kind: "upsert_sound", id, startUs: params.startUs, endUs: params.endUs, endKind: params.endKind ?? "estimated", origin: "user",
        anchors: params.anchors ?? [{ role: "transient_attack", atUs: params.startUs }],
        ...(params.characteristics !== undefined ? { characteristics: params.characteristics } : {}),
        ...(params.voiceGroupId !== undefined ? { voiceGroupId: params.voiceGroupId } : {}),
        ...(params.classId !== undefined ? { classId: params.classId } : {}),
        ...(params.confirmAnchor !== false ? { confirmFacet: "anchor" } : {}),
      }], [], [id], nextCounter);
      return { id, txId: tid, trigger: emitTrigger("micro_assist", rangeUs(params.startUs, params.endUs), "place_sound") };
    },

    placeSoundClass(params: { id?: SoundClassId; label?: string }) {
      const { id, nextCounter } = allocId("sound_class", params.id);
      return { id, txId: commitUser("placeSoundClass", [{ kind: "upsert_sound_class", id, origin: "user", ...(params.label !== undefined ? { label: params.label } : {}) }], [], [id], nextCounter) };
    },

    placeBoundary(params: { id?: BoundaryId; atUs: Us; leftSegmentId?: SegmentId; rightSegmentId?: SegmentId; verdictKind?: VerdictKind }) {
      let counter = store.state.nextEntityCounter;
      const take = <K extends "boundary" | "segment">(k: K, exp?: string) => exp !== undefined ? ((counter = bumpCounter(counter, exp)), entityId(k, exp)) : entityId(k, `e${counter++}`);
      const [id, leftSegmentId, rightSegmentId] = [take("boundary", params.id), take("segment", params.leftSegmentId), take("segment", params.rightSegmentId)];
      const tid = commitUser("placeBoundary", [{ kind: "place_boundary", id, atUs: params.atUs, origin: "user", verdictKind: params.verdictKind ?? "placed", leftSegmentId, rightSegmentId }], [], [id, leftSegmentId, rightSegmentId], counter);
      return { id, leftSegmentId, rightSegmentId, txId: tid, trigger: emitTrigger("heavy_recompute", rangeUs(params.atUs, params.atUs), "place_boundary") };
    },

    move(
      target:
        | { readonly kind: "beat"; readonly id: BeatId; readonly atUs: Us }
        | { readonly kind: "unbeat"; readonly id: UnbeatId; readonly atUs: Us }
        | { readonly kind: "boundary"; readonly id: BoundaryId; readonly atUs: Us }
        | { readonly kind: "sound"; readonly id: SoundId; readonly startUs: Us; readonly endUs: Us },
    ): { txId: TxId; changed: boolean; trigger?: SignalTrigger } {
      const st = store.state;
      const maxDur = st.audio?.durationUs;
      const clamp = (v: Us): Us => (maxDur !== undefined && v > maxDur ? maxDur : v);
      if (target.kind === "beat") {
        const b = st.beats.get(target.id);
        if (b === undefined) throw new KernelError("MISSING_ENTITY", `Missing beat ${target.id}`);
        const c = clamp(target.atUs);
        if (c === b.atUs) return { txId: st.nextTxId, changed: false };
        return { txId: commitUser("moveBeat", [{ kind: "upsert_beat", id: b.id, atUs: c, origin: "user", verdictKind: "adjusted" }], [b.id]), changed: true, trigger: emitTrigger("micro_assist", rangeUs(Math.min(b.atUs, c), Math.max(b.atUs, c)), "move_beat") };
      }
      if (target.kind === "unbeat") {
        const u = st.unbeats.get(target.id);
        if (u === undefined) throw new KernelError("MISSING_ENTITY", `Missing unbeat ${target.id}`);
        const c = clamp(target.atUs);
        if (c === u.atUs) return { txId: st.nextTxId, changed: false };
        return { txId: commitUser("moveUnbeat", [{ kind: "upsert_unbeat", id: u.id, atUs: c, origin: "user", verdictKind: "adjusted" }], [u.id]), changed: true, trigger: emitTrigger("heavy_recompute", rangeUs(Math.min(u.atUs, c), Math.max(u.atUs, c)), "move_unbeat") };
      }
      if (target.kind === "boundary") {
        const bnd = st.boundaries.get(target.id);
        if (bnd === undefined) throw new KernelError("MISSING_ENTITY", `Missing boundary ${target.id}`);
        if (target.atUs === bnd.atUs) return { txId: st.nextTxId, changed: false };
        return { txId: commitUser("moveBoundary", [{ kind: "move_boundary", id: bnd.id, atUs: target.atUs, verdictKind: "adjusted" }], [bnd.id]), changed: true, trigger: emitTrigger("heavy_recompute", rangeUs(Math.min(bnd.atUs, target.atUs), Math.max(bnd.atUs, target.atUs)), "move_boundary") };
      }
      const s = st.sounds.get(target.id);
      if (s === undefined) throw new KernelError("MISSING_ENTITY", `Missing sound ${target.id}`);
      const [sc, ec] = [clamp(target.startUs), clamp(target.endUs)];
      if (sc === s.startUs && ec === s.endUs) return { txId: st.nextTxId, changed: false };
      const ds = sc - s.startUs;
      const anchors = s.anchors.map((a) => ({ ...a, atUs: us(Math.min(ec, Math.max(sc, a.atUs + ds))) }));
      return { txId: commitUser("moveSound", [{ kind: "upsert_sound", id: s.id, startUs: sc, endUs: ec, endKind: s.endKind, origin: "user", anchors }], [s.id]), changed: true, trigger: emitTrigger("micro_assist", rangeUs(sc, ec), "move_sound") };
    },

    snapBeat(params: { beatId: BeatId; soundId: SoundId; anchorRole?: SnapRole; anchorAtUs?: Us }) {
      const b = store.state.beats.get(params.beatId);
      const s = store.state.sounds.get(params.soundId);
      if (b === undefined || s === undefined) throw new KernelError("MISSING_ENTITY", "Missing beat or sound for snapBeat");
      const role: SnapRole = params.anchorRole ?? s.anchors[0]?.role ?? "transient_attack";
      const anchorAtUs = params.anchorAtUs ?? s.anchors.find((a) => a.role === role)?.atUs ?? s.startUs;
      const tid = commitUser("snapBeat", [{ kind: "upsert_beat", id: b.id, atUs: anchorAtUs, origin: "user", verdictKind: "adjusted", boundTo: { soundId: s.id, anchorRole: role, anchorAtUs } }], [b.id, s.id]);
      return { txId: tid, trigger: emitTrigger("micro_assist", rangeUs(anchorAtUs, anchorAtUs), "snap_beat") };
    },

    shiftBeats(params: { range: RangeUs; deltaUs: number; includeVerified?: boolean }) {
      const ops: DeltaOp[] = [];
      const shiftedIds: BeatId[] = [];
      for (const b of store.state.beats.values()) {
        if (b.atUs < params.range.startUs || b.atUs > params.range.endUs) continue;
        if (b.verdict !== undefined && params.includeVerified !== true) continue;
        shiftedIds.push(b.id);
        ops.push({ kind: "upsert_beat", id: b.id, atUs: us(b.atUs + params.deltaUs), origin: b.origin, ...(b.verdict !== undefined ? { verdictKind: "adjusted" } : {}) });
      }
      if (ops.length === 0 || params.deltaUs === 0) return { txId: store.state.nextTxId, shiftedIds: [] as readonly BeatId[], trigger: emitTrigger("micro_assist", params.range, "shift_beats_noop") };
      return { txId: commitUser("shiftBeats", ops, shiftedIds), shiftedIds: shiftedIds as readonly BeatId[], trigger: emitTrigger("heavy_recompute", params.range, "shift_beats") };
    },

    confirm(target: { readonly kind: "beat" | "unbeat" | "boundary"; readonly id: string } | { readonly kind: "sound"; readonly id: SoundId; readonly facet: SoundFacet }) {
      return { txId: commitUser("confirm", [{ kind: "set_verdict", targetKind: target.kind, id: target.id, verdictKind: "confirmed", ...(target.kind === "sound" ? { facet: target.facet } : {}) }], [target.id]) };
    },

    clearVerdict(target: { readonly kind: "beat" | "unbeat" | "boundary"; readonly id: string } | { readonly kind: "sound"; readonly id: SoundId; readonly facet: SoundFacet }) {
      return { txId: commitUser("clearVerdict", [{ kind: "set_verdict", targetKind: target.kind, id: target.id, verdictKind: null, ...(target.kind === "sound" ? { facet: target.facet } : {}) }], [target.id]) };
    },

    beatToUnbeat(params: { beatId: BeatId; unbeatId?: UnbeatId; exclusionUs?: Us; verdictKind?: VerdictKind }) {
      const b = store.state.beats.get(params.beatId);
      if (b === undefined) throw new KernelError("MISSING_ENTITY", `Missing beat ${params.beatId}`);
      const { id: unbeatId, nextCounter } = allocId("unbeat", params.unbeatId);
      const tid = commitUser("beatToUnbeat", [{ kind: "remove_beat", id: b.id }, { kind: "upsert_unbeat", id: unbeatId, atUs: b.atUs, origin: "user", verdictKind: params.verdictKind ?? "confirmed", replacesBeatId: b.id, ...(params.exclusionUs !== undefined ? { exclusionUs: params.exclusionUs } : {}) }], [b.id], [unbeatId], nextCounter);
      return { unbeatId, txId: tid, trigger: emitTrigger("heavy_recompute", rangeUs(b.atUs, b.atUs), "beat_to_unbeat") };
    },

    keep<T extends { readonly kind: "segment"; readonly segmentId: SegmentId; readonly approvalId?: ApprovalId } | { readonly kind: "span"; readonly id?: SpanId; readonly startUs: Us; readonly endUs: Us; readonly approvalId?: ApprovalId }>(target: T): { txId: TxId; id: T extends { readonly kind: "segment" } ? SegmentId : SpanId } {
      const st = store.state;
      const approval = { id: target.approvalId ?? entityId("approval", `app_${st.nextTxId}`), txId: st.nextTxId, createdAtRev: st.nextRevision };
      if (target.kind === "segment") {
        return { txId: commitUser("keepSegment", [{ kind: "update_segment", id: target.segmentId, approval }], [target.segmentId]), id: target.segmentId } as { txId: TxId; id: T extends { readonly kind: "segment" } ? SegmentId : SpanId };
      }
      const { id: spanId, nextCounter } = allocId("span", target.id);
      const exists = st.spans.has(spanId);
      return { txId: commitUser("keepSpan", [{ kind: "upsert_span", id: spanId, startUs: target.startUs, endUs: target.endUs, policy: "keep", approval }], exists ? [spanId] : [], exists ? [] : [spanId], nextCounter), id: spanId } as { txId: TxId; id: T extends { readonly kind: "segment" } ? SegmentId : SpanId };
    },

    free(target: { readonly kind: "segment"; readonly segmentId: SegmentId; readonly setFreeRegime?: boolean } | { readonly kind: "span"; readonly spanId: SpanId }) {
      if (target.kind === "segment") {
        return { txId: commitUser("freeSegment", [{ kind: "update_segment", id: target.segmentId, approval: null, ...(target.setFreeRegime === true ? { regime: "free" } : {}) }], [target.segmentId]) };
      }
      const sp = store.state.spans.get(target.spanId);
      if (sp === undefined) throw new KernelError("MISSING_ENTITY", `Missing span ${target.spanId}`);
      return { txId: commitUser("freeSpan", [{ kind: "upsert_span", id: sp.id, startUs: sp.startUs, endUs: sp.endUs, policy: "free", approval: null }], [sp.id]) };
    },

    setRegime(params: { segmentId: SegmentId; regime: SegmentRegime; kinematics?: SegmentKinematics }) {
      const seg = store.state.segments.get(params.segmentId);
      if (seg === undefined) throw new KernelError("MISSING_ENTITY", `Missing segment ${params.segmentId}`);
      const tid = commitUser("setRegime", [{ kind: "update_segment", id: seg.id, regime: params.regime, ...(params.kinematics !== undefined ? { kinematics: params.kinematics } : {}) }], [seg.id]);
      return { txId: tid, trigger: emitTrigger("heavy_recompute", rangeUs(seg.startUs, seg.endUs), "set_regime") };
    },

    commitCustomUserDelta(params: { label: string; delta: StateDelta; prereqIds?: readonly string[]; createdIds?: readonly string[] }) {
      let counter = store.state.nextEntityCounter;
      for (const cid of params.createdIds ?? []) counter = bumpCounter(counter, cid);
      return { txId: commitUser(params.label, params.delta.ops, params.prereqIds ?? [], params.createdIds ?? [], counter) };
    },

    publishOffers(inputs: readonly PublishOfferInput[]): readonly Offer[] {
      const st = store.state;
      let counter = st.nextEntityCounter;
      const nextOffers = new Map(st.offers);
      const published: Offer[] = [];
      for (const inp of inputs) {
        const oid = inp.id !== undefined ? ((counter = bumpCounter(counter, inp.id)), inp.id) : entityId("offer", `e${counter++}`);
        for (const op of inp.delta.ops) {
          if ("id" in op && typeof op.id === "string") counter = bumpCounter(counter, op.id);
          if (op.kind === "place_boundary") {
            counter = bumpCounter(counter, op.leftSegmentId);
            counter = bumpCounter(counter, op.rightSegmentId);
          } else if (op.kind === "remove_boundary") {
            counter = bumpCounter(counter, op.mergedSegmentId);
          }
        }
        if (isOfferSuppressed(inp.delta.ops, st)) continue;
        const offer: Offer = {
          id: oid, batchId: inp.batchId, alternativeGroup: inp.alternativeGroup, lane: inp.lane ?? "heavy_recompute",
          delta: inp.delta, challenges: inp.challenges ?? [], readStamp: inp.readStamp, status: "pending",
          ...(inp.summary !== undefined ? { summary: inp.summary } : {}),
        };
        nextOffers.set(oid, offer);
        published.push(offer);
      }
      if (published.length > 0) {
        store.commitState({ ...st, offers: nextOffers, layerRevisions: advanceLayerRevisions(st.layerRevisions, "views"), nextEntityCounter: counter });
      }
      return published;
    },

    validateOffer(offerId: OfferId, authorizations: readonly ChallengeAuthorization[] = []) {
      const offer = store.state.offers.get(offerId);
      return offer === undefined
        ? { valid: false, stale: false, suppressed: false, code: "INVALID_OFFER" as const, message: "Unknown offer" }
        : validateOfferInState(store.state, offer, authorizations);
    },

    previewOffer(offerId: OfferId, authorizations: readonly ChallengeAuthorization[] = []) {
      const offer = store.state.offers.get(offerId);
      if (offer === undefined) throw new KernelError("MISSING_ENTITY", `Missing offer ${offerId}`);
      return previewOfferInState(store.state, offer, authorizations);
    },

    acceptOffer(offerId: OfferId, authorizations: readonly ChallengeAuthorization[] = []) {
      const st = store.state;
      const offer = st.offers.get(offerId);
      if (offer === undefined) throw new KernelError("MISSING_ENTITY", `Missing offer ${offerId}`);
      if (offer.status !== "pending") throw new KernelError("INVALID_OFFER_STATE", `Offer ${offerId} is ${offer.status}`);
      const val = validateOfferInState(st, offer, authorizations);
      if (!val.valid) {
        const code = val.code === "STALE_OFFER" || val.code === "SUPPRESSED_OFFER" || val.code === "PROTECTED_VERIFIED" || val.code === "PROTECTED_KEEP" ? val.code : "INVALID_OPERATION";
        throw new KernelError(code, val.message ?? "Offer rejected");
      }
      const createdSet = new Set<string>();
      for (const op of offer.delta.ops) {
        if ((op.kind === "upsert_beat" || op.kind === "upsert_unbeat" || op.kind === "upsert_sound" || op.kind === "upsert_sound_class" || op.kind === "upsert_span") && !activeEntityExists(st, op.id)) createdSet.add(op.id);
        else if (op.kind === "place_boundary") { createdSet.add(op.id); createdSet.add(op.leftSegmentId); createdSet.add(op.rightSegmentId); }
        else if (op.kind === "remove_boundary") createdSet.add(op.mergedSegmentId);
      }
      const created = Array.from(createdSet);
      let counter = st.nextEntityCounter;
      for (const cid of created) counter = bumpCounter(counter, cid);
      const prereqs = Object.entries(offer.readStamp.entities).filter(([, r]) => r > 0).map(([k]) => k);
      const { state: committed, txId: tid } = commitTransaction(
        st, `acceptOffer:${offerId}`, offer.delta,
        { kind: "offer", offerId, challenges: offer.challenges, authorizations },
        prereqs, created, counter,
      );
      const nextOffers = new Map(committed.offers);
      for (const [oid, cand] of nextOffers) {
        if (oid === offerId) nextOffers.set(oid, { ...cand, status: "accepted" });
        else if (cand.status === "pending" && cand.alternativeGroup === offer.alternativeGroup) nextOffers.set(oid, { ...cand, status: "superseded" });
      }
      store.commitState({ ...committed, offers: nextOffers });
      return { txId: tid };
    },

    rejectOffer(offerId: OfferId): void {
      const st = store.state;
      const offer = st.offers.get(offerId);
      if (offer === undefined) throw new KernelError("MISSING_ENTITY", `Missing offer ${offerId}`);
      if (offer.status !== "pending") throw new KernelError("INVALID_OFFER_STATE", `Offer ${offerId} is ${offer.status}`);
      const nextOffers = new Map(st.offers).set(offerId, { ...offer, status: "rejected" });
      store.commitState({
        ...st, offers: nextOffers,
        suppressedRejections: [...st.suppressedRejections, { offerId, readStamp: offer.readStamp, ops: offer.delta.ops }],
        layerRevisions: advanceLayerRevisions(st.layerRevisions, "views"),
      });
    },

    retract(targetTxId: TxId): void {
      store.commitState(retractTransactionInState(seedState, store.state, targetTxId));
    },
  };
}

export type KernelSession = ReturnType<typeof createKernelSession>;
