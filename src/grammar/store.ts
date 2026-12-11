// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

import { createInitialKernelState } from "../kernel/engine.ts";
import type { DagNodeId } from "../kernel/scheduler.ts";
import { type KernelSession, type SnapBarInput, createKernelSession } from "../primitives/session.ts";
import {
  type ExpandBoundedScopeOptions,
  type ScopeClipLeftReason,
  type ScopeClipRightReason,
  computeCompletionStatus,
  expandBoundedScope,
} from "../signals/constraints.ts";
import { extractRejectedGrammarSignatures, isGrammarOfferTabued } from "../signals/tabu.ts";
import {
  type AudioBinding,
  type BeatFlags,
  type BeatId,
  type BoundaryId,
  type ChallengeAuthorization,
  type ConstraintIntent,
  type KernelState,
  type OfferGroup,
  type OfferGroupDraft,
  type OfferGroupId,
  type OfferId,
  type OfferProposal,
  type OfferProposalId,
  type OfferScopeKind,
  type ProposalDraft,
  type RangeUs,
  type ReadStamp,
  type SegmentId,
  type SignalLane,
  type TxId,
  type UnbeatId,
  type Us,
  entityId,
  rangeUs,
  us,
} from "../types/index.ts";
import { type RenderGrammarToKernelDeltaOptions, renderGrammarToKernelDelta } from "./delta.ts";
import { type BuildGrammarSolveRequestOptions, buildGrammarSolveRequest } from "./request.ts";
import {
  type AltReadingSummary,
  type CueSnapLock,
  DEFAULT_UNBEAT_HARD_RADIUS_US,
  type FreePinLock,
  type GrammarHypothesisSignature,
  type GrammarSolveRequest,
  type KeepVerifiedLayer,
  type L1BeatKeyframe,
  type L1TimelineElement,
  type L3HardLocks,
  type L3KeepLock,
  type OfferGrammarPayload,
  type OfferGroupCandidateWire,
  RHYTHM_GRAMMAR_IR_VERSION,
  type RhythmGrammarDocument,
  type UnbeatLock,
  createEmptyGrammarDocument,
  normalizeGrammarDocument,
  normalizeGrammarSignature,
} from "./types.ts";

/**
 * Full DAG target set for `C5` rhythm-grammar solves, fixing Seam-3 so `micro_assist` beat-door
 * triggers (`placeCoarseBeat`, `moveBeatCoarse`, `freePinBeat`, `cueSnapBeat`) never get dropped
 * by `LANE_TARGETS["micro_assist"]` while preserving Quint `scheduler.qnt` defaults intact.
 */
export const GRAMMAR_SOLVE_DAG_TARGETS: readonly DagNodeId[] = [
  "evidence",
  "landmarks",
  "sounds",
  "segmentation",
  "progression",
  "propagation",
];

export interface GrammarSolveTrigger {
  readonly lane: SignalLane;
  readonly triggerRange: RangeUs;
  readonly scope: RangeUs;
  readonly clippedLeftBy: ScopeClipLeftReason;
  readonly clippedRightBy: ScopeClipRightReason;
  readonly targets: readonly DagNodeId[];
  readonly reason: string;
}

export interface ComputeGrammarSolveTriggerOptions {
  readonly radiusUs?: Us | number;
  readonly clipToSegment?: boolean;
  readonly clipToClampedBoundary?: boolean;
}

export function computeGrammarSolveTrigger(
  state: KernelState,
  triggerRange: RangeUs,
  reason: string,
  lane: SignalLane = "heavy_recompute",
  options?: ComputeGrammarSolveTriggerOptions,
): GrammarSolveTrigger | null {
  const expandOpts: ExpandBoundedScopeOptions = {
    clipToSegment: options?.clipToSegment ?? false,
    clipToClampedBoundary: options?.clipToClampedBoundary ?? true,
    ...(options?.radiusUs !== undefined ? { radiusUs: options.radiusUs } : {}),
  };
  const expanded = expandBoundedScope(state, triggerRange, expandOpts);
  if (expanded === null) return null;
  return {
    lane,
    triggerRange,
    scope: expanded.scope,
    clippedLeftBy: expanded.clippedLeftBy,
    clippedRightBy: expanded.clippedRightBy,
    targets: GRAMMAR_SOLVE_DAG_TARGETS,
    reason,
  };
}

export interface GrammarSidebandState {
  readonly offerPayloads: ReadonlyMap<OfferId, OfferGrammarPayload>;
  readonly proposalAltReadings?: ReadonlyMap<OfferProposalId, readonly AltReadingSummary[]>;
  readonly keepVerifiedLayersByTx?: ReadonlyMap<
    TxId,
    { readonly range: RangeUs; readonly verifiedLayers: readonly KeepVerifiedLayer[] }
  >;
}

export interface FoldedGrammarResult {
  readonly doc: RhythmGrammarDocument;
  readonly altReadings: readonly AltReadingSummary[];
  readonly activeKeepLayers: ReadonlyArray<{ readonly range: RangeUs; readonly verifiedLayers: readonly KeepVerifiedLayer[] }>;
}

/**
 * Pure counter-stripped synchronization of a `RhythmGrammarDocument`'s `l3HardLocks` and
 * `l1Timeline` lock markers against current `KernelState`.
 *
 * - Strips monotonic EntityIds/TxIds/Revisions using canonical coordinate IDs (`fp_<atUs>`,
 *   `cs_<atUs>`, `ub_<atUs>`) so out-of-order retractions guarantee bit-exact `0.0` contamination.
 * - Drops/unlocks any `L3KeepLock` no longer covered by current `KernelState` `Keep` ranges
 *   (e.g. after `freeRange` or `retract`), while preserving already-materialized still-active
 *   `L3KeepLock`s intact so `lock_keep_span` is invoked only on newly added `Keep` spans.
 */
export function syncDocumentHardLocksWithKernelState(
  doc: RhythmGrammarDocument,
  state: KernelState,
): RhythmGrammarDocument {
  const { keptRanges } = computeCompletionStatus(state);

  const retainedKeepLocks: L3KeepLock[] = [];
  const droppedKeepIds = new Set<string>();
  for (const kl of doc.l3HardLocks.keepLocks) {
    const stillKept = keptRanges.some((k) => k.startUs <= kl.rangeUs[0] && kl.rangeUs[1] <= k.endUs);
    if (stillKept) {
      retainedKeepLocks.push(kl);
    } else {
      droppedKeepIds.add(kl.id);
    }
  }
  retainedKeepLocks.sort(
    (a, b) => a.rangeUs[0] - b.rangeUs[0] || a.rangeUs[1] - b.rangeUs[1] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  const activeFreePinByAtUs = new Map<number, FreePinLock>();
  const activeCueSnapByAtUs = new Map<number, CueSnapLock>();
  const sortedBeats = Array.from(state.beats.values()).sort((a, b) => a.atUs - b.atUs);
  for (const b of sortedBeats) {
    if (b.intent !== "clamp") continue;
    if (b.boundTo === undefined) {
      if (!activeFreePinByAtUs.has(b.atUs)) {
        activeFreePinByAtUs.set(b.atUs, { beatId: `fp_${b.atUs}`, atUs: b.atUs });
      }
    } else if (!activeCueSnapByAtUs.has(b.atUs)) {
      activeCueSnapByAtUs.set(b.atUs, { beatId: `cs_${b.atUs}`, atUs: b.atUs, role: b.boundTo.anchorRole });
    }
  }

  // Only retain FreePin / CueSnap locks on `baseDoc.l3HardLocks` that are ALREADY materialized
  // in `doc.l1Timeline` (unmaterialized newly-added pins travel via `activeDoors` so `raw_doc`
  // remains 100% valid before frozen `materialize_hard_locks` runs `lock_keep_span(raw_doc)`!).
  const materializedAtUs = new Set<number>();
  for (const el of doc.l1Timeline) {
    if (el.kind === "standalone_beat") {
      materializedAtUs.add(el.atUs);
    } else if (el.kind === "pulse_epoch") {
      for (const kf of el.keyframes) materializedAtUs.add(kf.atUs);
    }
  }

  const freePins = Array.from(activeFreePinByAtUs.values())
    .filter((fp) => materializedAtUs.has(fp.atUs))
    .sort((a, b) => a.atUs - b.atUs);
  const cueSnaps = Array.from(activeCueSnapByAtUs.values())
    .filter((cs) => materializedAtUs.has(cs.atUs))
    .sort((a, b) => a.atUs - b.atUs);

  // Retain only already-present unbeatLocks that are still active in `state.unbeats`;
  // newly-added Unbeats travel via `activeDoors.unbeats` so `raw_doc` never fails `validate_ir`
  // before `solve_grammar_c5` solves around them.
  const activeUnbeatTimes = new Set<number>(Array.from(state.unbeats.values(), (u) => u.atUs as number));
  const retainedUnbeatByAtUs = new Map<number, UnbeatLock>();
  for (const ub of doc.l3HardLocks.unbeatLocks) {
    if (activeUnbeatTimes.has(ub.atUs) && !retainedUnbeatByAtUs.has(ub.atUs)) {
      retainedUnbeatByAtUs.set(ub.atUs, {
        unbeatId: `ub_${ub.atUs}`,
        atUs: ub.atUs,
        hardRadiusUs: ub.hardRadiusUs ?? us(DEFAULT_UNBEAT_HARD_RADIUS_US),
      });
    }
  }
  const unbeatLocks = Array.from(retainedUnbeatByAtUs.values()).sort((a, b) => a.atUs - b.atUs);

  const clampedBoundariesUs = Array.from(
    new Set(
      Array.from(state.boundaries.values())
        .filter((b) => b.intent === "clamp")
        .map((b) => b.atUs),
    ),
  ).sort((a, b) => a - b);

  const syncKeyframe = (kf: L1BeatKeyframe, wasUnlockedFromKeep: boolean): L1BeatKeyframe => {
    const isFp = activeFreePinByAtUs.has(kf.atUs);
    const isCs = !isFp && activeCueSnapByAtUs.has(kf.atUs);
    let nextLockKind = kf.lockKind;
    let nextPinnedId = kf.pinnedBeatId;

    if (wasUnlockedFromKeep && (nextLockKind === "keep_boundary" || nextLockKind === "keep_interior")) {
      nextLockKind = undefined;
    }

    if (isFp) {
      nextPinnedId = `fp_${kf.atUs}`;
      if (nextLockKind === undefined || nextLockKind === "none" || nextLockKind === "cue_snap") {
        nextLockKind = "free_pin";
      }
    } else if (isCs) {
      nextPinnedId = `cs_${kf.atUs}`;
      if (nextLockKind === undefined || nextLockKind === "none" || nextLockKind === "free_pin") {
        nextLockKind = "cue_snap";
      }
    } else {
      if (nextLockKind === "free_pin" || nextLockKind === "cue_snap") nextLockKind = undefined;
      if (nextPinnedId !== undefined && nextPinnedId !== null) nextPinnedId = null;
    }

    const {
      pinnedBeatId: _oldPin,
      lockKind: _oldLock,
      pinnedRightSlopeUsPerBeat: _oldRs,
      pinnedNextLeftSlopeUsPerBeat: _oldLs,
      ...rest
    } = kf;

    return {
      ...rest,
      ...(!wasUnlockedFromKeep && kf.pinnedRightSlopeUsPerBeat !== undefined
        ? { pinnedRightSlopeUsPerBeat: kf.pinnedRightSlopeUsPerBeat }
        : {}),
      ...(!wasUnlockedFromKeep && kf.pinnedNextLeftSlopeUsPerBeat !== undefined
        ? { pinnedNextLeftSlopeUsPerBeat: kf.pinnedNextLeftSlopeUsPerBeat }
        : {}),
      ...(nextPinnedId !== undefined && nextPinnedId !== null ? { pinnedBeatId: nextPinnedId } : {}),
      ...(nextLockKind !== undefined && nextLockKind !== "none" ? { lockKind: nextLockKind } : {}),
    };
  };

  const nextTimeline: L1TimelineElement[] = doc.l1Timeline.map((el) => {
    const unlockedKeep = el.lockedByKeepSpanId !== undefined && el.lockedByKeepSpanId !== null && droppedKeepIds.has(el.lockedByKeepSpanId);
    if (el.kind === "break_span") {
      if (!unlockedKeep) return el;
      const { lockedByKeepSpanId: _drop, ...rest } = el;
      return rest;
    }
    if (el.kind === "standalone_beat") {
      const isFp = activeFreePinByAtUs.has(el.atUs);
      const isCs = !isFp && activeCueSnapByAtUs.has(el.atUs);
      let nextLockKind = el.lockKind;
      let nextPinnedId = el.pinnedBeatId;
      if (unlockedKeep && (nextLockKind === "keep_boundary" || nextLockKind === "keep_interior")) {
        nextLockKind = undefined;
      }
      if (isFp) {
        nextPinnedId = `fp_${el.atUs}`;
        if (nextLockKind === undefined || nextLockKind === "none" || nextLockKind === "cue_snap") nextLockKind = "free_pin";
      } else if (isCs) {
        nextPinnedId = `cs_${el.atUs}`;
        if (nextLockKind === undefined || nextLockKind === "none" || nextLockKind === "free_pin") nextLockKind = "cue_snap";
      } else {
        if (nextLockKind === "free_pin" || nextLockKind === "cue_snap") nextLockKind = undefined;
        if (nextPinnedId !== undefined && nextPinnedId !== null) nextPinnedId = null;
      }
      const { lockedByKeepSpanId: _lk, pinnedBeatId: _pb, lockKind: _lkind, ...rest } = el;
      return {
        ...rest,
        ...(!unlockedKeep && el.lockedByKeepSpanId !== undefined && el.lockedByKeepSpanId !== null
          ? { lockedByKeepSpanId: el.lockedByKeepSpanId }
          : {}),
        ...(nextPinnedId !== undefined && nextPinnedId !== null ? { pinnedBeatId: nextPinnedId } : {}),
        ...(nextLockKind !== undefined && nextLockKind !== "none" ? { lockKind: nextLockKind } : {}),
      };
    }
    const { lockedByKeepSpanId: _lk, keyframes, ...rest } = el;
    return {
      ...rest,
      keyframes: keyframes.map((kf) => syncKeyframe(kf, unlockedKeep)),
      ...(!unlockedKeep && el.lockedByKeepSpanId !== undefined && el.lockedByKeepSpanId !== null
        ? { lockedByKeepSpanId: el.lockedByKeepSpanId }
        : {}),
    };
  });

  const nextLocks: L3HardLocks = {
    keepLocks: retainedKeepLocks,
    freePins,
    cueSnaps,
    unbeatLocks,
    ...(clampedBoundariesUs.length > 0 ? { clampedBoundariesUs } : {}),
  };

  return {
    ...doc,
    l1Timeline: nextTimeline,
    l3HardLocks: nextLocks,
  };
}

/**
 * Pure deterministic journal replay of the companion `RhythmGrammarDocument`.
 *
 * Replays strictly active transactions (`!retractedTxIds && !orphanedTxIds`) and syncs hard locks
 * cleanly against `state`, guaranteeing bit-exact `0.0` contamination under arbitrary out-of-order
 * `retract`, `unretract`, and `unreject_offers`.
 */
export function foldGrammarFromJournal(
  seedDoc: RhythmGrammarDocument,
  state: KernelState,
  sideband: GrammarSidebandState,
): FoldedGrammarResult {
  let activeDoc: RhythmGrammarDocument = seedDoc;
  let activeAltReadings: readonly AltReadingSummary[] = seedDoc.altReadings ?? [];
  const activeKeepLayers: Array<{ readonly range: RangeUs; readonly verifiedLayers: readonly KeepVerifiedLayer[] }> = [];

  for (const entry of state.journal) {
    if (entry.kind !== "tx") continue;
    const tx = entry.tx;
    if (state.retractedTxIds.has(tx.txId) || state.orphanedTxIds.has(tx.txId)) continue;

    if (tx.context.kind === "offer") {
      let payload: OfferGrammarPayload | undefined;
      if (tx.context.steps !== undefined && tx.context.steps.length > 0) {
        for (let i = tx.context.steps.length - 1; i >= 0; i--) {
          const cand = sideband.offerPayloads.get(tx.context.steps[i]!.offerId);
          if (cand !== undefined) {
            payload = cand;
            break;
          }
        }
      }
      if (payload === undefined) payload = sideband.offerPayloads.get(tx.context.offerId);
      if (payload !== undefined) {
        activeDoc = payload.doc;
        activeAltReadings = payload.altReadings ?? payload.doc.altReadings ?? [];
      }
    } else {
      const keepMeta = sideband.keepVerifiedLayersByTx?.get(tx.txId);
      if (keepMeta !== undefined) activeKeepLayers.push(keepMeta);
    }
  }

  return {
    doc: syncDocumentHardLocksWithKernelState(activeDoc, state),
    altReadings: activeAltReadings,
    activeKeepLayers,
  };
}

export interface PublishGrammarCandidatesOptions {
  readonly lane?: SignalLane;
  readonly scopeKind?: OfferScopeKind;
  readonly summary?: string;
  readonly supersedeSameScope?: boolean;
  readonly readStamp?: ReadStamp;
  readonly deltaOptions?: RenderGrammarToKernelDeltaOptions;
}

export interface PublishedGrammarProposalResult {
  readonly proposal: OfferProposal | undefined;
  readonly publishedGroupIds: readonly OfferGroupId[];
  readonly offerIdsByGroupId: ReadonlyMap<OfferGroupId, readonly OfferId[]>;
  readonly altReadings: readonly AltReadingSummary[];
  readonly skippedTabuedCount: number;
}

function collectGroupLeafOfferIds(group: OfferGroup): readonly OfferId[] {
  return [...group.offerIds, ...(group.groups ?? []).flatMap(collectGroupLeafOfferIds)];
}

function findGroupInProposal(proposal: OfferProposal, groupId: OfferGroupId): OfferGroup | undefined {
  const walk = (groups: readonly OfferGroup[]): OfferGroup | undefined => {
    for (const g of groups) {
      if (g.id === groupId) return g;
      if (g.groups !== undefined) {
        const hit = walk(g.groups);
        if (hit !== undefined) return hit;
      }
    }
    return undefined;
  };
  return walk(proposal.groups);
}

export interface RhythmGrammarSidebandSnapshot {
  readonly version: typeof RHYTHM_GRAMMAR_IR_VERSION;
  readonly offerPayloads: Readonly<Record<string, OfferGrammarPayload>>;
  readonly proposalAltReadings: Readonly<Record<string, readonly AltReadingSummary[]>>;
  readonly keepVerifiedLayersByTx: Readonly<
    Record<string, { readonly range: RangeUs; readonly verifiedLayers: readonly KeepVerifiedLayer[] }>
  >;
}

/**
 * Companion journal-folded `RhythmGrammarStore` over `KernelSession` leaving `KernelState`
 * single-fact & untouched and Quint `250/250` formal verification untouched.
 */
export class RhythmGrammarStore {
  readonly seedDoc: RhythmGrammarDocument;
  private readonly offerPayloads = new Map<OfferId, OfferGrammarPayload>();
  private readonly proposalAltReadings = new Map<OfferProposalId, readonly AltReadingSummary[]>();
  private readonly keepVerifiedLayersByTx = new Map<
    TxId,
    { readonly range: RangeUs; readonly verifiedLayers: readonly KeepVerifiedLayer[] }
  >();

  constructor(seedDoc: RhythmGrammarDocument) {
    this.seedDoc = seedDoc;
  }

  registerOfferPayload(offerId: OfferId, payload: OfferGrammarPayload): void {
    this.offerPayloads.set(offerId, payload);
  }

  getOfferPayload(offerId: OfferId): OfferGrammarPayload | undefined {
    return this.offerPayloads.get(offerId);
  }

  getOfferPayloads(): ReadonlyMap<OfferId, OfferGrammarPayload> {
    return this.offerPayloads;
  }

  registerProposalAltReadings(proposalId: OfferProposalId, altReadings: readonly AltReadingSummary[]): void {
    this.proposalAltReadings.set(proposalId, altReadings);
  }

  getProposalAltReadings(proposalId: OfferProposalId): readonly AltReadingSummary[] {
    return this.proposalAltReadings.get(proposalId) ?? [];
  }

  registerKeepVerifiedLayers(txId: TxId, range: RangeUs, verifiedLayers: readonly KeepVerifiedLayer[]): void {
    this.keepVerifiedLayersByTx.set(txId, { range, verifiedLayers: [...verifiedLayers] });
  }

  exportSideband(): RhythmGrammarSidebandSnapshot {
    const offerPayloads: Record<string, OfferGrammarPayload> = {};
    for (const k of Array.from(this.offerPayloads.keys()).sort()) {
      offerPayloads[k] = this.offerPayloads.get(k)!;
    }
    const proposalAltReadings: Record<string, readonly AltReadingSummary[]> = {};
    for (const k of Array.from(this.proposalAltReadings.keys()).sort()) {
      proposalAltReadings[k] = this.proposalAltReadings.get(k)!;
    }
    const keepVerifiedLayersByTx: Record<
      string,
      { readonly range: RangeUs; readonly verifiedLayers: readonly KeepVerifiedLayer[] }
    > = {};
    for (const k of Array.from(this.keepVerifiedLayersByTx.keys()).sort((a, b) => a - b)) {
      const v = this.keepVerifiedLayersByTx.get(k)!;
      keepVerifiedLayersByTx[String(k)] = {
        range: rangeUs(v.range.startUs, v.range.endUs),
        verifiedLayers: [...v.verifiedLayers],
      };
    }
    return {
      version: RHYTHM_GRAMMAR_IR_VERSION,
      offerPayloads,
      proposalAltReadings,
      keepVerifiedLayersByTx,
    };
  }

  hydrateSideband(
    snapshot: RhythmGrammarSidebandSnapshot,
    options?: { readonly replace?: boolean },
  ): void {
    if (options?.replace !== false) {
      this.offerPayloads.clear();
      this.proposalAltReadings.clear();
      this.keepVerifiedLayersByTx.clear();
    }
    for (const [oid, rawPayload] of Object.entries(snapshot.offerPayloads ?? {})) {
      const doc = normalizeGrammarDocument(rawPayload.doc);
      const signature = normalizeGrammarSignature(rawPayload.signature);
      const scopePair: readonly [Us, Us] = [us(rawPayload.scopeUs[0]), us(rawPayload.scopeUs[1])];
      this.offerPayloads.set(oid as OfferId, {
        ...rawPayload,
        doc,
        signature,
        scopeUs: scopePair,
      });
    }
    for (const [pid, alts] of Object.entries(snapshot.proposalAltReadings ?? {})) {
      this.proposalAltReadings.set(
        pid as OfferProposalId,
        alts.map((a) => ({
          ...a,
          scopeUs: [us(a.scopeUs[0]), us(a.scopeUs[1])] as const,
        })),
      );
    }
    for (const [txKey, meta] of Object.entries(snapshot.keepVerifiedLayersByTx ?? {})) {
      const txNum = Number(txKey);
      if (!Number.isInteger(txNum) || txNum < 0) continue;
      const layers = meta.verifiedLayers.filter(
        (l): l is KeepVerifiedLayer => l === "beats" || l === "micro",
      );
      this.keepVerifiedLayersByTx.set(txNum as TxId, {
        range: rangeUs(meta.range.startUs, meta.range.endUs),
        verifiedLayers: layers.length > 0 ? layers : ["beats", "micro"],
      });
    }
  }

  foldFromState(state: KernelState): FoldedGrammarResult {
    return foldGrammarFromJournal(this.seedDoc, state, {
      offerPayloads: this.offerPayloads,
      proposalAltReadings: this.proposalAltReadings,
      keepVerifiedLayersByTx: this.keepVerifiedLayersByTx,
    });
  }

  /**
   * Compiles solver `OfferGroupCandidateWire[]` into a native 3-layer `ProposalDraft` with
   * competing sibling `OfferGroupDraft`s sharing `alternativeGroup: "grammar_reading:<startUs>-<endUs>"`,
   * publishes via `session.publishProposals(...)`, and attaches sideband `OfferGrammarPayload` +
   * `altReadings` metadata.
   */
  publishCandidates(
    session: KernelSession,
    seedState: KernelState,
    candidates: readonly OfferGroupCandidateWire[],
    scope: RangeUs,
    options?: PublishGrammarCandidatesOptions,
  ): PublishedGrammarProposalResult {
    const st = session.getState();
    const activeRejected = extractRejectedGrammarSignatures(seedState, st, {
      scope,
      offerPayloads: this.offerPayloads,
    });

    const filtered: OfferGroupCandidateWire[] = [];
    let skippedTabuedCount = 0;
    for (const cand of candidates) {
      if (isGrammarOfferTabued(cand.signature, activeRejected)) {
        skippedTabuedCount += 1;
        continue;
      }
      filtered.push(cand);
    }

    if (filtered.length === 0) {
      return {
        proposal: undefined,
        publishedGroupIds: [],
        offerIdsByGroupId: new Map(),
        altReadings: [],
        skippedTabuedCount,
      };
    }

    const readStamp: ReadStamp =
      options?.readStamp ??
      session.withReadTracking((reader) => {
        reader.beatsInRange(scope);
        reader.unbeatsInRange(scope);
        reader.boundariesInRange(scope);
        reader.segmentsInRange(scope);
        reader.spansInRange(scope);
      }).stamp;

    const altGroupKey = `grammar_reading:${scope.startUs}-${scope.endUs}`;
    const scopeKind: OfferScopeKind =
      options?.scopeKind ??
      (scope.startUs === 0 && scope.endUs === st.audio.durationUs ? "song" : "span");

    let allocCounter = st.nextEntityCounter;
    const allocFresh = <K extends "offer" | "offer_group" | "offer_proposal">(kind: K) => {
      while (
        st.offers.has(`e${allocCounter}` as OfferId) ||
        st.offerProposals.has(`e${allocCounter}` as OfferProposalId) ||
        st.retiredIds.has(`e${allocCounter}`) ||
        st.beats.has(`e${allocCounter}` as BeatId) ||
        st.segments.some((g) => g.id === `e${allocCounter}`) ||
        st.boundaries.has(`e${allocCounter}` as BoundaryId)
      ) {
        allocCounter += 1;
      }
      return entityId(kind, `e${allocCounter++}`);
    };

    const proposalId = allocFresh("offer_proposal");
    const pendingPayloads = new Map<OfferId, OfferGrammarPayload>();
    const groupDrafts: OfferGroupDraft[] = [];

    for (const cand of filtered) {
      const groupId = allocFresh("offer_group");
      const offerId = allocFresh("offer");
      const compiled = renderGrammarToKernelDelta(st, cand.doc, cand.rendered, scope, {
        ...(options?.deltaOptions ?? {}),
        nextEntityCounter: allocCounter,
      });
      allocCounter = compiled.nextEntityCounter;

      const candAlts = cand.altReadings ?? cand.doc.altReadings ?? [];
      const payload: OfferGrammarPayload = {
        doc: cand.doc,
        rendered: cand.rendered,
        signature: cand.signature,
        energy: cand.energy,
        energyBreakdown: cand.energyBreakdown,
        changeSummary: cand.changeSummary,
        operatorTrace: cand.operatorTrace,
        scopeUs: [scope.startUs, scope.endUs],
        ...(candAlts.length > 0 ? { altReadings: candAlts } : {}),
      };
      pendingPayloads.set(offerId, payload);

      groupDrafts.push({
        id: groupId,
        kind: "grammar_reading",
        label: cand.changeSummary,
        scope: { kind: scopeKind, range: scope },
        alternativeGroup: cand.alternativeGroup.length > 0 ? cand.alternativeGroup : altGroupKey,
        offers: [
          {
            id: offerId,
            scope: { kind: scopeKind, range: scope },
            readStamp,
            delta: compiled.delta,
            summary: cand.changeSummary,
          },
        ],
      });
    }

    const proposalDraft: ProposalDraft = {
      id: proposalId,
      lane: options?.lane ?? "heavy_recompute",
      scope: { kind: scopeKind, range: scope },
      readStamp,
      summary: options?.summary ?? filtered[0]!.changeSummary,
      supersedeSameScope: options?.supersedeSameScope ?? true,
      groups: groupDrafts,
    };

    const [published] = session.publishProposals([proposalDraft], readStamp);
    const offerIdsByGroupId = new Map<OfferGroupId, readonly OfferId[]>();
    const publishedGroupIds: OfferGroupId[] = [];
    const proposalAlts: readonly AltReadingSummary[] = filtered[0]!.altReadings ?? filtered[0]!.doc.altReadings ?? [];

    if (published !== undefined) {
      const postState = session.getState();
      for (const grp of published.groups) {
        const leaves = collectGroupLeafOfferIds(grp);
        publishedGroupIds.push(grp.id);
        offerIdsByGroupId.set(grp.id, leaves);
        for (const oid of leaves) {
          if (postState.offers.has(oid)) {
            const p = pendingPayloads.get(oid);
            if (p !== undefined) this.offerPayloads.set(oid, p);
          }
        }
      }
      this.proposalAltReadings.set(published.id, proposalAlts);
    }

    return {
      proposal: published,
      publishedGroupIds,
      offerIdsByGroupId,
      altReadings: proposalAlts,
      skippedTabuedCount,
    };
  }
}

export interface GrammarSessionOptions {
  readonly audio: AudioBinding;
  readonly seedDoc?: RhythmGrammarDocument;
  readonly rootSegmentId?: SegmentId;
  readonly session?: KernelSession;
  readonly defaultRadiusUs?: Us | number;
  readonly defaultKeepVerifiedLayers?: readonly KeepVerifiedLayer[];
}

function inferTxTriggerRange(state: KernelState, targetTxId: TxId): RangeUs {
  const tx = state.trace.find((t) => t.txId === targetTxId);
  if (tx === undefined) return rangeUs(0, state.audio.durationUs);
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  const mark = (a: number, b: number): void => {
    if (a < lo) lo = a;
    if (b > hi) hi = b;
  };
  for (const op of tx.delta.ops) {
    if (op.kind === "upsert_beat" || op.kind === "upsert_unbeat" || op.kind === "place_boundary" || op.kind === "move_boundary") {
      mark(op.atUs, op.atUs);
    } else if (op.kind === "upsert_span") {
      mark(op.startUs, op.endUs);
    } else if (op.kind === "remove_beat") {
      const b = state.beats.get(op.id);
      if (b !== undefined) mark(b.atUs, b.atUs);
    } else if (op.kind === "remove_unbeat") {
      const u = state.unbeats.get(op.id);
      if (u !== undefined) mark(u.atUs, u.atUs);
    } else if (op.kind === "remove_span") {
      const sp = state.spans.get(op.id);
      if (sp !== undefined) mark(sp.startUs, sp.endUs);
    } else if (op.kind === "update_segment") {
      const seg = state.segments.find((g) => g.id === op.id);
      if (seg !== undefined) mark(seg.startUs, seg.endUs);
    }
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return rangeUs(0, state.audio.durationUs);
  return rangeUs(Math.max(0, lo), Math.min(state.audio.durationUs, hi));
}

function resolveGroupOfferIds(state: KernelState, target: OfferGroupId | readonly OfferId[]): readonly OfferId[] {
  if (typeof target !== "string") return target;
  for (const prop of state.offerProposals.values()) {
    const grp = findGroupInProposal(prop, target);
    if (grp !== undefined) return collectGroupLeafOfferIds(grp);
  }
  return [];
}

/**
 * Seam-3 & Seam-4 Fix: Safe Rhythm-Grammar Session Facade over `KernelSession` +
 * `RhythmGrammarStore`.
 *
 * - Explicit door-safe primitives never accidentally default rough edits to `"clamp"`.
 * - Every edit, lock, rejection, unrejection, undo, redo, retract, and unretract deterministically
 *   computes a `C5` `GrammarSolveTrigger` with full `GRAMMAR_SOLVE_DAG_TARGETS` (never dropped by
 *   `LANE_TARGETS["micro_assist"]`).
 */
export function createGrammarSession(options: GrammarSessionOptions) {
  const seedOpts = options.rootSegmentId !== undefined ? { rootSegmentId: options.rootSegmentId } : undefined;
  const seedState = createInitialKernelState(options.audio, seedOpts);
  const kernelSession =
    options.session ??
    createKernelSession({
      audio: options.audio,
      ...(options.rootSegmentId !== undefined ? { rootSegmentId: options.rootSegmentId } : {}),
    });
  const seedDoc = options.seedDoc ?? createEmptyGrammarDocument(options.audio.durationUs, options.audio.sampleRateHz);
  const grammarStore = new RhythmGrammarStore(seedDoc);
  const grammarTriggers: GrammarSolveTrigger[] = [];
  const defaultRadiusUs = options.defaultRadiusUs;
  const defaultKeepLayers: readonly KeepVerifiedLayer[] = options.defaultKeepVerifiedLayers ?? ["beats", "micro"];

  const recordTrigger = (
    triggerRange: RangeUs,
    reason: string,
    lane: SignalLane = "heavy_recompute",
  ): GrammarSolveTrigger | null => {
    const trig = computeGrammarSolveTrigger(
      kernelSession.getState(),
      triggerRange,
      reason,
      lane,
      defaultRadiusUs !== undefined ? { radiusUs: defaultRadiusUs } : undefined,
    );
    if (trig !== null) grammarTriggers.push(trig);
    return trig;
  };

  return {
    kernelSession,
    seedState,
    grammarStore,
    grammarTriggers: grammarTriggers as readonly GrammarSolveTrigger[],

    getState: () => kernelSession.getState(),
    getCurrentGrammar: () => grammarStore.foldFromState(kernelSession.getState()).doc,
    getAltReadings: () => grammarStore.foldFromState(kernelSession.getState()).altReadings,
    getFoldedGrammar: () => grammarStore.foldFromState(kernelSession.getState()),
    buildSolveRequest: (triggerRange: RangeUs, reqOptions?: BuildGrammarSolveRequestOptions) =>
      buildGrammarSolveRequest(seedState, kernelSession.getState(), grammarStore, triggerRange, {
        ...(defaultRadiusUs !== undefined ? { radiusUs: defaultRadiusUs } : {}),
        defaultKeepVerifiedLayers: defaultKeepLayers,
        ...(reqOptions ?? {}),
      }),

    scheduleGrammarSolve(trigger: GrammarSolveTrigger) {
      return kernelSession.scheduler.schedule({
        lane: trigger.lane,
        scope: trigger.scope,
        targets: trigger.targets,
        reason: trigger.reason,
      });
    },

    placeCoarseBeat(params: { readonly id?: BeatId; readonly atUs: Us; readonly flags?: BeatFlags }) {
      const res = kernelSession.placeCoarseBeat(params);
      const grammarTrigger = recordTrigger(res.trigger.scope, res.trigger.reason, res.trigger.lane);
      return { ...res, grammarTrigger };
    },

    moveBeatCoarse(params: { readonly id: BeatId; readonly atUs: Us }) {
      const res = kernelSession.moveBeatCoarse(params);
      const grammarTrigger =
        res.trigger !== undefined ? recordTrigger(res.trigger.scope, res.trigger.reason, res.trigger.lane) : null;
      return { ...res, grammarTrigger };
    },

    freePinBeat(
      params:
        | { readonly id: BeatId; readonly atUs?: Us; readonly flags?: BeatFlags }
        | { readonly id?: BeatId; readonly atUs: Us; readonly flags?: BeatFlags },
    ) {
      const res = kernelSession.freePinBeat(params);
      const grammarTrigger =
        res.trigger !== undefined ? recordTrigger(res.trigger.scope, res.trigger.reason, res.trigger.lane) : null;
      return { ...res, grammarTrigger };
    },

    cueSnapBeat(input: SnapBarInput) {
      const res = kernelSession.snap(input);
      const grammarTrigger =
        res.trigger !== undefined ? recordTrigger(res.trigger.scope, res.trigger.reason, res.trigger.lane) : null;
      return { ...res, grammarTrigger };
    },

    markUnbeat(params: { readonly id?: UnbeatId; readonly atUs: Us; readonly captureRadiusUs?: Us | number }) {
      const res = kernelSession.placeUnbeat({ ...params, intent: "clamp" });
      const grammarTrigger = recordTrigger(res.trigger.scope, res.trigger.reason, res.trigger.lane);
      return { ...res, grammarTrigger };
    },

    beatToUnbeat(params: { readonly beatId: BeatId; readonly unbeatId?: UnbeatId }) {
      const res = kernelSession.beatToUnbeat({ ...params, intent: "clamp" });
      const grammarTrigger = recordTrigger(res.trigger.scope, res.trigger.reason, res.trigger.lane);
      return { ...res, grammarTrigger };
    },

    placeBoundary(params: { readonly id?: BoundaryId; readonly atUs: Us; readonly intent?: ConstraintIntent | null }) {
      const res = kernelSession.placeBoundary(params);
      const grammarTrigger = recordTrigger(res.trigger.scope, res.trigger.reason, res.trigger.lane);
      return { ...res, grammarTrigger };
    },

    keepRange(params: {
      readonly startUs: Us;
      readonly endUs: Us;
      readonly verifiedLayers?: readonly KeepVerifiedLayer[];
    }) {
      const res = kernelSession.keep({ kind: "span", startUs: params.startUs, endUs: params.endUs });
      grammarStore.registerKeepVerifiedLayers(
        res.txId,
        rangeUs(params.startUs, params.endUs),
        params.verifiedLayers ?? defaultKeepLayers,
      );
      const grammarTrigger = recordTrigger(res.trigger.scope, res.trigger.reason, res.trigger.lane);
      return { ...res, grammarTrigger };
    },

    keepSegment(params: { readonly segmentId: SegmentId; readonly verifiedLayers?: readonly KeepVerifiedLayer[] }) {
      const seg = kernelSession.getState().segments.find((g) => g.id === params.segmentId);
      const res = kernelSession.keep({ kind: "segment", segmentId: params.segmentId });
      if (seg !== undefined) {
        grammarStore.registerKeepVerifiedLayers(
          res.txId,
          rangeUs(seg.startUs, seg.endUs),
          params.verifiedLayers ?? defaultKeepLayers,
        );
      }
      const grammarTrigger = recordTrigger(res.trigger.scope, res.trigger.reason, res.trigger.lane);
      return { ...res, grammarTrigger };
    },

    freeRange(params: { readonly startUs: Us; readonly endUs: Us; readonly createFreeSpan?: boolean }) {
      const res = kernelSession.freeRange(params);
      const grammarTrigger =
        res.trigger !== undefined ? recordTrigger(res.trigger.scope, res.trigger.reason, res.trigger.lane) : null;
      return { ...res, grammarTrigger };
    },

    publishGrammarCandidates(
      candidates: readonly OfferGroupCandidateWire[],
      scope: RangeUs,
      publishOptions?: PublishGrammarCandidatesOptions,
    ) {
      return grammarStore.publishCandidates(kernelSession, seedState, candidates, scope, publishOptions);
    },

    acceptOfferGroup(
      target: OfferGroupId | readonly OfferId[],
      authorizations: readonly ChallengeAuthorization[] = [],
    ) {
      const ids = resolveGroupOfferIds(kernelSession.getState(), target);
      const res = kernelSession.acceptOffers(ids, authorizations);
      const grammarTrigger = recordTrigger(res.trigger.scope, res.trigger.reason, res.trigger.lane);
      return { ...res, grammarTrigger };
    },

    rejectOfferGroup(target: OfferGroupId | readonly OfferId[]) {
      const ids = resolveGroupOfferIds(kernelSession.getState(), target);
      const res = kernelSession.rejectOffers(ids);
      const grammarTrigger = recordTrigger(res.trigger.scope, res.trigger.reason, res.trigger.lane);
      return { ...res, grammarTrigger };
    },

    unrejectOfferGroup(target: OfferGroupId | readonly OfferId[]) {
      const ids = resolveGroupOfferIds(kernelSession.getState(), target);
      const res = kernelSession.unrejectOffers(ids);
      const grammarTrigger = recordTrigger(res.trigger.scope, res.trigger.reason, res.trigger.lane);
      return { ...res, grammarTrigger };
    },

    undo() {
      const preState = kernelSession.getState();
      const res = kernelSession.undo();
      const grammarTrigger =
        res.changed && res.txId !== undefined
          ? recordTrigger(inferTxTriggerRange(preState, res.txId), "undo", "heavy_recompute")
          : null;
      return { ...res, grammarTrigger };
    },

    redo() {
      const preState = kernelSession.getState();
      const res = kernelSession.redo();
      const grammarTrigger =
        res.changed && res.txId !== undefined
          ? recordTrigger(inferTxTriggerRange(preState, res.txId), "redo", "heavy_recompute")
          : null;
      return { ...res, grammarTrigger };
    },

    retract(targetTxId: TxId) {
      const trigRange = inferTxTriggerRange(kernelSession.getState(), targetTxId);
      kernelSession.retract(targetTxId);
      const grammarTrigger = recordTrigger(trigRange, "retract", "heavy_recompute");
      return { grammarTrigger };
    },

    unretract(targetTxId: TxId) {
      const trigRange = inferTxTriggerRange(kernelSession.getState(), targetTxId);
      kernelSession.unretract(targetTxId);
      const grammarTrigger = recordTrigger(trigRange, "unretract", "heavy_recompute");
      return { grammarTrigger };
    },

    dispose(): void {
      kernelSession.dispose();
    },
  };
}

export type GrammarSession = ReturnType<typeof createGrammarSession>;
export type { GrammarHypothesisSignature, GrammarSolveRequest };
