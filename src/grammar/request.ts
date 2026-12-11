// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

import { extractRecentEdits } from "../kernel/engine.ts";
import { type ExpandBoundedScopeOptions, computeCompletionStatus, expandBoundedScope } from "../signals/constraints.ts";
import { extractRejectedGrammarSignatures } from "../signals/tabu.ts";
import {
  type EntityDiff,
  type KernelState,
  type RangeUs,
  type RecentEdit,
  type Us,
  us,
} from "../types/index.ts";
import type { RhythmGrammarStore } from "./store.ts";
import {
  type ActiveClampedBoundaryDoor,
  type ActiveCoarseBeatDoor,
  type ActiveCueSnapDoor,
  type ActiveFreePinDoor,
  type ActiveKernelDoors,
  type ActiveUnbeatDoor,
  type CounterfactualEntityDiff,
  type CounterfactualRecentEdit,
  DEFAULT_UNBEAT_HARD_RADIUS_US,
  type GrammarSolveRequest,
  type KeepStage,
  type KeepVerifiedLayer,
  type L3KeepLock,
} from "./types.ts";

export interface BuildGrammarSolveRequestOptions {
  readonly radiusUs?: Us | number;
  readonly clipToSegment?: boolean;
  readonly clipToClampedBoundary?: boolean;
  readonly maxRecentEdits?: number;
  readonly keepStage?: KeepStage;
  readonly defaultKeepVerifiedLayers?: readonly KeepVerifiedLayer[];
}

function stripEntitySnapshot(diff: EntityDiff, side: "before" | "after"): Readonly<Record<string, unknown>> | null {
  const ent = side === "before" ? diff.before : diff.after;
  if (ent === null) return null;
  if (diff.kind === "beat") {
    const b = ent as Extract<EntityDiff, { kind: "beat" }>["before"];
    if (b === null) return null;
    return {
      atUs: b.atUs,
      ...(b.intent !== undefined ? { intent: b.intent } : {}),
      ...(b.boundTo !== undefined
        ? { boundTo: { anchorRole: b.boundTo.anchorRole, anchorAtUs: b.boundTo.anchorAtUs } }
        : {}),
      ...(b.flags !== undefined ? { flags: b.flags } : {}),
    };
  }
  if (diff.kind === "unbeat") {
    const u = ent as Extract<EntityDiff, { kind: "unbeat" }>["before"];
    if (u === null) return null;
    return {
      atUs: u.atUs,
      ...(u.intent !== undefined ? { intent: u.intent } : {}),
      ...(u.replaces !== undefined ? { replacedPriorBeatAtUs: u.replaces.atUs } : {}),
    };
  }
  if (diff.kind === "boundary") {
    const bnd = ent as Extract<EntityDiff, { kind: "boundary" }>["before"];
    if (bnd === null) return null;
    return {
      atUs: bnd.atUs,
      ...(bnd.intent !== undefined ? { intent: bnd.intent } : {}),
    };
  }
  if (diff.kind === "segment") {
    const seg = ent as Extract<EntityDiff, { kind: "segment" }>["before"];
    if (seg === null) return null;
    return {
      startUs: seg.startUs,
      endUs: seg.endUs,
      regime: seg.regime,
      kinematics: seg.kinematics,
      approved: seg.approval !== undefined,
    };
  }
  if (diff.kind === "span") {
    const sp = ent as Extract<EntityDiff, { kind: "span" }>["before"];
    if (sp === null) return null;
    return {
      startUs: sp.startUs,
      endUs: sp.endUs,
      policy: sp.policy,
      approved: sp.approval !== undefined,
    };
  }
  return null;
}

function stripRecentEditsCounters(edits: readonly RecentEdit[]): readonly CounterfactualRecentEdit[] {
  const out: CounterfactualRecentEdit[] = [];
  for (const ed of edits) {
    if (ed.kind === "reject_offers") {
      out.push({ kind: "reject_offers", rejectedCount: ed.offerIds.length });
      continue;
    }
    const diffs: CounterfactualEntityDiff[] = [];
    for (const d of ed.diffs) {
      if (d.kind === "sound") continue;
      diffs.push({
        kind: d.kind,
        before: stripEntitySnapshot(d, "before"),
        after: stripEntitySnapshot(d, "after"),
      });
    }
    // Sort diffs canonically by (kind, before.atUs/startUs, after.atUs/startUs) — zero EntityId ordering
    diffs.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
      const aB = Number((a.before?.["atUs"] ?? a.before?.["startUs"] ?? -1) as number);
      const bB = Number((b.before?.["atUs"] ?? b.before?.["startUs"] ?? -1) as number);
      if (aB !== bB) return aB - bB;
      const aA = Number((a.after?.["atUs"] ?? a.after?.["startUs"] ?? -1) as number);
      const bA = Number((b.after?.["atUs"] ?? b.after?.["startUs"] ?? -1) as number);
      return aA - bA;
    });
    if (ed.kind === "user_tx") {
      out.push({ kind: "user_tx", label: ed.label, scope: ed.scope, diffs });
    } else {
      out.push({ kind: "accept_offers", scope: ed.scope, diffs });
    }
  }
  return out;
}

function subtractKeepRanges(
  target: RangeUs,
  covered: ReadonlyArray<readonly [Us, Us]>,
): Array<readonly [Us, Us]> {
  const sorted = [...covered].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Array<readonly [Us, Us]> = [];
  let cursor = target.startUs as number;
  for (const [lo, hi] of sorted) {
    if (hi <= cursor) continue;
    if (lo >= target.endUs) break;
    if (lo > cursor) out.push([us(cursor), us(Math.min(target.endUs, lo))] as const);
    cursor = Math.max(cursor, hi);
    if (cursor >= target.endUs) break;
  }
  if (cursor < target.endUs) out.push([us(cursor), target.endUs] as const);
  return out;
}

function resolveVerifiedLayersForRange(
  lo: Us,
  hi: Us,
  activeKeepLayers: ReadonlyArray<{ readonly range: RangeUs; readonly verifiedLayers: readonly KeepVerifiedLayer[] }>,
  defaultLayers: readonly KeepVerifiedLayer[],
): readonly KeepVerifiedLayer[] {
  const merged = new Set<KeepVerifiedLayer>();
  for (const item of activeKeepLayers) {
    if (item.range.startUs < hi && item.range.endUs > lo) {
      for (const l of item.verifiedLayers) merged.add(l);
    }
  }
  if (merged.size === 0) {
    for (const l of defaultLayers) merged.add(l);
  }
  const ordered: KeepVerifiedLayer[] = [];
  if (merged.has("beats")) ordered.push("beats");
  if (merged.has("micro")) ordered.push("micro");
  return ordered.length > 0 ? ordered : ["beats"];
}

/**
 * Seam-6 Fix: Pure, deterministic, counter-stripped `GrammarSolveRequest` builder.
 *
 * Extracts:
 * - Topology-aware bounded `scope` (`expandBoundedScope` with `clipToSegment: false`,
 *   `clipToClampedBoundary: true` by default),
 * - Folded `baseDoc` with hard locks synced to `state`,
 * - Counter-stripped canonically sorted `ActiveKernelDoors`,
 * - Counter-stripped counterfactual `recentEdits`,
 * - Full 4-tuple counterfactual `rejectedSignatures` surviving `ReadStamp` advances and cleared on
 *   `unrejectOffers`.
 */
export function buildGrammarSolveRequest(
  seedState: KernelState,
  state: KernelState,
  grammarStore: RhythmGrammarStore,
  triggerRange: RangeUs,
  options?: BuildGrammarSolveRequestOptions,
): GrammarSolveRequest | null {
  const expandOpts: ExpandBoundedScopeOptions = {
    clipToSegment: options?.clipToSegment ?? false,
    clipToClampedBoundary: options?.clipToClampedBoundary ?? true,
    ...(options?.radiusUs !== undefined ? { radiusUs: options.radiusUs } : {}),
  };
  const expanded = expandBoundedScope(state, triggerRange, expandOpts);
  if (expanded === null) return null;

  const scope = expanded.scope;
  const scopePair: readonly [Us, Us] = [scope.startUs, scope.endUs];

  const folded = grammarStore.foldFromState(state);
  const baseDoc = folded.doc;
  const keepStage: KeepStage = options?.keepStage ?? "human_accepted";
  const defaultKeepLayers: readonly KeepVerifiedLayer[] = options?.defaultKeepVerifiedLayers ?? ["beats", "micro"];

  // Build counter-stripped ActiveKernelDoors strictly filtered to [scope.startUs, scope.endUs]
  // and sorted canonically by (atUs, kind). Full-song keepLocks remain in baseDoc.l3HardLocks & activeDoors.keepLocks.
  const inScope = (atUs: Us): boolean => atUs >= scope.startUs && atUs <= scope.endUs;
  const coarseSet = new Set<number>();
  const freePinMap = new Map<number, ActiveFreePinDoor>();
  const cueSnapMap = new Map<number, ActiveCueSnapDoor>();

  const sortedBeats = Array.from(state.beats.values()).sort((a, b) => a.atUs - b.atUs);
  for (const b of sortedBeats) {
    if (!inScope(b.atUs)) continue;
    if (b.provenance.kind === "user" && b.intent === "observe" && b.boundTo === undefined) {
      coarseSet.add(b.atUs);
    } else if (b.intent === "clamp") {
      if (b.boundTo === undefined) {
        if (!freePinMap.has(b.atUs)) freePinMap.set(b.atUs, { beatId: `fp_${b.atUs}`, atUs: b.atUs });
      } else if (!cueSnapMap.has(b.atUs)) {
        cueSnapMap.set(b.atUs, { beatId: `cs_${b.atUs}`, atUs: b.atUs, role: b.boundTo.anchorRole });
      }
    }
  }

  const coarseBeats: ActiveCoarseBeatDoor[] = Array.from(coarseSet)
    .sort((a, b) => a - b)
    .map((t) => ({ atUs: us(t) }));
  const freePins: ActiveFreePinDoor[] = Array.from(freePinMap.values()).sort((a, b) => a.atUs - b.atUs);
  const cueSnaps: ActiveCueSnapDoor[] = Array.from(cueSnapMap.values()).sort((a, b) => a.atUs - b.atUs);

  const unbeatMap = new Map<number, ActiveUnbeatDoor>();
  for (const u of Array.from(state.unbeats.values()).sort((a, b) => a.atUs - b.atUs)) {
    if (!inScope(u.atUs)) continue;
    if (!unbeatMap.has(u.atUs)) {
      unbeatMap.set(u.atUs, {
        unbeatId: `ub_${u.atUs}`,
        atUs: u.atUs,
        hardRadiusUs: us(DEFAULT_UNBEAT_HARD_RADIUS_US),
        ...(u.replaces !== undefined ? { replacedPriorBeatAtUs: u.replaces.atUs } : {}),
      });
    }
  }
  const unbeats: ActiveUnbeatDoor[] = Array.from(unbeatMap.values()).sort((a, b) => a.atUs - b.atUs);

  const clampedBoundaries: ActiveClampedBoundaryDoor[] = Array.from(
    new Set(
      Array.from(state.boundaries.values())
        .filter((b) => b.intent === "clamp" && inScope(b.atUs))
        .map((b) => b.atUs),
    ),
  )
    .sort((a, b) => a - b)
    .map((t) => ({ atUs: t }));

  // Preserve already-materialized KeepLocks in baseDoc, and pass any uncovered Keep sub-ranges
  // so frozen `materialize_hard_locks` calls `lock_keep_span` cleanly on new Keep spans only.
  const { keptRanges } = computeCompletionStatus(state);
  const keepLocks: L3KeepLock[] = [...baseDoc.l3HardLocks.keepLocks];
  const existingCovered = baseDoc.l3HardLocks.keepLocks.map((kl) => kl.rangeUs);
  for (const kr of keptRanges) {
    for (const [lo, hi] of subtractKeepRanges(kr, existingCovered)) {
      keepLocks.push({
        id: `keep_${lo}_${hi}`,
        rangeUs: [lo, hi],
        stage: keepStage,
        verifiedLayers: resolveVerifiedLayersForRange(lo, hi, folded.activeKeepLayers, defaultKeepLayers),
        uncertaintyUs: us(0),
        validity: "valid",
      });
    }
  }
  keepLocks.sort(
    (a, b) => a.rangeUs[0] - b.rangeUs[0] || a.rangeUs[1] - b.rangeUs[1] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  const activeDoors: ActiveKernelDoors = {
    scopeUs: scopePair,
    coarseBeats,
    freePins,
    cueSnaps,
    unbeats,
    clampedBoundaries,
    keepLocks,
  };

  const rawRecentEdits = extractRecentEdits(seedState, state, options?.maxRecentEdits);
  const recentEdits = stripRecentEditsCounters(rawRecentEdits);

  const rejectedSignatures = extractRejectedGrammarSignatures(seedState, state, {
    scope,
    offerPayloads: grammarStore.getOfferPayloads(),
    stripSourceOfferId: true,
  });

  return {
    scopeUs: scopePair,
    triggerRange,
    baseDoc,
    activeDoors,
    recentEdits,
    rejectedSignatures,
  };
}
