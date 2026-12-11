import {
  applyAcceptOffersInState, applyPublishOffersRecords, applyRejectOffersInState, applyUnrejectOffersInState,
  bumpCounterForOps, bumpEntityCounter, commitTransaction, createInitialKernelState, dedupSoundAnchors,
  extractRecentEdits, foldKernelJournal, normalizeOfferScope, previewOffersInState, retractTransactionInState,
  unretractTransactionInState, validateOffersInState,
} from "../kernel/engine.ts";
import { DagScheduler, type SnapCandidate, type SpecialistRegistry } from "../kernel/scheduler.ts";
import { createCompletionSignal, createConstraintsSignal } from "../signals/constraints.ts";
import { createOfferSignals } from "../signals/offers.ts";
import { ReactiveKernelStore, type TrackedReader, findSegment, isOfferSuppressed } from "../signals/store.ts";
import {
  type ApprovalId, type AudioBinding, type BeatFlags, type BeatId, type BoundaryId, type ChallengeAuthorization,
  type ConstraintIntent, type DeltaOp, type EntityKind, type JournalEntry, KernelError, type KernelState,
  type Offer, type OfferDraft, type OfferGroup, type OfferGroupDraft, type OfferId, type OfferPreview,
  type OfferProposal, type OfferProposalId, type OfferScope, type OfferValidationResult, type ProposalDraft,
  type ProvenanceKind, type PublishedOfferRecord, type RangeUs, type ReadStamp, type RecentEdit,
  type SegmentId, type SegmentKinematics, type SegmentRegime, type SignalLane, type SignalTrigger,
  type SnapRole, type Sound, type SoundAnchor, type SoundCharacteristics, type SoundEndKind,
  type SoundFacet, type SoundId, type SpanId, type StateDelta, type TxId, type UnbeatId,
  type Us, entityId, rangeUs, us,
} from "../types/index.ts";

export interface DraftPayload {
  readonly beats?: ReadonlyArray<{ readonly id?: BeatId; readonly atUs: Us; readonly provenanceKind?: ProvenanceKind; readonly flags?: BeatFlags }>;
  readonly sounds?: ReadonlyArray<{ readonly id?: SoundId; readonly startUs: Us; readonly endUs: Us; readonly endKind?: SoundEndKind; readonly anchors?: readonly SoundAnchor[] }>;
  readonly boundaries?: ReadonlyArray<{ readonly id?: BoundaryId; readonly atUs: Us }>;
  readonly resetDocument?: boolean;
}

export interface PublishOfferInput extends OfferDraft {
  readonly lane?: SignalLane;
  readonly readStamp: ReadStamp;
}

export type SnapBarTarget =
  | { readonly kind: "beat"; readonly id: BeatId }
  | { readonly kind: "boundary"; readonly id: BoundaryId }
  | { readonly kind: "sound_start"; readonly id: SoundId }
  | { readonly kind: "sound_end"; readonly id: SoundId };

export interface ResolveBarSnapOptions {
  readonly atUs?: Us;
  readonly candidates?: readonly SnapCandidate[];
  readonly maxDistanceUs: Us | number;
  readonly roles?: readonly SnapRole[];
}

export interface BarSnapResolution {
  readonly bar: SnapBarTarget;
  readonly atUs: Us;
  readonly candidate: SnapCandidate;
  readonly distanceUs: Us;
}

export interface ResolveSemanticBarSnapsOptions {
  readonly atUs?: Us;
  readonly candidates?: readonly SnapCandidate[];
  readonly maxDistanceUs?: Us | number;
  readonly minSeparationUs?: Us | number;
  readonly maxBefore?: number;
  readonly maxAfter?: number;
  readonly roles?: readonly SnapRole[];
}

export interface SemanticBarSnapsResult {
  readonly before: readonly BarSnapResolution[];
  readonly after: readonly BarSnapResolution[];
}

export type SnapBarInput =
  | {
      readonly bar: SnapBarTarget;
      readonly soundId: SoundId;
      readonly anchorRole?: SnapRole;
      readonly anchorAtUs?: Us;
      readonly intent?: ConstraintIntent | null;
    }
  | {
      readonly bar: SnapBarTarget;
      readonly candidate: SnapCandidate;
      readonly intent?: ConstraintIntent | null;
    }
  | {
      readonly bar: SnapBarTarget;
      readonly atUs?: Us;
      readonly candidates?: readonly SnapCandidate[];
      readonly maxDistanceUs: Us | number;
      readonly roles?: readonly SnapRole[];
      readonly intent?: ConstraintIntent | null;
    };

export interface SnapBarResult {
  readonly snapped: boolean;
  readonly atUs: Us;
  readonly txId: TxId;
  readonly soundId?: SoundId;
  readonly createdSound: boolean;
  readonly trigger?: SignalTrigger;
}

/**
 * Semantic UI interaction door for beat creation and edits (`C2`).
 *
 * - `"coarse"` (`observe`, unbound): rough clicks/taps/drags whose raw timestamps feed the
 *   upstream Human Intent Interpretation Layer (lifting edits + `recentEdits` into typed
 *   rhythm-grammar soft constraints, NOT literal 1D Gaussian curve wells).
 * - `"free_pin"` (`clamp`, unbound): explicit `0 µs` user pin with zero acoustic re-snapping.
 * - `"cue_snap"` (`clamp`, `boundTo` anchor): explicit onset-cue snap (only when confidence-gated).
 *
 * Note: omitting `door` on low-level `placeBeat` / `move` still defaults `intent` to `"clamp"`
 * strictly for Quint ITF backward compatibility; rough UI callers must pass `door: "coarse"` (or
 * use `placeCoarseBeat` / `moveBeatCoarse`).
 */
export type BeatEditDoor = "coarse" | "free_pin" | "cue_snap";

export interface BeatDoorPolicy {
  readonly door: BeatEditDoor;
  readonly intent: ConstraintIntent;
  readonly clearBinding: boolean;
  readonly requiresSoundBinding: boolean;
}

export function resolveBeatDoorPolicy(door: BeatEditDoor): BeatDoorPolicy {
  if (door === "coarse") return { door, intent: "observe", clearBinding: true, requiresSoundBinding: false };
  if (door === "free_pin") return { door, intent: "clamp", clearBinding: true, requiresSoundBinding: false };
  return { door, intent: "clamp", clearBinding: false, requiresSoundBinding: true };
}

export interface KernelSessionOptions {
  readonly audio: AudioBinding;
  readonly rootSegmentId?: SegmentId;
  readonly journal?: readonly JournalEntry[];
  readonly specialists?: SpecialistRegistry;
}

export type IntentTarget =
  | { readonly kind: "beat" | "unbeat" | "boundary"; readonly id: string }
  | { readonly kind: "sound"; readonly id: SoundId; readonly facet: SoundFacet };

const idArg = <T extends string>(v: T | { readonly id: T }): T => (typeof v === "string" ? v : v.id);

function intentTargetRange(st: KernelState, target: IntentTarget): RangeUs {
  if (target.kind === "sound") { const s = st.sounds.get(target.id); return s ? rangeUs(s.startUs, s.endUs) : rangeUs(0, 0); }
  if (target.kind === "beat") { const b = st.beats.get(target.id as BeatId); return b ? rangeUs(b.atUs, b.atUs) : rangeUs(0, 0); }
  if (target.kind === "unbeat") { const u = st.unbeats.get(target.id as UnbeatId); return u ? rangeUs(u.atUs, u.atUs) : rangeUs(0, 0); }
  const b = st.boundaries.get(target.id as BoundaryId);
  return b ? rangeUs(b.atUs, b.atUs) : rangeUs(0, 0);
}

function getBarGeometry(state: KernelState, bar: SnapBarTarget): { currentAtUs: Us; minUs: Us; maxUs: Us; excludeSoundId?: SoundId } {
  const dur = state.audio.durationUs;
  if (bar.kind === "beat") {
    const b = state.beats.get(bar.id);
    if (b === undefined) throw new KernelError("MISSING_ENTITY", `Missing beat ${bar.id}`);
    return { currentAtUs: b.atUs, minUs: us(0), maxUs: dur };
  }
  if (bar.kind === "boundary") {
    const bnd = state.boundaries.get(bar.id);
    if (bnd === undefined) throw new KernelError("MISSING_ENTITY", `Missing boundary ${bar.id}`);
    const leftIdx = state.segments.findIndex((g) => g.endUs === bnd.atUs);
    const [leftSeg, rightSeg] = leftIdx >= 0 ? [state.segments[leftIdx], state.segments[leftIdx + 1]] : [undefined, undefined];
    if (!leftSeg || !rightSeg || rightSeg.startUs !== bnd.atUs) throw new KernelError("INVALID_PARTITION", `Discontiguous boundary ${bar.id}`);
    return { currentAtUs: bnd.atUs, minUs: us(leftSeg.startUs + 1), maxUs: us(rightSeg.endUs - 1) };
  }
  const s = state.sounds.get(bar.id);
  if (s === undefined) throw new KernelError("MISSING_ENTITY", `Missing sound ${bar.id}`);
  return bar.kind === "sound_start"
    ? { currentAtUs: s.startUs, minUs: us(0), maxUs: us(s.endUs - 1), excludeSoundId: s.id }
    : { currentAtUs: s.endUs, minUs: us(s.startUs + 1), maxUs: dur, excludeSoundId: s.id };
}

export function sanitizeSoundAnchors(anchors: readonly SoundAnchor[], fallbackAtUs: Us): readonly SoundAnchor[] {
  if (anchors.length === 0) return [{ role: "transient_attack", atUs: fallbackAtUs }];
  return dedupSoundAnchors(anchors);
}

const DEFAULT_SEMANTIC_BAR_ROLES: Readonly<Record<SnapBarTarget["kind"], readonly SnapRole[]>> = {
  sound_start: ["transient_attack", "p_center", "harmonic_change"],
  sound_end: ["release", "harmonic_change", "transient_attack"],
  beat: ["transient_attack", "p_center", "harmonic_change"],
  boundary: ["harmonic_change", "transient_attack", "release", "p_center"],
};

const SEMANTIC_ROLE_WEIGHTS: Readonly<Record<SnapBarTarget["kind"], Readonly<Record<SnapRole, number>>>> = {
  sound_start: { transient_attack: 1.0, p_center: 0.92, harmonic_change: 0.85, release: 0.3 },
  sound_end: { release: 1.0, harmonic_change: 0.9, transient_attack: 0.82, p_center: 0.3 },
  beat: { transient_attack: 1.0, p_center: 0.95, harmonic_change: 0.8, release: 0.25 },
  boundary: { harmonic_change: 1.0, transient_attack: 0.95, release: 0.88, p_center: 0.8 },
};

export function resolveBarSnap(state: KernelState, bar: SnapBarTarget, options: ResolveBarSnapOptions): BarSnapResolution | null {
  const geom = getBarGeometry(state, bar);
  const originUs = options.atUs ?? geom.currentAtUs;
  const maxDist = us(options.maxDistanceUs);
  const roleSet = options.roles !== undefined ? new Set<SnapRole>(options.roles) : null;
  const pool: SnapCandidate[] = options.candidates !== undefined
    ? [...options.candidates]
    : Array.from(state.sounds.values())
        .filter((s) => s.id !== geom.excludeSoundId)
        .flatMap((s) => s.anchors.map((a) => ({ role: a.role, atUs: a.atUs, confidence: a.confidence ?? 1, soundId: s.id, spanEndUs: s.endUs })));

  const matches = pool.filter((c) => {
    if (geom.excludeSoundId !== undefined && c.soundId === geom.excludeSoundId) return false;
    if (roleSet !== null && !roleSet.has(c.role)) return false;
    if (c.atUs < geom.minUs || c.atUs > geom.maxUs) return false;
    return Math.abs(c.atUs - originUs) <= maxDist;
  });
  if (matches.length === 0) return null;
  matches.sort((a, b) => Math.abs(a.atUs - originUs) - Math.abs(b.atUs - originUs) || b.confidence - a.confidence || a.atUs - b.atUs);
  const best = matches[0]!;
  return { bar, atUs: best.atUs, candidate: best, distanceUs: us(Math.abs(best.atUs - originUs)) };
}

/**
 * Ranks nearest semantic bar-snap candidates before and after `originUs`.
 *
 * - `sound_start` / `sound_end` targets are parked (`d-poc-before-kernel-trim-20261207`) and
 *   retained untouched pending rhythm-tracking POC validation.
 * - Callers and landmark specialists MUST apply weak-transient confidence gating and abstain in
 *   favor of `Free Pin` on soft-attack / low-salience audio (Probe 3 falsified naive onset
 *   snapping on weak transients at `51.7–56.2 ms` MAE vs. `28.7 ms` null).
 */
export function resolveSemanticBarSnaps(
  state: KernelState,
  bar: SnapBarTarget,
  options: ResolveSemanticBarSnapsOptions = {},
): SemanticBarSnapsResult {
  const geom = getBarGeometry(state, bar);
  const originUs = options.atUs !== undefined ? us(Math.min(geom.maxUs, Math.max(geom.minUs, options.atUs))) : geom.currentAtUs;
  const maxDist = us(options.maxDistanceUs ?? 300_000);
  const minSep = us(options.minSeparationUs ?? 15_000);
  const maxBefore = Math.max(0, Math.floor(options.maxBefore ?? 2));
  const maxAfter = Math.max(0, Math.floor(options.maxAfter ?? 2));
  const roleSet = new Set<SnapRole>(options.roles ?? DEFAULT_SEMANTIC_BAR_ROLES[bar.kind]);
  const weights = SEMANTIC_ROLE_WEIGHTS[bar.kind];

  const pool: SnapCandidate[] = options.candidates !== undefined
    ? [...options.candidates]
    : Array.from(state.sounds.values())
        .filter((s) => s.id !== geom.excludeSoundId)
        .flatMap((s) => s.anchors.map((a) => ({ role: a.role, atUs: a.atUs, confidence: a.confidence ?? 1, soundId: s.id, spanEndUs: s.endUs })));

  const beforePool: SnapCandidate[] = [];
  const afterPool: SnapCandidate[] = [];
  for (const c of pool) {
    if (geom.excludeSoundId !== undefined && c.soundId === geom.excludeSoundId) continue;
    if (!roleSet.has(c.role)) continue;
    if (c.atUs < geom.minUs || c.atUs > geom.maxUs) continue;
    if (c.atUs < originUs && originUs - c.atUs <= maxDist) beforePool.push(c);
    else if (c.atUs > originUs && c.atUs - originUs <= maxDist) afterPool.push(c);
  }

  const denom = Math.max(1, maxDist);
  const pickDirection = (items: readonly SnapCandidate[], limit: number): readonly BarSnapResolution[] => {
    if (limit <= 0 || items.length === 0) return [];
    const ranked = [...items].sort((a, b) => {
      const distA = Math.abs(a.atUs - originUs);
      const distB = Math.abs(b.atUs - originUs);
      const scoreA = 0.65 * a.confidence * weights[a.role] + 0.35 * (1 - distA / denom);
      const scoreB = 0.65 * b.confidence * weights[b.role] + 0.35 * (1 - distB / denom);
      return scoreB - scoreA || distA - distB || a.atUs - b.atUs;
    });
    const chosen: BarSnapResolution[] = [];
    for (const cand of ranked) {
      if (chosen.some((x) => Math.abs(x.atUs - cand.atUs) < minSep)) continue;
      const clampedAtUs = us(Math.min(geom.maxUs, Math.max(geom.minUs, cand.atUs)));
      chosen.push({ bar, atUs: clampedAtUs, candidate: cand, distanceUs: us(Math.abs(clampedAtUs - originUs)) });
      if (chosen.length >= limit) break;
    }
    chosen.sort((a, b) => a.distanceUs - b.distanceUs || b.candidate.confidence - a.candidate.confidence || a.atUs - b.atUs);
    return chosen;
  };

  return {
    before: pickDirection(beforePool, maxBefore),
    after: pickDirection(afterPool, maxAfter),
  };
}

function buildSoundBarEditOp(
  s: Sound,
  sc: Us,
  ec: Us,
  explicitEndKind: SoundEndKind | undefined,
  intent: ConstraintIntent | null,
  editedStart: boolean,
  editedEnd: boolean,
): DeltaOp {
  const deltaStart = sc - s.startUs;
  const deltaEnd = ec - s.endUs;
  const uniformShift = deltaStart === deltaEnd && deltaStart !== 0;
  let rawAnchors: SoundAnchor[];
  let endKind: SoundEndKind;
  const facetIntents: Partial<Record<SoundFacet, ConstraintIntent | null>> = {};

  if (uniformShift) {
    rawAnchors = s.anchors.map((a) => ({ ...a, atUs: us(Math.min(ec, Math.max(sc, a.atUs + deltaStart))) }));
    endKind = explicitEndKind ?? s.endKind;
    facetIntents.anchor = intent;
  } else {
    rawAnchors = s.anchors.map((a) => {
      if (editedStart && sc !== s.startUs && a.atUs === s.startUs) return { ...a, atUs: sc };
      if (editedEnd && ec !== s.endUs && a.role === "release" && a.atUs === s.endUs) return { ...a, atUs: ec };
      return { ...a, atUs: us(Math.min(ec, Math.max(sc, a.atUs))) };
    });
    endKind = editedEnd ? (explicitEndKind ?? "observed") : (explicitEndKind ?? s.endKind);
    if (editedStart || (!editedEnd && !editedStart)) facetIntents.anchor = intent;
    if (editedEnd) facetIntents.span = intent;
  }

  return {
    kind: "upsert_sound",
    id: s.id,
    startUs: sc,
    endUs: ec,
    endKind,
    provenanceKind: "user",
    anchors: sanitizeSoundAnchors(rawAnchors, sc),
    facetIntents,
  };
}

function boundingOfferRange(state: KernelState, offerIds: readonly OfferId[]): RangeUs {
  let [lo, hi] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (const id of offerIds) {
    const o = state.offers.get(id);
    if (o !== undefined) {
      if (o.scope.range.startUs < lo) lo = o.scope.range.startUs;
      if (o.scope.range.endUs > hi) hi = o.scope.range.endUs;
    }
  }
  return Number.isFinite(lo) && Number.isFinite(hi) ? rangeUs(lo, hi) : rangeUs(0, state.audio.durationUs);
}

export function createKernelSession(options: KernelSessionOptions) {
  const seedOpts = options.rootSegmentId !== undefined ? { rootSegmentId: options.rootSegmentId } : undefined;
  const seedState = createInitialKernelState(options.audio, seedOpts);
  const store = new ReactiveKernelStore(options.journal !== undefined && options.journal.length > 0 ? foldKernelJournal(options.audio, options.journal, seedOpts) : seedState);
  const triggers: SignalTrigger[] = [];
  const journalListeners = new Set<(entry: JournalEntry, index: number) => void>();
  const triggerListeners = new Set<(trigger: SignalTrigger) => void>();
  const computeStats = { constraints: 0, offerStates: 0 };

  const compileConstraints = createConstraintsSignal(store, () => { computeStats.constraints += 1; });
  const completionStatus = createCompletionSignal(store);
  const { offerStates, actionableOffers, proposalStates, actionableProposals } = createOfferSignals(store, () => { computeStats.offerStates += 1; });
  const allRecentEdits = store.createDerived(() => {
    store.traceSig(); store.retractedSig(); store.orphanedSig(); store.rejectionsSig();
    return extractRecentEdits(seedState, store.state);
  });
  const scheduler = new DagScheduler({
    audioHash: options.audio.audioHash,
    getCurrentState: () => store.state,
    getRecentEdits: () => allRecentEdits(),
    withReadTracking: (fn) => store.withReadTracking(fn),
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
    for (const fn of triggerListeners) fn(trig);
    return trig;
  };
  const commitUser = (label: string, ops: readonly DeltaOp[], prereqIds: readonly string[] = [], createdIds: readonly string[] = [], nextCounter = store.state.nextEntityCounter, allowResetProtected = false): TxId => {
    const { state: next, txId: tid } = commitTransaction(store.state, label, { ops }, allowResetProtected ? { kind: "user", allowResetProtected: true } : { kind: "user" }, prereqIds, createdIds, nextCounter);
    commitNextState(next);
    return tid;
  };

  if (options.journal === undefined || options.journal.length === 0) emitTrigger("song_open", rangeUs(0, options.audio.durationUs), "session_open");

  const session = {
    store, scheduler, compileConstraints, completionStatus, offerStates, actionableOffers, proposalStates, actionableProposals, computeStats,
    triggers: triggers as readonly SignalTrigger[],
    getState: () => store.state,
    getJournal: () => store.state.journal,
    getJournalCursor: () => store.state.journal.length,
    getJournalSlice: (fromCursor: number) => store.state.journal.slice(fromCursor),
    recentEdits: (maxCount?: number): readonly RecentEdit[] => {
      const all = allRecentEdits();
      return maxCount === undefined ? all : maxCount <= 0 ? [] : all.length > maxCount ? all.slice(all.length - maxCount) : all;
    },
    onJournalEntry(listener: (entry: JournalEntry, index: number) => void): () => void {
      journalListeners.add(listener);
      return () => { journalListeners.delete(listener); };
    },
    onTrigger(listener: (trigger: SignalTrigger) => void): () => void {
      triggerListeners.add(listener);
      return () => { triggerListeners.delete(listener); };
    },
    withReadTracking: <T>(fn: (reader: TrackedReader) => T) => store.withReadTracking(fn),
    dispose(): void { journalListeners.clear(); triggerListeners.clear(); scheduler.dispose(); },

    applyDraft(draft: DraftPayload): SignalTrigger {
      let counter = store.state.nextEntityCounter;
      const take = <K extends EntityKind>(k: K, exp?: string) => exp !== undefined ? ((counter = bumpEntityCounter(counter, exp)), entityId(k, exp)) : entityId(k, `e${counter++}`);
      const rootId = take("segment");
      const ops: DeltaOp[] = [{ kind: "reset_entities", rootSegmentId: rootId }];
      const created: string[] = [rootId];
      for (const s of draft.sounds ?? []) {
        const sid = take("sound", s.id); created.push(sid);
        ops.push({ kind: "upsert_sound", id: sid, startUs: s.startUs, endUs: s.endUs, endKind: s.endKind ?? "estimated", provenanceKind: "import", anchors: sanitizeSoundAnchors(s.anchors ?? [{ role: "transient_attack", atUs: s.startUs }], s.startUs) });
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

    /**
     * Places a flat materialized beat in the kernel.
     *
     * Note: when `door` and `intent` are both omitted, `intent` defaults to `"clamp"` strictly for
     * Quint ITF backward compatibility. Rough UI clicks/taps MUST pass `door: "coarse"` (or call
     * `placeCoarseBeat`) so they commit as `"observe"` and feed the upstream Human Intent
     * Interpretation Layer (not literal 1D Gaussian wells).
     */
    placeBeat(params: { id?: BeatId; atUs: Us; intent?: ConstraintIntent | null; door?: "coarse" | "free_pin"; flags?: BeatFlags; provenanceKind?: ProvenanceKind }) {
      const { id, nextCounter } = allocId("beat", params.id);
      const resolvedIntent = params.door !== undefined ? resolveBeatDoorPolicy(params.door).intent : (params.intent === undefined ? "clamp" : params.intent);
      const tid = commitUser("placeBeat", [{ kind: "upsert_beat", id, atUs: params.atUs, provenanceKind: params.provenanceKind ?? "user", intent: resolvedIntent, ...(params.flags !== undefined ? { flags: params.flags } : {}) }], [], [id], nextCounter);
      return { id, txId: tid, trigger: emitTrigger("micro_assist", rangeUs(params.atUs, params.atUs), "place_beat") };
    },

    /**
     * Places a rough UI beat via `door: "coarse"` (`intent: "observe"`, unbound).
     *
     * Feeds the upstream Human Intent Interpretation Layer (lifting edits into typed rhythm-grammar
     * soft constraints rather than literal 1D Gaussian wells) while allowing unchallenged solver
     * refinement.
     */
    placeCoarseBeat(params: { id?: BeatId; atUs: Us; flags?: BeatFlags; provenanceKind?: ProvenanceKind }) {
      return session.placeBeat({ ...params, door: "coarse" });
    },

    moveBeatCoarse(params: { id: BeatId; atUs: Us }) {
      return session.move({ kind: "beat", id: params.id, atUs: params.atUs, door: "coarse" });
    },

    /**
     * Places or moves a beat via `door: "free_pin"` (`intent: "clamp"`, `boundTo` cleared).
     *
     * Enforces an explicit `0 µs` non-snapback pin (blocking unchallenged offers via
     * `PROTECTED_CLAMP`) for virtual beats, weak-transient regions, or deliberate micro-timing feel.
     */
    freePinBeat(
      params:
        | { readonly id: BeatId; readonly atUs?: Us; readonly flags?: BeatFlags; readonly provenanceKind?: ProvenanceKind }
        | { readonly id?: BeatId; readonly atUs: Us; readonly flags?: BeatFlags; readonly provenanceKind?: ProvenanceKind },
    ): { id: BeatId; txId: TxId; changed: boolean; trigger?: SignalTrigger } {
      const st = store.state;
      if (params.id !== undefined && st.beats.has(params.id)) {
        const existing = st.beats.get(params.id)!;
        const targetAtUs = params.atUs !== undefined ? (params.atUs > st.audio.durationUs ? st.audio.durationUs : params.atUs) : existing.atUs;
        const bindingChanges = existing.boundTo !== undefined;
        const intentChanges = existing.intent !== "clamp" || existing.provenance.kind !== "user";
        const flagsChange = params.flags !== undefined && params.flags !== existing.flags;
        if (targetAtUs === existing.atUs && !bindingChanges && !intentChanges && !flagsChange) {
          return { id: existing.id, txId: st.nextTxId, changed: false };
        }
        const tid = commitUser(
          "freePinBeat",
          [{ kind: "upsert_beat", id: existing.id, atUs: targetAtUs, provenanceKind: params.provenanceKind ?? "user", intent: "clamp", boundTo: null, ...(params.flags !== undefined ? { flags: params.flags } : {}) }],
          [existing.id],
        );
        return {
          id: existing.id,
          txId: tid,
          changed: true,
          trigger: emitTrigger("micro_assist", rangeUs(Math.min(existing.atUs, targetAtUs), Math.max(existing.atUs, targetAtUs)), "free_pin_beat"),
        };
      }
      if (params.atUs === undefined) {
        throw new KernelError("MISSING_ENTITY", `Missing beat ${params.id}`);
      }
      const res = session.placeBeat({
        ...(params.id !== undefined ? { id: params.id } : {}),
        atUs: params.atUs,
        door: "free_pin",
        ...(params.flags !== undefined ? { flags: params.flags } : {}),
        ...(params.provenanceKind !== undefined ? { provenanceKind: params.provenanceKind } : {}),
      });
      return { id: res.id, txId: res.txId, changed: true, trigger: res.trigger };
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

    placeSound(params: { id?: SoundId; startUs: Us; endUs: Us; endKind?: SoundEndKind; anchors?: readonly SoundAnchor[]; characteristics?: SoundCharacteristics; voiceGroupId?: string; intent?: ConstraintIntent | null; facetIntents?: Partial<Record<SoundFacet, ConstraintIntent | null>> }) {
      const { id, nextCounter } = allocId("sound", params.id);
      const defaultAnchor = params.intent === undefined ? "clamp" : params.intent;
      const facetIntents: Partial<Record<SoundFacet, ConstraintIntent | null>> = { ...(defaultAnchor !== null ? { anchor: defaultAnchor } : {}), ...(params.facetIntents ?? {}) };
      const tid = commitUser("placeSound", [{
        kind: "upsert_sound", id, startUs: params.startUs, endUs: params.endUs, endKind: params.endKind ?? "estimated", provenanceKind: "user",
        anchors: sanitizeSoundAnchors(params.anchors ?? [{ role: "transient_attack", atUs: params.startUs }], params.startUs),
        ...(params.characteristics !== undefined ? { characteristics: params.characteristics } : {}),
        ...(params.voiceGroupId !== undefined ? { voiceGroupId: params.voiceGroupId } : {}),
        ...(Object.keys(facetIntents).length > 0 ? { facetIntents } : {}),
      }], [], [id], nextCounter);
      return { id, txId: tid, trigger: emitTrigger("micro_assist", rangeUs(params.startUs, params.endUs), "place_sound") };
    },

    placeBoundary(params: { id?: BoundaryId; atUs: Us; leftSegmentId?: SegmentId; rightSegmentId?: SegmentId; intent?: ConstraintIntent | null }) {
      let counter = store.state.nextEntityCounter;
      const take = <K extends "boundary" | "segment">(k: K, exp?: string) => exp !== undefined ? ((counter = bumpEntityCounter(counter, exp)), entityId(k, exp)) : entityId(k, `e${counter++}`);
      const [id, leftSegmentId, rightSegmentId] = [take("boundary", params.id), take("segment", params.leftSegmentId), take("segment", params.rightSegmentId)];
      const tid = commitUser("placeBoundary", [{ kind: "place_boundary", id, atUs: params.atUs, provenanceKind: "user", intent: params.intent === undefined ? "clamp" : params.intent, leftSegmentId, rightSegmentId }], [], [id, leftSegmentId, rightSegmentId], counter);
      return { id, leftSegmentId, rightSegmentId, txId: tid, trigger: emitTrigger("heavy_recompute", rangeUs(params.atUs, params.atUs), "place_boundary") };
    },

    /**
     * Moves an existing beat, unbeat, boundary, or parked `Sound` bar.
     *
     * Note: when `door` and `intent` are both omitted, `intent` defaults to `"clamp"` strictly for
     * Quint ITF backward compatibility. Rough UI beat drags MUST pass `door: "coarse"` (or call
     * `moveBeatCoarse`) so they commit as `"observe"` (clearing stale `boundTo`) and feed the
     * upstream Human Intent Interpretation Layer rather than literal 1D Gaussian wells.
     */
    move(
      target:
        | { readonly kind: "beat"; readonly id: BeatId; readonly atUs: Us; readonly intent?: ConstraintIntent | null; readonly unbind?: boolean; readonly door?: "coarse" | "free_pin" }
        | { readonly kind: "unbeat"; readonly id: UnbeatId; readonly atUs: Us; readonly intent?: ConstraintIntent | null }
        | { readonly kind: "boundary"; readonly id: BoundaryId; readonly atUs: Us; readonly intent?: ConstraintIntent | null }
        | { readonly kind: "sound"; readonly id: SoundId; readonly startUs?: Us; readonly endUs?: Us; readonly endKind?: SoundEndKind; readonly intent?: ConstraintIntent | null },
    ): { txId: TxId; changed: boolean; trigger?: SignalTrigger } {
      const st = store.state;
      const clamp = (v: Us): Us => (v > st.audio.durationUs ? st.audio.durationUs : v);
      const intent = target.intent === undefined ? "clamp" : target.intent;
      if (target.kind === "beat") {
        const b = st.beats.get(target.id);
        if (b === undefined) throw new KernelError("MISSING_ENTITY", `Missing beat ${target.id}`);
        const c = clamp(target.atUs);
        const policy = target.door !== undefined ? resolveBeatDoorPolicy(target.door) : undefined;
        const beatIntent = policy !== undefined ? policy.intent : intent;
        const shouldUnbind = target.unbind === true || (policy?.clearBinding ?? false);
        const intentExplicit = target.intent !== undefined || target.door !== undefined;
        const bindingChanges = shouldUnbind && b.boundTo !== undefined;
        const normalizedIntent = beatIntent === null ? undefined : beatIntent;
        const intentChanges = intentExplicit && (b.intent !== normalizedIntent || b.provenance.kind !== "user");
        return c === b.atUs && !intentChanges && !bindingChanges
          ? { txId: st.nextTxId, changed: false }
          : {
              txId: commitUser(
                "moveBeat",
                [{ kind: "upsert_beat", id: b.id, atUs: c, provenanceKind: "user", intent: beatIntent, ...(shouldUnbind ? { boundTo: null } : {}) }],
                [b.id],
              ),
              changed: true,
              trigger: emitTrigger("micro_assist", rangeUs(Math.min(b.atUs, c), Math.max(b.atUs, c)), "move_beat"),
            };
      }
      if (target.kind === "unbeat") {
        const u = st.unbeats.get(target.id);
        if (u === undefined) throw new KernelError("MISSING_ENTITY", `Missing unbeat ${target.id}`);
        const c = clamp(target.atUs);
        return c === u.atUs && target.intent === undefined
          ? { txId: st.nextTxId, changed: false }
          : { txId: commitUser("moveUnbeat", [{ kind: "upsert_unbeat", id: u.id, atUs: c, provenanceKind: "user", intent }], [u.id]), changed: true, trigger: emitTrigger("heavy_recompute", rangeUs(Math.min(u.atUs, c), Math.max(u.atUs, c)), "move_unbeat") };
      }
      if (target.kind === "boundary") {
        const bnd = st.boundaries.get(target.id);
        if (bnd === undefined) throw new KernelError("MISSING_ENTITY", `Missing boundary ${target.id}`);
        return target.atUs === bnd.atUs && target.intent === undefined
          ? { txId: st.nextTxId, changed: false }
          : { txId: commitUser("moveBoundary", [{ kind: "move_boundary", id: bnd.id, atUs: target.atUs, provenanceKind: "user", intent }], [bnd.id]), changed: true, trigger: emitTrigger("heavy_recompute", rangeUs(Math.min(bnd.atUs, target.atUs), Math.max(bnd.atUs, target.atUs)), "move_boundary") };
      }
      const s = st.sounds.get(target.id);
      if (s === undefined) throw new KernelError("MISSING_ENTITY", `Missing sound ${target.id}`);
      const sc = target.startUs !== undefined ? clamp(target.startUs) : s.startUs;
      const ec = target.endUs !== undefined ? clamp(target.endUs) : s.endUs;
      if (sc === s.startUs && ec === s.endUs && (target.endKind === undefined || target.endKind === s.endKind) && target.intent === undefined) {
        return { txId: st.nextTxId, changed: false };
      }
      const editedStart = target.startUs !== undefined && (sc !== s.startUs || target.endUs === undefined);
      const editedEnd = (target.endUs !== undefined && (ec !== s.endUs || target.startUs === undefined)) || (target.endKind !== undefined && target.endKind !== s.endKind);
      const op = buildSoundBarEditOp(s, sc, ec, target.endKind, intent, editedStart, editedEnd);
      const tid = commitUser("moveSound", [op], [s.id]);
      return {
        txId: tid,
        changed: true,
        trigger: emitTrigger("micro_assist", rangeUs(Math.min(s.startUs, sc), Math.max(s.endUs, ec)), "move_sound"),
      };
    },

    /**
     * Session facade over `resolveSemanticBarSnaps`.
     *
     * `sound_start` / `sound_end` targets are parked (`d-poc-before-kernel-trim-20261207`). Callers
     * and specialists MUST apply weak-transient confidence gating and abstain in favor of `Free Pin`
     * on soft-attack / low-salience audio (Probe 3 falsified naive onset snapping on weak transients).
     */
    suggestBarSnaps(bar: SnapBarTarget, snapOptions?: ResolveSemanticBarSnapsOptions): SemanticBarSnapsResult {
      return resolveSemanticBarSnaps(store.state, bar, snapOptions);
    },

    snap(input: SnapBarInput): SnapBarResult {
      const st = store.state;
      const bar = input.bar;
      const geom = getBarGeometry(st, bar);
      const intent = input.intent === undefined ? "clamp" : input.intent;

      let candidate: SnapCandidate;
      if ("soundId" in input) {
        const s = st.sounds.get(input.soundId);
        if (s === undefined) throw new KernelError("MISSING_ENTITY", `Missing sound ${input.soundId}`);
        if (geom.excludeSoundId === input.soundId) throw new KernelError("INVALID_OPERATION", `Cannot snap ${bar.kind} ${bar.id} to its own sound`);
        const role: SnapRole = input.anchorRole ?? (bar.kind === "sound_end" ? (s.anchors.find((a) => a.role === "release")?.role ?? s.anchors[0]?.role ?? "release") : (s.anchors[0]?.role ?? "transient_attack"));
        const anchorAtUs = input.anchorAtUs ?? s.anchors.find((a) => a.role === role)?.atUs ?? (bar.kind === "sound_end" ? s.endUs : s.startUs);
        candidate = { role, atUs: anchorAtUs, confidence: 1, soundId: s.id, spanEndUs: s.endUs };
      } else if ("candidate" in input) {
        if (geom.excludeSoundId !== undefined && input.candidate.soundId === geom.excludeSoundId) {
          throw new KernelError("INVALID_OPERATION", `Cannot snap ${bar.kind} ${bar.id} to its own sound`);
        }
        candidate = input.candidate;
      } else {
        const resolved = resolveBarSnap(st, bar, input);
        if (resolved === null) return { snapped: false, atUs: geom.currentAtUs, txId: st.nextTxId, createdSound: false };
        candidate = resolved.candidate;
      }

      const atUs = us(Math.min(geom.maxUs, Math.max(geom.minUs, candidate.atUs)));
      const persistedSoundId = candidate.soundId !== undefined && st.sounds.has(candidate.soundId) ? candidate.soundId : undefined;

      if (bar.kind === "beat") {
        if (persistedSoundId !== undefined) {
          const tid = commitUser("snapBeat", [{ kind: "upsert_beat", id: bar.id, atUs, provenanceKind: "user", intent, boundTo: { soundId: persistedSoundId, anchorRole: candidate.role, anchorAtUs: atUs } }], [bar.id, persistedSoundId]);
          return { snapped: true, atUs, txId: tid, soundId: persistedSoundId, createdSound: false, trigger: emitTrigger("micro_assist", rangeUs(atUs, atUs), "snap_beat") };
        }
        const dur = st.audio.durationUs;
        const [startUs, endUs] = atUs === dur ? [us(dur - 1), dur] : [atUs, us(Math.min(dur, Math.max(atUs + 1, candidate.spanEndUs ?? atUs + 50_000)))];
        const { id: soundId, nextCounter } = allocId("sound", candidate.soundId);
        const tid = commitUser("snapBeat", [
          { kind: "upsert_sound", id: soundId, startUs, endUs, endKind: "estimated", provenanceKind: "user", anchors: [{ role: candidate.role, atUs, confidence: candidate.confidence }] },
          { kind: "upsert_beat", id: bar.id, atUs, provenanceKind: "user", intent, boundTo: { soundId, anchorRole: candidate.role, anchorAtUs: atUs } },
        ], [bar.id], [soundId], nextCounter);
        return { snapped: true, atUs, txId: tid, soundId, createdSound: true, trigger: emitTrigger("micro_assist", rangeUs(startUs, endUs), "snap_beat") };
      }

      if (bar.kind === "boundary") {
        const bnd = st.boundaries.get(bar.id)!;
        const tid = commitUser("snapBoundary", [{ kind: "move_boundary", id: bar.id, atUs, provenanceKind: "user", intent }], [bar.id]);
        return {
          snapped: true,
          atUs,
          txId: tid,
          ...(persistedSoundId !== undefined ? { soundId: persistedSoundId } : {}),
          createdSound: false,
          trigger: emitTrigger("heavy_recompute", rangeUs(Math.min(bnd.atUs, atUs), Math.max(bnd.atUs, atUs)), "snap_boundary"),
        };
      }

      const s = st.sounds.get(bar.id)!;
      const [sc, ec] = bar.kind === "sound_start" ? [atUs, s.endUs] : [s.startUs, atUs];
      const op = buildSoundBarEditOp(s, sc, ec, bar.kind === "sound_end" ? "observed" : undefined, intent, bar.kind === "sound_start", bar.kind === "sound_end");
      const tid = commitUser(bar.kind === "sound_start" ? "snapSoundStart" : "snapSoundEnd", [op], [s.id]);
      return {
        snapped: true,
        atUs,
        txId: tid,
        ...(persistedSoundId !== undefined ? { soundId: persistedSoundId } : {}),
        createdSound: false,
        trigger: emitTrigger("micro_assist", rangeUs(Math.min(s.startUs, sc), Math.max(s.endUs, ec)), bar.kind === "sound_start" ? "snap_sound_start" : "snap_sound_end"),
      };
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
      const range = intentTargetRange(store.state, target);
      const tid = commitUser("setIntent", [{ kind: "set_intent", targetKind: target.kind, id: target.id, intent: explicitIntent ?? target.intent ?? "clamp", ...(target.kind === "sound" ? { facet: target.facet } : {}) }], [target.id]);
      return { txId: tid, trigger: emitTrigger("heavy_recompute", range, "set_intent") };
    },

    clearIntent(target: IntentTarget) {
      const range = intentTargetRange(store.state, target);
      const tid = commitUser("clearIntent", [{ kind: "set_intent", targetKind: target.kind, id: target.id, intent: null, ...(target.kind === "sound" ? { facet: target.facet } : {}) }], [target.id]);
      return { txId: tid, trigger: emitTrigger("heavy_recompute", range, "clear_intent") };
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

    keep<T extends { readonly kind: "segment"; readonly segmentId: SegmentId; readonly approvalId?: ApprovalId } | { readonly kind: "span"; readonly id?: SpanId; readonly startUs: Us; readonly endUs: Us; readonly approvalId?: ApprovalId }>(
      target: T,
    ): { txId: TxId; id: T extends { readonly kind: "segment" } ? SegmentId : SpanId; trigger: SignalTrigger } {
      const st = store.state;
      const approval = { id: target.approvalId ?? entityId("approval", `app_${st.nextTxId}`), txId: st.nextTxId, createdAtRev: st.nextRevision };
      if (target.kind === "segment") {
        const seg = findSegment(st, target.segmentId);
        if (seg === undefined) throw new KernelError("MISSING_ENTITY", `Missing segment ${target.segmentId}`);
        const tid = commitUser("keepSegment", [{ kind: "update_segment", id: target.segmentId, approval }], [target.segmentId]);
        const trigger = emitTrigger("heavy_recompute", rangeUs(seg.startUs, seg.endUs), "keep_segment");
        return { txId: tid, id: target.segmentId, trigger } as { txId: TxId; id: T extends { readonly kind: "segment" } ? SegmentId : SpanId; trigger: SignalTrigger };
      }
      const { id: spanId, nextCounter } = allocId("span", target.id);
      const exists = st.spans.has(spanId);
      const tid = commitUser("keepSpan", [{ kind: "upsert_span", id: spanId, startUs: target.startUs, endUs: target.endUs, policy: "keep", approval }], exists ? [spanId] : [], exists ? [] : [spanId], nextCounter);
      const trigger = emitTrigger("heavy_recompute", rangeUs(target.startUs, target.endUs), "keep_span");
      return { txId: tid, id: spanId, trigger } as { txId: TxId; id: T extends { readonly kind: "segment" } ? SegmentId : SpanId; trigger: SignalTrigger };
    },

    free(target: { readonly kind: "segment"; readonly segmentId: SegmentId; readonly setFreeRegime?: boolean } | { readonly kind: "span"; readonly spanId: SpanId } | { readonly kind: "span"; readonly id?: SpanId; readonly startUs: Us; readonly endUs: Us }) {
      const st = store.state;
      if (target.kind === "segment") {
        const seg = findSegment(st, target.segmentId);
        if (!seg) throw new KernelError("MISSING_ENTITY", `Missing segment ${target.segmentId}`);
        const tid = commitUser("freeSegment", [{ kind: "update_segment", id: target.segmentId, approval: null, ...(target.setFreeRegime === true ? { regime: "free" } : {}) }], [target.segmentId]);
        return { txId: tid, id: target.segmentId, trigger: emitTrigger("heavy_recompute", rangeUs(seg.startUs, seg.endUs), "free_segment") };
      }
      if ("spanId" in target) {
        const sp = st.spans.get(target.spanId);
        if (sp === undefined) throw new KernelError("MISSING_ENTITY", `Missing span ${target.spanId}`);
        const tid = commitUser("freeSpan", [{ kind: "upsert_span", id: sp.id, startUs: sp.startUs, endUs: sp.endUs, policy: "free", approval: null }], [sp.id]);
        return { txId: tid, id: sp.id, trigger: emitTrigger("heavy_recompute", rangeUs(sp.startUs, sp.endUs), "free_span") };
      }
      const existingExact = target.id !== undefined ? st.spans.get(target.id) : Array.from(st.spans.values()).find((p) => p.startUs === target.startUs && p.endUs === target.endUs);
      if (existingExact !== undefined) {
        const tid = commitUser("freeSpan", [{ kind: "upsert_span", id: existingExact.id, startUs: target.startUs, endUs: target.endUs, policy: "free", approval: null }], [existingExact.id]);
        return { txId: tid, id: existingExact.id, trigger: emitTrigger("heavy_recompute", rangeUs(target.startUs, target.endUs), "free_span") };
      }
      const { id: spanId, nextCounter } = allocId("span", target.id);
      const tid = commitUser("freeSpan", [{ kind: "upsert_span", id: spanId, startUs: target.startUs, endUs: target.endUs, policy: "free", approval: null }], [], [spanId], nextCounter);
      return { txId: tid, id: spanId, trigger: emitTrigger("heavy_recompute", rangeUs(target.startUs, target.endUs), "free_span") };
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
      const rawRecords: PublishedOfferRecord[] = [];
      const suppressedIds = new Set<OfferId>();
      for (const inp of inputs) {
        const oid = inp.id !== undefined ? ((counter = bumpEntityCounter(counter, inp.id)), inp.id) : entityId("offer", `e${counter++}`);
        counter = bumpCounterForOps(counter, inp.delta.ops);
        if (isOfferSuppressed(inp.delta.ops, st)) {
          suppressedIds.add(oid);
          continue;
        }
        const scope = normalizeOfferScope(st.audio, inp.scope);
        const autoSup = inp.supersedeSameScope === true
          ? Array.from(st.offers.values()).filter((p) => p.status === "pending" && p.scope.kind === scope.kind && p.scope.range.startUs === scope.range.startUs && p.scope.range.endUs === scope.range.endUs).map((p) => p.id)
          : [];
        rawRecords.push({
          id: oid, scope, lane: inp.lane ?? "heavy_recompute", delta: inp.delta, readStamp: inp.readStamp,
          dependsOn: [...(inp.dependsOn ?? [])], conflictsWith: [...(inp.conflictsWith ?? [])],
          supersedes: Array.from(new Set([...(inp.supersedes ?? []), ...autoSup])), challenges: [...(inp.challenges ?? [])],
          ...(inp.alternativeGroup !== undefined ? { alternativeGroup: inp.alternativeGroup } : {}),
          ...(inp.summary !== undefined ? { summary: inp.summary } : {}),
        });
      }
      if (suppressedIds.size > 0) {
        for (let changed = true; changed; ) {
          changed = false;
          for (const rec of rawRecords) {
            if (!suppressedIds.has(rec.id) && rec.dependsOn.some((d) => suppressedIds.has(d))) {
              suppressedIds.add(rec.id);
              changed = true;
            }
          }
        }
      }
      const records = suppressedIds.size > 0
        ? rawRecords
            .filter((r) => !suppressedIds.has(r.id))
            .map((r) => ({ ...r, conflictsWith: r.conflictsWith.filter((c) => !suppressedIds.has(c)), supersedes: r.supersedes.filter((s) => !suppressedIds.has(s)) }))
        : rawRecords;
      if (records.length === 0) return [];
      const { state: next, published } = applyPublishOffersRecords(st, records, undefined, counter);
      commitNextState(next);
      return published;
    },

    publishProposals(drafts: readonly ProposalDraft[], defaultReadStamp?: ReadStamp): readonly OfferProposal[] {
      const st = store.state;
      let counter = st.nextEntityCounter;
      const rawRecords: PublishedOfferRecord[] = [];
      const suppressedIds = new Set<OfferId>();
      const rawProposals: Array<{ proposal: OfferProposal; hadDrafts: boolean }> = [];

      const compileOfferDraft = (inp: OfferDraft, lane: SignalLane, defaultScope: OfferScope, fallbackStamp: ReadStamp): OfferId | null => {
        const oid = inp.id !== undefined ? ((counter = bumpEntityCounter(counter, inp.id)), inp.id) : entityId("offer", `e${counter++}`);
        counter = bumpCounterForOps(counter, inp.delta.ops);
        if (isOfferSuppressed(inp.delta.ops, st)) {
          suppressedIds.add(oid);
          return null;
        }
        const scope = inp.scope ?? defaultScope;
        const autoSup = inp.supersedeSameScope === true
          ? Array.from(st.offers.values()).filter((p) => p.status === "pending" && p.scope.kind === scope.kind && p.scope.range.startUs === scope.range.startUs && p.scope.range.endUs === scope.range.endUs).map((p) => p.id)
          : [];
        rawRecords.push({
          id: oid,
          scope,
          lane,
          delta: inp.delta,
          readStamp: inp.readStamp ?? fallbackStamp,
          dependsOn: [...(inp.dependsOn ?? [])],
          conflictsWith: [...(inp.conflictsWith ?? [])],
          supersedes: Array.from(new Set([...(inp.supersedes ?? []), ...autoSup])),
          challenges: [...(inp.challenges ?? [])],
          ...(inp.alternativeGroup !== undefined ? { alternativeGroup: inp.alternativeGroup } : {}),
          ...(inp.summary !== undefined ? { summary: inp.summary } : {}),
        });
        return oid;
      };

      const compileGroupDraft = (gd: OfferGroupDraft, lane: SignalLane, parentScope: OfferScope, fallbackStamp: ReadStamp): { group: OfferGroup; hadDrafts: boolean } => {
        const gid = gd.id !== undefined ? ((counter = bumpEntityCounter(counter, gd.id)), gd.id) : entityId("offer_group", `e${counter++}`);
        const groupScope = gd.scope ?? parentScope;
        const offerIds: OfferId[] = [...(gd.offerIds ?? [])];
        let hadDrafts = (gd.offers?.length ?? 0) > 0 || offerIds.length > 0;
        for (const od of gd.offers ?? []) {
          const oid = compileOfferDraft(od, lane, groupScope, fallbackStamp);
          if (oid !== null) offerIds.push(oid);
        }
        const childGroups: OfferGroup[] = [];
        for (const cg of gd.groups ?? []) {
          const compiledChild = compileGroupDraft(cg, lane, groupScope, fallbackStamp);
          if (compiledChild.hadDrafts) hadDrafts = true;
          if (!compiledChild.hadDrafts || compiledChild.group.offerIds.length > 0 || (compiledChild.group.groups?.length ?? 0) > 0) {
            childGroups.push(compiledChild.group);
          }
        }
        return {
          hadDrafts,
          group: {
            id: gid,
            offerIds,
            ...(gd.kind !== undefined ? { kind: gd.kind } : {}),
            ...(gd.label !== undefined ? { label: gd.label } : {}),
            ...(gd.scope !== undefined ? { scope: gd.scope } : {}),
            ...(gd.alternativeGroup !== undefined ? { alternativeGroup: gd.alternativeGroup } : {}),
            ...(childGroups.length > 0 ? { groups: childGroups } : {}),
          },
        };
      };

      const proposalHasPendingLeaf = (p: OfferProposal): boolean => {
        const checkGroup = (g: OfferGroup): boolean =>
          g.offerIds.some((id) => st.offers.get(id)?.status === "pending") || (g.groups ?? []).some(checkGroup);
        return p.offerIds.some((id) => st.offers.get(id)?.status === "pending") || p.groups.some(checkGroup);
      };

      for (const draft of drafts) {
        const pid = draft.id !== undefined ? ((counter = bumpEntityCounter(counter, draft.id)), draft.id) : entityId("offer_proposal", `e${counter++}`);
        const lane: SignalLane = draft.lane ?? "heavy_recompute";
        const propScope = normalizeOfferScope(st.audio, draft.scope);
        const fallbackStamp: ReadStamp = draft.readStamp ?? defaultReadStamp ?? { layers: {}, entities: {} };
        const offerIds: OfferId[] = [...(draft.offerIds ?? [])];
        let hadDrafts = (draft.offers?.length ?? 0) > 0 || offerIds.length > 0;
        for (const od of draft.offers ?? []) {
          const oid = compileOfferDraft(od, lane, propScope, fallbackStamp);
          if (oid !== null) offerIds.push(oid);
        }
        const groups: OfferGroup[] = [];
        for (const gd of draft.groups ?? []) {
          const compiledGroup = compileGroupDraft(gd, lane, propScope, fallbackStamp);
          if (compiledGroup.hadDrafts) hadDrafts = true;
          if (!compiledGroup.hadDrafts || compiledGroup.group.offerIds.length > 0 || (compiledGroup.group.groups?.length ?? 0) > 0) {
            groups.push(compiledGroup.group);
          }
        }
        if (hadDrafts && offerIds.length === 0 && groups.length === 0) continue;

        const autoSupProps: OfferProposalId[] = draft.supersedeSameScope === true
          ? Array.from(st.offerProposals.values())
              .filter((p) => p.scope.kind === propScope.kind && p.scope.range.startUs === propScope.range.startUs && p.scope.range.endUs === propScope.range.endUs && proposalHasPendingLeaf(p))
              .map((p) => p.id)
          : [];
        const supersedesProposals = Array.from(new Set([...(draft.supersedesProposals ?? []), ...autoSupProps]));

        rawProposals.push({
          hadDrafts,
          proposal: {
            id: pid,
            lane,
            scope: propScope,
            offerIds,
            groups,
            ...(draft.summary !== undefined ? { summary: draft.summary } : {}),
            ...(draft.alternativeGroup !== undefined ? { alternativeGroup: draft.alternativeGroup } : {}),
            ...(supersedesProposals.length > 0 ? { supersedesProposals } : {}),
          },
        });
      }

      if (suppressedIds.size > 0) {
        for (let changed = true; changed; ) {
          changed = false;
          for (const rec of rawRecords) {
            if (!suppressedIds.has(rec.id) && rec.dependsOn.some((d) => suppressedIds.has(d))) {
              suppressedIds.add(rec.id);
              changed = true;
            }
          }
        }
      }
      const records = suppressedIds.size > 0
        ? rawRecords
            .filter((r) => !suppressedIds.has(r.id))
            .map((r) => ({ ...r, conflictsWith: r.conflictsWith.filter((c) => !suppressedIds.has(c)), supersedes: r.supersedes.filter((s) => !suppressedIds.has(s)) }))
        : rawRecords;

      const pruneGroup = (g: OfferGroup): OfferGroup | null => {
        const nextOfferIds = g.offerIds.filter((id) => !suppressedIds.has(id));
        const nextChildGroups = (g.groups ?? []).map(pruneGroup).filter((cg): cg is OfferGroup => cg !== null);
        if (nextOfferIds.length === 0 && nextChildGroups.length === 0 && (g.offerIds.length > 0 || (g.groups?.length ?? 0) > 0)) {
          return null;
        }
        const { groups: _oldGroups, ...rest } = g;
        return { ...rest, offerIds: nextOfferIds, ...(nextChildGroups.length > 0 ? { groups: nextChildGroups } : {}) };
      };

      const proposals: OfferProposal[] = [];
      for (const { proposal, hadDrafts } of rawProposals) {
        if (suppressedIds.size === 0) {
          proposals.push(proposal);
          continue;
        }
        const nextOfferIds = proposal.offerIds.filter((id) => !suppressedIds.has(id));
        const nextGroups = proposal.groups.map(pruneGroup).filter((g): g is OfferGroup => g !== null);
        if (hadDrafts && nextOfferIds.length === 0 && nextGroups.length === 0) continue;
        proposals.push({ ...proposal, offerIds: nextOfferIds, groups: nextGroups });
      }

      if (records.length === 0 && proposals.length === 0) return [];
      const { state: next, publishedProposals } = applyPublishOffersRecords(st, records, proposals, counter);
      commitNextState(next);
      return publishedProposals;
    },

    publishProposal(draft: ProposalDraft, defaultReadStamp?: ReadStamp): OfferProposal | undefined {
      return session.publishProposals([draft], defaultReadStamp)[0];
    },

    validateOffers(offerIds: readonly OfferId[], authorizations: readonly ChallengeAuthorization[] = []): OfferValidationResult {
      return validateOffersInState(store.state, offerIds, authorizations);
    },
    validateOffer(offerId: OfferId, authorizations: readonly ChallengeAuthorization[] = []): OfferValidationResult {
      return session.validateOffers([offerId], authorizations);
    },

    previewOffers(offerIds: readonly OfferId[], authorizations: readonly ChallengeAuthorization[] = []): OfferPreview {
      return previewOffersInState(store.state, offerIds, authorizations);
    },
    previewOffer(offerId: OfferId, authorizations: readonly ChallengeAuthorization[] = []): OfferPreview {
      return session.previewOffers([offerId], authorizations);
    },

    acceptOffers(offerIds: readonly OfferId[], authorizations: readonly ChallengeAuthorization[] = []) {
      const { state: next, txId: tid, acceptedOfferIds } = applyAcceptOffersInState(store.state, offerIds, authorizations);
      commitNextState(next);
      const trigger = emitTrigger("heavy_recompute", boundingOfferRange(next, acceptedOfferIds), "accept_offers");
      return { txId: tid, acceptedOfferIds, trigger };
    },
    acceptOffer(offerId: OfferId, authorizations: readonly ChallengeAuthorization[] = []) {
      return session.acceptOffers([offerId], authorizations);
    },

    rejectOffers(offerIds: readonly OfferId[]) {
      const next = applyRejectOffersInState(store.state, offerIds);
      commitNextState(next);
      const uniqueIds = Array.from(new Set(offerIds));
      const lane: SignalLane = uniqueIds.length > 0 && uniqueIds.every((id) => next.offers.get(id)?.lane === "micro_assist") ? "micro_assist" : "heavy_recompute";
      const trigger = emitTrigger(lane, boundingOfferRange(next, uniqueIds), "reject_offers");
      return { rejectedOfferIds: uniqueIds as readonly OfferId[], trigger };
    },
    rejectOffer(offerId: OfferId) {
      return session.rejectOffers([offerId]);
    },

    unrejectOffers(offerIds: readonly OfferId[]) {
      const next = applyUnrejectOffersInState(seedState, store.state, offerIds);
      commitNextState(next);
      const uniqueIds = Array.from(new Set(offerIds));
      const lane: SignalLane = uniqueIds.length > 0 && uniqueIds.every((id) => next.offers.get(id)?.lane === "micro_assist") ? "micro_assist" : "heavy_recompute";
      const trigger = emitTrigger(lane, boundingOfferRange(next, uniqueIds), "unreject_offers");
      return { unrejectedOfferIds: uniqueIds as readonly OfferId[], trigger };
    },
    unrejectOffer(offerId: OfferId) {
      return session.unrejectOffers([offerId]);
    },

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

  return session;
}

export type KernelSession = ReturnType<typeof createKernelSession>;
