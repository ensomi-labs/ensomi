import {
  applyAcceptOfferInState, applyPublishOffersRecords, applyRejectOfferInState, bumpCounterForOps, bumpEntityCounter,
  commitTransaction, createInitialKernelState, foldKernelJournal, normalizeOfferScope, previewOfferInState,
  retractTransactionInState, unretractTransactionInState, validateOfferInState,
} from "../kernel/engine.ts";
import { DagScheduler, type SnapCandidate, type SpecialistRegistry } from "../kernel/scheduler.ts";
import { createConstraintsSignal } from "../signals/constraints.ts";
import { createOfferSignals } from "../signals/offers.ts";
import { ReactiveKernelStore, type TrackedReader, findSegment, isOfferSuppressed } from "../signals/store.ts";
import {
  type ApprovalId, type AudioBinding, type BeatFlags, type BeatId, type BoundaryId, type ChallengeAuthorization,
  type ConstraintIntent, type DeltaOp, type EntityKind, type JournalEntry, KernelError, type Offer,
  type OfferChallenge, type OfferId, type OfferScope, type ProvenanceKind, type PublishedOfferRecord,
  type RangeUs, type ReadStamp, type SegmentId, type SegmentKinematics, type SegmentRegime, type SignalLane,
  type SignalTrigger, type SnapRole, type SoundAnchor, type SoundCharacteristics, type SoundClassId,
  type SoundEndKind, type SoundFacet, type SoundId, type SpanId, type StateDelta, type TxId, type UnbeatId,
  type Us, entityId, rangeUs, us,
} from "../types/index.ts";

export interface DraftPayload {
  readonly beats?: ReadonlyArray<{ readonly id?: BeatId; readonly atUs: Us; readonly provenanceKind?: ProvenanceKind; readonly flags?: BeatFlags }>;
  readonly sounds?: ReadonlyArray<{ readonly id?: SoundId; readonly startUs: Us; readonly endUs: Us; readonly endKind?: SoundEndKind; readonly anchors?: readonly SoundAnchor[] }>;
  readonly boundaries?: ReadonlyArray<{ readonly id?: BoundaryId; readonly atUs: Us }>;
  readonly resetDocument?: boolean;
}
export interface PublishOfferInput {
  readonly id?: OfferId; readonly batchId?: string; readonly scope?: OfferScope; readonly lane?: SignalLane;
  readonly delta: StateDelta; readonly readStamp: ReadStamp; readonly dependsOn?: readonly OfferId[];
  readonly conflictsWith?: readonly OfferId[]; readonly alternativeGroup?: string;
  readonly supersedes?: readonly OfferId[]; readonly supersedeSameScope?: boolean;
  readonly challenges?: readonly OfferChallenge[]; readonly summary?: string;
}
export type SnapBeatInput =
  | { readonly beatId: BeatId; readonly soundId: SoundId; readonly anchorRole?: SnapRole; readonly anchorAtUs?: Us; readonly intent?: ConstraintIntent | null }
  | { readonly beatId: BeatId; readonly candidate: SnapCandidate & { readonly soundId?: SoundId; readonly spanEndUs?: Us }; readonly intent?: ConstraintIntent | null };
export interface KernelSessionOptions { readonly audio: AudioBinding; readonly rootSegmentId?: SegmentId; readonly journal?: readonly JournalEntry[]; readonly specialists?: SpecialistRegistry }
export type IntentTarget = { readonly kind: "beat" | "unbeat" | "boundary"; readonly id: string } | { readonly kind: "sound"; readonly id: SoundId; readonly facet: SoundFacet };

const idArg = <T extends string>(v: T | { readonly id: T }): T => (typeof v === "string" ? v : v.id);

export function createKernelSession(options: KernelSessionOptions) {
  const seedOpts = options.rootSegmentId !== undefined ? { rootSegmentId: options.rootSegmentId } : undefined;
  const seedState = createInitialKernelState(options.audio, seedOpts);
  const store = new ReactiveKernelStore(options.journal !== undefined && options.journal.length > 0 ? foldKernelJournal(options.audio, options.journal, seedOpts) : seedState);
  const triggers: SignalTrigger[] = [];
  const journalListeners = new Set<(entry: JournalEntry, index: number) => void>();
  const computeStats = { constraints: 0, offerStates: 0 };

  const compileConstraints = createConstraintsSignal(store, () => { computeStats.constraints += 1; });
  const { offerStates, actionableOffers } = createOfferSignals(store, () => { computeStats.offerStates += 1; });
  const scheduler = new DagScheduler({
    audioHash: options.audio.audioHash, getCurrentState: () => store.state, withReadTracking: (fn) => store.withReadTracking(fn),
    ...(options.specialists !== undefined ? { handlers: options.specialists } : {}),
  });

  const commitNextState = (next: typeof store.state): void => {
    const prevLen = store.state.journal.length;
    store.commitState(next);
    for (let i = prevLen; i < next.journal.length; i++) for (const fn of journalListeners) fn(next.journal[i]!, i);
  };
  const allocId = <K extends EntityKind>(kind: K, explicit?: string) => {
    const cur = store.state.nextEntityCounter;
    return explicit !== undefined ? { id: entityId(kind, explicit), nextCounter: bumpEntityCounter(cur, explicit) } : { id: entityId(kind, `e${cur}`), nextCounter: cur + 1 };
  };
  const emitTrigger = (lane: SignalLane, scope: RangeUs, reason: string): SignalTrigger => {
    const trig: SignalTrigger = { lane, scope, reason };
    triggers.push(trig);
    return trig;
  };
  const commitUser = (label: string, ops: readonly DeltaOp[], prereqIds: readonly string[] = [], createdIds: readonly string[] = [], nextCounter = store.state.nextEntityCounter, allowResetProtected = false): TxId => {
    const { state: next, txId: tid } = commitTransaction(store.state, label, { ops }, allowResetProtected ? { kind: "user", allowResetProtected: true } : { kind: "user" }, prereqIds, createdIds, nextCounter);
    commitNextState(next);
    return tid;
  };

  if (options.journal === undefined || options.journal.length === 0) emitTrigger("song_open", rangeUs(0, options.audio.durationUs), "session_open");

  return {
    store, scheduler, compileConstraints, offerStates, actionableOffers, computeStats,
    triggers: triggers as readonly SignalTrigger[],
    getState: () => store.state,
    getJournal: () => store.state.journal,
    getJournalCursor: () => store.state.journal.length,
    getJournalSlice: (fromCursor: number) => store.state.journal.slice(fromCursor),
    onJournalEntry(listener: (entry: JournalEntry, index: number) => void): () => void {
      journalListeners.add(listener);
      return () => { journalListeners.delete(listener); };
    },
    withReadTracking: <T>(fn: (reader: TrackedReader) => T) => store.withReadTracking(fn),
    dispose(): void { journalListeners.clear(); scheduler.dispose(); },

    applyDraft(draft: DraftPayload): SignalTrigger {
      let counter = store.state.nextEntityCounter;
      const take = <K extends EntityKind>(k: K, exp?: string) => exp !== undefined ? ((counter = bumpEntityCounter(counter, exp)), entityId(k, exp)) : entityId(k, `e${counter++}`);
      const rootId = take("segment");
      const ops: DeltaOp[] = [{ kind: "reset_entities", rootSegmentId: rootId }];
      const created: string[] = [rootId];
      for (const s of draft.sounds ?? []) {
        const sid = take("sound", s.id); created.push(sid);
        ops.push({ kind: "upsert_sound", id: sid, startUs: s.startUs, endUs: s.endUs, endKind: s.endKind ?? "estimated", provenanceKind: "import", anchors: s.anchors ?? [{ role: "transient_attack", atUs: s.startUs }] });
      }
      for (const bnd of [...(draft.boundaries ?? [])].sort((a, b) => a.atUs - b.atUs)) {
        const [bid, lId, rId] = [take("boundary", bnd.id), take("segment"), take("segment")]; created.push(bid, lId, rId);
        ops.push({ kind: "place_boundary", id: bid, atUs: bnd.atUs, provenanceKind: "import", leftSegmentId: lId, rightSegmentId: rId });
      }
      for (const b of draft.beats ?? []) {
        const bid = take("beat", b.id); created.push(bid);
        ops.push({ kind: "upsert_beat", id: bid, atUs: b.atUs, provenanceKind: b.provenanceKind ?? "import", ...(b.flags !== undefined ? { flags: b.flags } : {}) });
      }
      commitUser("applyDraft", ops, [], created, counter, draft.resetDocument === true);
      return emitTrigger("heavy_recompute", rangeUs(0, store.state.audio.durationUs), "apply_draft");
    },

    placeBeat(params: { id?: BeatId; atUs: Us; intent?: ConstraintIntent | null; flags?: BeatFlags; provenanceKind?: ProvenanceKind }) {
      const { id, nextCounter } = allocId("beat", params.id);
      const tid = commitUser("placeBeat", [{ kind: "upsert_beat", id, atUs: params.atUs, provenanceKind: params.provenanceKind ?? "user", intent: params.intent === undefined ? "clamp" : params.intent, ...(params.flags !== undefined ? { flags: params.flags } : {}) }], [], [id], nextCounter);
      return { id, txId: tid, trigger: emitTrigger("micro_assist", rangeUs(params.atUs, params.atUs), "place_beat") };
    },

    placeUnbeat(params: { id?: UnbeatId; atUs: Us; captureRadiusUs?: Us | number; intent?: ConstraintIntent | null }) {
      const radius = params.captureRadiusUs !== undefined ? us(params.captureRadiusUs) : us(0);
      const captured = Array.from(store.state.beats.values()).filter((b) => Math.abs(b.atUs - params.atUs) <= radius).sort((a, b) => Math.abs(a.atUs - params.atUs) - Math.abs(b.atUs - params.atUs) || a.atUs - b.atUs);
      const { id, nextCounter } = allocId("unbeat", params.id);
      const capturedBeatIds = captured.map((b) => b.id);
      const ops: DeltaOp[] = [...captured.map((b) => ({ kind: "remove_beat" as const, id: b.id })), { kind: "upsert_unbeat", id, atUs: params.atUs, provenanceKind: "user", intent: params.intent === undefined ? "clamp" : params.intent, ...(captured.length === 1 ? { replacesBeatId: captured[0]!.id } : {}) }];
      const tid = commitUser("placeUnbeat", ops, capturedBeatIds, [id], nextCounter);
      return { id, capturedBeatIds, txId: tid, trigger: emitTrigger("heavy_recompute", rangeUs(Math.max(0, params.atUs - radius), Math.min(store.state.audio.durationUs, params.atUs + radius)), "place_unbeat") };
    },

    beatToUnbeat(params: { beatId: BeatId; unbeatId?: UnbeatId; intent?: ConstraintIntent | null }) {
      const b = store.state.beats.get(params.beatId);
      if (b === undefined) throw new KernelError("MISSING_ENTITY", `Missing beat ${params.beatId}`);
      const { id: unbeatId, nextCounter } = allocId("unbeat", params.unbeatId);
      const tid = commitUser("beatToUnbeat", [{ kind: "remove_beat", id: b.id }, { kind: "upsert_unbeat", id: unbeatId, atUs: b.atUs, provenanceKind: "user", intent: params.intent === undefined ? "clamp" : params.intent, replacesBeatId: b.id }], [b.id], [unbeatId], nextCounter);
      return { unbeatId, txId: tid, trigger: emitTrigger("heavy_recompute", rangeUs(b.atUs, b.atUs), "beat_to_unbeat") };
    },

    placeSound(params: { id?: SoundId; startUs: Us; endUs: Us; endKind?: SoundEndKind; anchors?: readonly SoundAnchor[]; characteristics?: SoundCharacteristics; voiceGroupId?: string; classId?: SoundClassId; intent?: ConstraintIntent | null; facetIntents?: Partial<Record<SoundFacet, ConstraintIntent | null>> }) {
      const { id, nextCounter } = allocId("sound", params.id);
      const defaultAnchor = params.intent === undefined ? "clamp" : params.intent;
      const facetIntents: Partial<Record<SoundFacet, ConstraintIntent | null>> = { ...(defaultAnchor !== null ? { anchor: defaultAnchor } : {}), ...(params.facetIntents ?? {}) };
      const tid = commitUser("placeSound", [{
        kind: "upsert_sound", id, startUs: params.startUs, endUs: params.endUs, endKind: params.endKind ?? "estimated", provenanceKind: "user",
        anchors: params.anchors ?? [{ role: "transient_attack", atUs: params.startUs }],
        ...(params.characteristics !== undefined ? { characteristics: params.characteristics } : {}),
        ...(params.voiceGroupId !== undefined ? { voiceGroupId: params.voiceGroupId } : {}),
        ...(params.classId !== undefined ? { classId: params.classId } : {}),
        ...(Object.keys(facetIntents).length > 0 ? { facetIntents } : {}),
      }], [], [id], nextCounter);
      return { id, txId: tid, trigger: emitTrigger("micro_assist", rangeUs(params.startUs, params.endUs), "place_sound") };
    },

    placeSoundClass(params: { id?: SoundClassId; label?: string }) {
      const { id, nextCounter } = allocId("sound_class", params.id);
      return { id, txId: commitUser("placeSoundClass", [{ kind: "upsert_sound_class", id, provenanceKind: "user", ...(params.label !== undefined ? { label: params.label } : {}) }], [], [id], nextCounter) };
    },

    placeBoundary(params: { id?: BoundaryId; atUs: Us; leftSegmentId?: SegmentId; rightSegmentId?: SegmentId; intent?: ConstraintIntent | null }) {
      let counter = store.state.nextEntityCounter;
      const take = <K extends "boundary" | "segment">(k: K, exp?: string) => exp !== undefined ? ((counter = bumpEntityCounter(counter, exp)), entityId(k, exp)) : entityId(k, `e${counter++}`);
      const [id, leftSegmentId, rightSegmentId] = [take("boundary", params.id), take("segment", params.leftSegmentId), take("segment", params.rightSegmentId)];
      const tid = commitUser("placeBoundary", [{ kind: "place_boundary", id, atUs: params.atUs, provenanceKind: "user", intent: params.intent === undefined ? "clamp" : params.intent, leftSegmentId, rightSegmentId }], [], [id, leftSegmentId, rightSegmentId], counter);
      return { id, leftSegmentId, rightSegmentId, txId: tid, trigger: emitTrigger("heavy_recompute", rangeUs(params.atUs, params.atUs), "place_boundary") };
    },

    move(
      target:
        | { readonly kind: "beat"; readonly id: BeatId; readonly atUs: Us; readonly intent?: ConstraintIntent | null }
        | { readonly kind: "unbeat"; readonly id: UnbeatId; readonly atUs: Us; readonly intent?: ConstraintIntent | null }
        | { readonly kind: "boundary"; readonly id: BoundaryId; readonly atUs: Us; readonly intent?: ConstraintIntent | null }
        | { readonly kind: "sound"; readonly id: SoundId; readonly startUs: Us; readonly endUs: Us; readonly intent?: ConstraintIntent | null },
    ): { txId: TxId; changed: boolean; trigger?: SignalTrigger } {
      const st = store.state;
      const clamp = (v: Us): Us => (v > st.audio.durationUs ? st.audio.durationUs : v);
      const intent = target.intent === undefined ? "clamp" : target.intent;
      if (target.kind === "beat") {
        const b = st.beats.get(target.id);
        if (b === undefined) throw new KernelError("MISSING_ENTITY", `Missing beat ${target.id}`);
        const c = clamp(target.atUs);
        return c === b.atUs && target.intent === undefined ? { txId: st.nextTxId, changed: false } : { txId: commitUser("moveBeat", [{ kind: "upsert_beat", id: b.id, atUs: c, provenanceKind: "user", intent }], [b.id]), changed: true, trigger: emitTrigger("micro_assist", rangeUs(Math.min(b.atUs, c), Math.max(b.atUs, c)), "move_beat") };
      }
      if (target.kind === "unbeat") {
        const u = st.unbeats.get(target.id);
        if (u === undefined) throw new KernelError("MISSING_ENTITY", `Missing unbeat ${target.id}`);
        const c = clamp(target.atUs);
        return c === u.atUs && target.intent === undefined ? { txId: st.nextTxId, changed: false } : { txId: commitUser("moveUnbeat", [{ kind: "upsert_unbeat", id: u.id, atUs: c, provenanceKind: "user", intent }], [u.id]), changed: true, trigger: emitTrigger("heavy_recompute", rangeUs(Math.min(u.atUs, c), Math.max(u.atUs, c)), "move_unbeat") };
      }
      if (target.kind === "boundary") {
        const bnd = st.boundaries.get(target.id);
        if (bnd === undefined) throw new KernelError("MISSING_ENTITY", `Missing boundary ${target.id}`);
        return target.atUs === bnd.atUs && target.intent === undefined ? { txId: st.nextTxId, changed: false } : { txId: commitUser("moveBoundary", [{ kind: "move_boundary", id: bnd.id, atUs: target.atUs, provenanceKind: "user", intent }], [bnd.id]), changed: true, trigger: emitTrigger("heavy_recompute", rangeUs(Math.min(bnd.atUs, target.atUs), Math.max(bnd.atUs, target.atUs)), "move_boundary") };
      }
      const s = st.sounds.get(target.id);
      if (s === undefined) throw new KernelError("MISSING_ENTITY", `Missing sound ${target.id}`);
      const [sc, ec] = [clamp(target.startUs), clamp(target.endUs)];
      if (sc === s.startUs && ec === s.endUs && target.intent === undefined) return { txId: st.nextTxId, changed: false };
      const anchors = s.anchors.map((a) => ({ ...a, atUs: us(Math.min(ec, Math.max(sc, a.atUs + sc - s.startUs))) }));
      return { txId: commitUser("moveSound", [{ kind: "upsert_sound", id: s.id, startUs: sc, endUs: ec, endKind: s.endKind, provenanceKind: "user", anchors, ...(intent !== null ? { facetIntents: { anchor: intent } } : {}) }], [s.id]), changed: true, trigger: emitTrigger("micro_assist", rangeUs(sc, ec), "move_sound") };
    },

    snapBeat(params: SnapBeatInput) {
      const st = store.state;
      const b = st.beats.get(params.beatId);
      if (b === undefined) throw new KernelError("MISSING_ENTITY", `Missing beat ${params.beatId}`);
      const intent = params.intent === undefined ? "clamp" : params.intent;
      if ("soundId" in params) {
        const s = st.sounds.get(params.soundId);
        if (s === undefined) throw new KernelError("MISSING_ENTITY", `Missing sound ${params.soundId}`);
        const role: SnapRole = params.anchorRole ?? s.anchors[0]?.role ?? "transient_attack";
        const anchorAtUs = params.anchorAtUs ?? s.anchors.find((a) => a.role === role)?.atUs ?? s.startUs;
        return { txId: commitUser("snapBeat", [{ kind: "upsert_beat", id: b.id, atUs: anchorAtUs, provenanceKind: "user", intent, boundTo: { soundId: s.id, anchorRole: role, anchorAtUs } }], [b.id, s.id]), soundId: s.id, createdSound: false, trigger: emitTrigger("micro_assist", rangeUs(anchorAtUs, anchorAtUs), "snap_beat") };
      }
      const cand = params.candidate;
      if (cand.soundId !== undefined && st.sounds.has(cand.soundId)) {
        return { txId: commitUser("snapBeat", [{ kind: "upsert_beat", id: b.id, atUs: cand.atUs, provenanceKind: "user", intent, boundTo: { soundId: cand.soundId, anchorRole: cand.role, anchorAtUs: cand.atUs } }], [b.id, cand.soundId]), soundId: cand.soundId, createdSound: false, trigger: emitTrigger("micro_assist", rangeUs(cand.atUs, cand.atUs), "snap_beat") };
      }
      const dur = st.audio.durationUs;
      const [startUs, endUs] = cand.atUs === dur ? [us(dur - 1), dur] : [cand.atUs, us(Math.min(dur, Math.max(cand.atUs + 1, cand.spanEndUs ?? cand.atUs + 50_000)))];
      const { id: soundId, nextCounter } = allocId("sound", cand.soundId);
      const tid = commitUser("snapBeat", [
        { kind: "upsert_sound", id: soundId, startUs, endUs, endKind: "estimated", provenanceKind: "user", anchors: [{ role: cand.role, atUs: cand.atUs, confidence: cand.confidence }] },
        { kind: "upsert_beat", id: b.id, atUs: cand.atUs, provenanceKind: "user", intent, boundTo: { soundId, anchorRole: cand.role, anchorAtUs: cand.atUs } },
      ], [b.id], [soundId], nextCounter);
      return { txId: tid, soundId, createdSound: true, trigger: emitTrigger("micro_assist", rangeUs(startUs, endUs), "snap_beat") };
    },

    shiftBeats(params: { range: RangeUs; deltaUs: number; includeClamped?: boolean }) {
      const [ops, shiftedIds] = [[] as DeltaOp[], [] as BeatId[]];
      for (const b of store.state.beats.values()) {
        if (b.atUs < params.range.startUs || b.atUs > params.range.endUs || (b.intent === "clamp" && params.includeClamped !== true)) continue;
        shiftedIds.push(b.id);
        ops.push({ kind: "upsert_beat", id: b.id, atUs: us(b.atUs + params.deltaUs), provenanceKind: "user" });
      }
      if (ops.length === 0 || params.deltaUs === 0) return { txId: store.state.nextTxId, shiftedIds: [] as readonly BeatId[], trigger: emitTrigger("micro_assist", params.range, "shift_beats_noop") };
      return { txId: commitUser("shiftBeats", ops, shiftedIds), shiftedIds: shiftedIds as readonly BeatId[], trigger: emitTrigger("heavy_recompute", params.range, "shift_beats") };
    },

    setIntent(target: IntentTarget & { readonly intent?: ConstraintIntent }, explicitIntent?: ConstraintIntent) {
      return { txId: commitUser("setIntent", [{ kind: "set_intent", targetKind: target.kind, id: target.id, intent: explicitIntent ?? target.intent ?? "clamp", ...(target.kind === "sound" ? { facet: target.facet } : {}) }], [target.id]) };
    },
    clearIntent(target: IntentTarget) {
      return { txId: commitUser("clearIntent", [{ kind: "set_intent", targetKind: target.kind, id: target.id, intent: null, ...(target.kind === "sound" ? { facet: target.facet } : {}) }], [target.id]) };
    },

    removeBeat(target: BeatId | { readonly id: BeatId }) {
      const id = idArg(target); const b = store.state.beats.get(id);
      if (b === undefined) throw new KernelError("MISSING_ENTITY", `Missing beat ${id}`);
      return { txId: commitUser("removeBeat", [{ kind: "remove_beat", id }], [id]), trigger: emitTrigger("heavy_recompute", rangeUs(b.atUs, b.atUs), "remove_beat") };
    },
    removeUnbeat(target: UnbeatId | { readonly id: UnbeatId }) {
      const id = idArg(target); const u = store.state.unbeats.get(id);
      if (u === undefined) throw new KernelError("MISSING_ENTITY", `Missing unbeat ${id}`);
      return { txId: commitUser("removeUnbeat", [{ kind: "remove_unbeat", id }], [id]), trigger: emitTrigger("heavy_recompute", rangeUs(u.atUs, u.atUs), "remove_unbeat") };
    },
    removeSound(target: SoundId | { readonly id: SoundId }) {
      const id = idArg(target); const s = store.state.sounds.get(id);
      if (s === undefined) throw new KernelError("MISSING_ENTITY", `Missing sound ${id}`);
      return { txId: commitUser("removeSound", [{ kind: "remove_sound", id }], [id]), trigger: emitTrigger("micro_assist", rangeUs(s.startUs, s.endUs), "remove_sound") };
    },
    removeSpan(target: SpanId | { readonly id: SpanId }) {
      const id = idArg(target); const sp = store.state.spans.get(id);
      if (sp === undefined) throw new KernelError("MISSING_ENTITY", `Missing span ${id}`);
      return { txId: commitUser("removeSpan", [{ kind: "remove_span", id }], [id]), trigger: emitTrigger("heavy_recompute", rangeUs(sp.startUs, sp.endUs), "remove_span") };
    },

    removeBoundary(target: BoundaryId | { readonly id: BoundaryId; readonly mergedSegmentId?: SegmentId }) {
      const id = idArg(target);
      const st = store.state;
      const bnd = st.boundaries.get(id);
      const leftIdx = bnd ? st.segments.findIndex((g) => g.endUs === bnd.atUs) : -1;
      const [left, right] = leftIdx >= 0 ? [st.segments[leftIdx], st.segments[leftIdx + 1]] : [undefined, undefined];
      if (!bnd || !left || !right || right.startUs !== bnd.atUs) throw new KernelError("MISSING_ENTITY", `Cannot remove boundary ${id}`);
      let counter = st.nextEntityCounter;
      const take = <K extends "segment" | "span">(k: K, exp?: string) => exp !== undefined ? ((counter = bumpEntityCounter(counter, exp)), entityId(k, exp)) : entityId(k, `e${counter++}`);
      const mergedSegmentId = take("segment", typeof target === "string" ? undefined : target.mergedSegmentId);
      const [ops, created, createdSpanIds] = [[{ kind: "remove_boundary", id, mergedSegmentId }] as DeltaOp[], [mergedSegmentId] as string[], [] as SpanId[]];

      if ((left.approval !== undefined) !== (right.approval !== undefined)) {
        const keptHalf = left.approval !== undefined ? left : right;
        if (!Array.from(st.spans.values()).some((p) => p.policy === "keep" && p.approval !== undefined && p.startUs === keptHalf.startUs && p.endUs === keptHalf.endUs)) {
          const spId = take("span"); created.push(spId); createdSpanIds.push(spId);
          ops.push({ kind: "upsert_span", id: spId, startUs: keptHalf.startUs, endUs: keptHalf.endUs, policy: "keep", approval: { id: entityId("approval", `app_${st.nextTxId}_${spId}`), txId: st.nextTxId, createdAtRev: st.nextRevision } });
        }
      }
      if ((left.regime === "free") !== (right.regime === "free")) {
        const freeHalf = left.regime === "free" ? left : right;
        if (!Array.from(st.spans.values()).some((p) => p.policy === "free" && p.startUs === freeHalf.startUs && p.endUs === freeHalf.endUs)) {
          const spId = take("span"); created.push(spId); createdSpanIds.push(spId);
          ops.push({ kind: "upsert_span", id: spId, startUs: freeHalf.startUs, endUs: freeHalf.endUs, policy: "free", approval: null });
        }
      }
      return { mergedSegmentId, createdSpanIds: createdSpanIds as readonly SpanId[], txId: commitUser("removeBoundary", ops, [id, left.id, right.id], created, counter), trigger: emitTrigger("heavy_recompute", rangeUs(left.startUs, right.endUs), "remove_boundary") };
    },

    keep<T extends { readonly kind: "segment"; readonly segmentId: SegmentId; readonly approvalId?: ApprovalId } | { readonly kind: "span"; readonly id?: SpanId; readonly startUs: Us; readonly endUs: Us; readonly approvalId?: ApprovalId }>(target: T): { txId: TxId; id: T extends { readonly kind: "segment" } ? SegmentId : SpanId } {
      const st = store.state;
      const approval = { id: target.approvalId ?? entityId("approval", `app_${st.nextTxId}`), txId: st.nextTxId, createdAtRev: st.nextRevision };
      if (target.kind === "segment") return { txId: commitUser("keepSegment", [{ kind: "update_segment", id: target.segmentId, approval }], [target.segmentId]), id: target.segmentId } as { txId: TxId; id: T extends { readonly kind: "segment" } ? SegmentId : SpanId };
      const { id: spanId, nextCounter } = allocId("span", target.id);
      const exists = st.spans.has(spanId);
      return { txId: commitUser("keepSpan", [{ kind: "upsert_span", id: spanId, startUs: target.startUs, endUs: target.endUs, policy: "keep", approval }], exists ? [spanId] : [], exists ? [] : [spanId], nextCounter), id: spanId } as { txId: TxId; id: T extends { readonly kind: "segment" } ? SegmentId : SpanId };
    },

    free(target: { readonly kind: "segment"; readonly segmentId: SegmentId; readonly setFreeRegime?: boolean } | { readonly kind: "span"; readonly spanId: SpanId } | { readonly kind: "span"; readonly id?: SpanId; readonly startUs: Us; readonly endUs: Us }) {
      const st = store.state;
      if (target.kind === "segment") {
        if (!findSegment(st, target.segmentId)) throw new KernelError("MISSING_ENTITY", `Missing segment ${target.segmentId}`);
        return { txId: commitUser("freeSegment", [{ kind: "update_segment", id: target.segmentId, approval: null, ...(target.setFreeRegime === true ? { regime: "free" } : {}) }], [target.segmentId]), id: target.segmentId };
      }
      if ("spanId" in target) {
        const sp = st.spans.get(target.spanId);
        if (sp === undefined) throw new KernelError("MISSING_ENTITY", `Missing span ${target.spanId}`);
        return { txId: commitUser("freeSpan", [{ kind: "upsert_span", id: sp.id, startUs: sp.startUs, endUs: sp.endUs, policy: "free", approval: null }], [sp.id]), id: sp.id };
      }
      const existingExact = target.id !== undefined ? st.spans.get(target.id) : Array.from(st.spans.values()).find((p) => p.startUs === target.startUs && p.endUs === target.endUs);
      if (existingExact !== undefined) return { txId: commitUser("freeSpan", [{ kind: "upsert_span", id: existingExact.id, startUs: target.startUs, endUs: target.endUs, policy: "free", approval: null }], [existingExact.id]), id: existingExact.id };
      const { id: spanId, nextCounter } = allocId("span", target.id);
      return { txId: commitUser("freeSpan", [{ kind: "upsert_span", id: spanId, startUs: target.startUs, endUs: target.endUs, policy: "free", approval: null }], [], [spanId], nextCounter), id: spanId };
    },

    freeRange(params: { startUs: Us; endUs: Us; createFreeSpan?: boolean }) {
      const st = store.state;
      const [lo, hi] = [params.startUs, params.endUs];
      if (lo < 0 || hi <= lo || hi > st.audio.durationUs) throw new KernelError("OUT_OF_BOUNDS", `Invalid freeRange [${lo}, ${hi}]`);
      let counter = st.nextEntityCounter;
      const allocSpan = () => entityId("span", `e${counter++}`);
      const makeApproval = (tag: string) => ({ id: entityId("approval", `app_${st.nextTxId}_${tag}`), txId: st.nextTxId, createdAtRev: st.nextRevision });
      const [ops, prereqs, created] = [[] as DeltaOp[], [] as string[], [] as SpanId[]];

      for (const seg of st.segments) {
        if (seg.approval === undefined || seg.endUs <= lo || seg.startUs >= hi) continue;
        prereqs.push(seg.id); ops.push({ kind: "update_segment", id: seg.id, approval: null });
        if (seg.startUs < lo) { const lid = allocSpan(); created.push(lid); ops.push({ kind: "upsert_span", id: lid, startUs: seg.startUs, endUs: lo, policy: "keep", approval: makeApproval(lid) }); }
        if (hi < seg.endUs) { const rid = allocSpan(); created.push(rid); ops.push({ kind: "upsert_span", id: rid, startUs: hi, endUs: seg.endUs, policy: "keep", approval: makeApproval(rid) }); }
      }
      for (const sp of st.spans.values()) {
        if (sp.policy !== "keep" || sp.approval === undefined || sp.endUs <= lo || sp.startUs >= hi) continue;
        prereqs.push(sp.id);
        if (lo <= sp.startUs && sp.endUs <= hi) ops.push({ kind: "remove_span", id: sp.id });
        else if (sp.startUs < lo && hi < sp.endUs) {
          ops.push({ kind: "upsert_span", id: sp.id, startUs: sp.startUs, endUs: lo, policy: "keep", approval: sp.approval });
          const rid = allocSpan(); created.push(rid); ops.push({ kind: "upsert_span", id: rid, startUs: hi, endUs: sp.endUs, policy: "keep", approval: makeApproval(rid) });
        } else ops.push({ kind: "upsert_span", id: sp.id, startUs: sp.startUs < lo ? sp.startUs : hi, endUs: sp.startUs < lo ? lo : sp.endUs, policy: "keep", approval: sp.approval });
      }
      if (params.createFreeSpan === true) { const fid = allocSpan(); created.push(fid); ops.push({ kind: "upsert_span", id: fid, startUs: lo, endUs: hi, policy: "free", approval: null }); }
      if (ops.length === 0) return { txId: st.nextTxId, changed: false, createdSpanIds: [] as readonly SpanId[] };
      return { txId: commitUser("freeRange", ops, prereqs, created, counter), changed: true, createdSpanIds: created as readonly SpanId[], trigger: emitTrigger("heavy_recompute", rangeUs(lo, hi), "free_range") };
    },

    setRegime(params: { segmentId: SegmentId; regime: SegmentRegime; kinematics?: SegmentKinematics }) {
      const seg = findSegment(store.state, params.segmentId);
      if (seg === undefined) throw new KernelError("MISSING_ENTITY", `Missing segment ${params.segmentId}`);
      return { txId: commitUser("setRegime", [{ kind: "update_segment", id: seg.id, regime: params.regime, ...(params.kinematics !== undefined ? { kinematics: params.kinematics } : {}) }], [seg.id]), trigger: emitTrigger("heavy_recompute", rangeUs(seg.startUs, seg.endUs), "set_regime") };
    },

    commitCustomUserDelta(params: { label: string; delta: StateDelta; prereqIds?: readonly string[]; createdIds?: readonly string[] }) {
      let counter = store.state.nextEntityCounter;
      for (const cid of params.createdIds ?? []) counter = bumpEntityCounter(counter, cid);
      return { txId: commitUser(params.label, params.delta.ops, params.prereqIds ?? [], params.createdIds ?? [], counter) };
    },

    publishOffers(inputs: readonly PublishOfferInput[]): readonly Offer[] {
      const st = store.state;
      let counter = st.nextEntityCounter;
      const records: PublishedOfferRecord[] = [];
      for (const inp of inputs) {
        const oid = inp.id !== undefined ? ((counter = bumpEntityCounter(counter, inp.id)), inp.id) : entityId("offer", `e${counter++}`);
        counter = bumpCounterForOps(counter, inp.delta.ops);
        if (isOfferSuppressed(inp.delta.ops, st)) continue;
        const scope = normalizeOfferScope(st.audio, inp.scope);
        const autoSup = inp.supersedeSameScope === true
          ? Array.from(st.offers.values()).filter((p) => p.status === "pending" && p.scope.kind === scope.kind && p.scope.range.startUs === scope.range.startUs && p.scope.range.endUs === scope.range.endUs).map((p) => p.id)
          : [];
        records.push({
          id: oid, scope, lane: inp.lane ?? "heavy_recompute", delta: inp.delta, readStamp: inp.readStamp,
          dependsOn: [...(inp.dependsOn ?? [])], conflictsWith: [...(inp.conflictsWith ?? [])],
          supersedes: Array.from(new Set([...(inp.supersedes ?? []), ...autoSup])), challenges: [...(inp.challenges ?? [])],
          ...(inp.batchId !== undefined ? { batchId: inp.batchId } : {}),
          ...(inp.alternativeGroup !== undefined ? { alternativeGroup: inp.alternativeGroup } : {}),
          ...(inp.summary !== undefined ? { summary: inp.summary } : {}),
        });
      }
      if (records.length === 0) return [];
      const { state: next, published } = applyPublishOffersRecords(st, records, counter);
      commitNextState(next);
      return published;
    },

    validateOffer(offerId: OfferId, authorizations: readonly ChallengeAuthorization[] = []) {
      const offer = store.state.offers.get(offerId);
      return offer === undefined ? { valid: false, stale: false, suppressed: false, code: "INVALID_OFFER" as const, message: "Unknown offer" } : validateOfferInState(store.state, offer, authorizations);
    },
    previewOffer(offerId: OfferId, authorizations: readonly ChallengeAuthorization[] = []) {
      const offer = store.state.offers.get(offerId);
      if (offer === undefined) throw new KernelError("MISSING_ENTITY", `Missing offer ${offerId}`);
      return previewOfferInState(store.state, offer, authorizations);
    },
    acceptOffer(offerId: OfferId, authorizations: readonly ChallengeAuthorization[] = []) {
      const { state: next, txId: tid, acceptedOfferIds } = applyAcceptOfferInState(store.state, offerId, authorizations);
      commitNextState(next);
      return { txId: tid, acceptedOfferIds };
    },
    rejectOffer(offerId: OfferId): void { commitNextState(applyRejectOfferInState(store.state, offerId)); },

    undo(): { changed: boolean; txId?: TxId } {
      const st = store.state;
      for (let i = st.undoStack.length - 1; i >= 0; i--) {
        const candidate = st.undoStack[i]!;
        if (!st.retractedTxIds.has(candidate) && !st.orphanedTxIds.has(candidate)) {
          commitNextState(retractTransactionInState(seedState, st, candidate, { viaUndo: true }));
          return { changed: true, txId: candidate };
        }
      }
      return { changed: false };
    },
    redo(): { changed: boolean; txId?: TxId } {
      const st = store.state;
      for (let i = st.redoStack.length - 1; i >= 0; i--) {
        const candidate = st.redoStack[i]!;
        if (st.retractedTxIds.has(candidate)) {
          commitNextState(unretractTransactionInState(seedState, st, candidate, { viaRedo: true }));
          return { changed: true, txId: candidate };
        }
      }
      return { changed: false };
    },
    retract(targetTxId: TxId): void { commitNextState(retractTransactionInState(seedState, store.state, targetTxId)); },
    unretract(targetTxId: TxId): void { commitNextState(unretractTransactionInState(seedState, store.state, targetTxId)); },
  };
}

export type KernelSession = ReturnType<typeof createKernelSession>;
