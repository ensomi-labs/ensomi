// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

import { computed } from "alien-signals";
import { resolveOfferBatch, validateOffersInState } from "../kernel/engine.ts";
import type {
  ChallengeAuthorization, EvaluatedOfferGroup, EvaluatedOfferNodeCore, EvaluatedOfferProposal,
  EvaluatedOfferState, KernelState, Offer, OfferChallenge, OfferGroup, OfferId, OfferLiveStatus,
  OfferNodeLiveStatus, OfferProposal, OfferProposalId,
} from "../types/index.ts";
import type { ReactiveKernelStore } from "./store.ts";

const toAuth = (c: OfferChallenge): ChallengeAuthorization => ({
  kind: c.kind, entityId: c.entityId, ...(c.facet !== undefined ? { facet: c.facet } : {}),
});

const dedupChallenges = (chs: readonly OfferChallenge[]): readonly OfferChallenge[] => {
  const seen = new Set<string>();
  const out: OfferChallenge[] = [];
  for (const c of chs) {
    const k = `${c.kind}:${c.entityId}:${c.facet ?? ""}`;
    if (!seen.has(k)) { seen.add(k); out.push(c); }
  }
  return out;
};

const dedupOfferIds = (ids: readonly OfferId[]): readonly OfferId[] => {
  const seen = new Set<OfferId>();
  const out: OfferId[] = [];
  for (const id of ids) if (!seen.has(id)) { seen.add(id); out.push(id); }
  return out;
};

export function evaluateOfferInState(state: KernelState, offer: Offer): EvaluatedOfferState {
  if (offer.status !== "pending") {
    return {
      offerId: offer.id, offer, status: offer.status, actionable: false, requiresChallengeConfirm: false,
      requiredChallenges: [], includedOfferIds: [offer.id],
      validation: { valid: false, stale: false, suppressed: false, code: "INVALID_OFFER", message: `Offer is ${offer.status}` },
    };
  }
  const resolved = resolveOfferBatch(state, [offer.id]);
  if (!resolved.ok) {
    const code = resolved.code;
    const status: OfferLiveStatus =
      code === "BLOCKED_BY_DEPENDENCY" ? "blocked_by_dependency" :
      code === "STALE_OFFER" ? "stale" :
      code === "SUPPRESSED_OFFER" ? "suppressed" : "invalid";
    return {
      offerId: offer.id, offer, status, actionable: false, requiresChallengeConfirm: false,
      requiredChallenges: [], includedOfferIds: [offer.id],
      validation: { valid: false, stale: code === "STALE_OFFER", suppressed: code === "SUPPRESSED_OFFER", code, message: resolved.message },
    };
  }

  const chainIds = resolved.chain.map((o) => o.id);
  const noAuthVal = validateOffersInState(state, [offer.id], []);
  if (noAuthVal.valid) {
    return {
      offerId: offer.id, offer, status: "ready", actionable: true, requiresChallengeConfirm: false,
      requiredChallenges: [], includedOfferIds: chainIds, validation: noAuthVal,
    };
  }

  const chainChallenges = dedupChallenges(resolved.chain.flatMap((o) => o.challenges));
  if ((noAuthVal.code === "PROTECTED_CLAMP" || noAuthVal.code === "PROTECTED_KEEP") && chainChallenges.length > 0) {
    const withAuthVal = validateOffersInState(state, [offer.id], chainChallenges.map(toAuth));
    if (withAuthVal.valid) {
      return {
        offerId: offer.id, offer, status: "requires_challenge", actionable: true, requiresChallengeConfirm: true,
        requiredChallenges: chainChallenges, includedOfferIds: chainIds, validation: withAuthVal,
      };
    }
    const failStatus: OfferLiveStatus =
      withAuthVal.code === "PROTECTED_KEEP" ? "blocked_by_keep" :
      withAuthVal.code === "PROTECTED_CLAMP" ? "blocked_by_clamp" : "invalid";
    return {
      offerId: offer.id, offer, status: failStatus, actionable: false, requiresChallengeConfirm: false,
      requiredChallenges: [], includedOfferIds: chainIds, validation: withAuthVal,
    };
  }

  const status: OfferLiveStatus =
    noAuthVal.code === "PROTECTED_KEEP" ? "blocked_by_keep" :
    noAuthVal.code === "PROTECTED_CLAMP" ? "blocked_by_clamp" :
    noAuthVal.code === "STALE_OFFER" ? "stale" :
    noAuthVal.code === "SUPPRESSED_OFFER" ? "suppressed" :
    noAuthVal.code === "BLOCKED_BY_DEPENDENCY" ? "blocked_by_dependency" : "invalid";
  return {
    offerId: offer.id, offer, status, actionable: false, requiresChallengeConfirm: false,
    requiredChallenges: [], includedOfferIds: chainIds, validation: noAuthVal,
  };
}

function evaluateNodeCore(
  state: KernelState,
  directOfferIds: readonly OfferId[],
  childGroups: readonly OfferGroup[],
  offerStates?: ReadonlyMap<OfferId, EvaluatedOfferState>,
): EvaluatedOfferNodeCore {
  const groups = childGroups.map((g) => evaluateGroupInState(state, g, offerStates));
  const allOfferIds = dedupOfferIds([...directOfferIds, ...groups.flatMap((g) => g.allOfferIds)]);
  if (allOfferIds.length === 0) {
    return {
      status: "invalid", actionable: false, canBatchAccept: false, partiallyAccepted: false,
      requiresChallengeConfirm: false, requiredChallenges: [], allOfferIds: [], pendingOfferIds: [],
      actionableOfferIds: [], acceptedOfferIds: [], includedOfferIds: [], groups,
    };
  }

  const getEval = (id: OfferId): EvaluatedOfferState | undefined => {
    const pre = offerStates?.get(id);
    if (pre !== undefined) return pre;
    const o = state.offers.get(id);
    return o !== undefined ? evaluateOfferInState(state, o) : undefined;
  };

  const acceptedOfferIds = allOfferIds.filter((id) => state.offers.get(id)?.status === "accepted");
  const pendingOfferIds = allOfferIds.filter((id) => state.offers.get(id)?.status === "pending");
  const pendingEvals = pendingOfferIds.map(getEval).filter((e): e is EvaluatedOfferState => e !== undefined);
  const actionableEvals = pendingEvals.filter((e) => e.actionable);
  const actionableOfferIds = actionableEvals.map((e) => e.offerId);
  const partiallyAccepted = acceptedOfferIds.length > 0 && acceptedOfferIds.length < allOfferIds.length;

  if (pendingOfferIds.length === 0) {
    const status: OfferNodeLiveStatus =
      acceptedOfferIds.length > 0 ? "accepted" :
      allOfferIds.some((id) => state.offers.get(id)?.status === "rejected") ? "rejected" :
      allOfferIds.some((id) => state.offers.get(id)?.status === "superseded") ? "superseded" :
      allOfferIds.some((id) => state.offers.get(id)?.status === "invalidated") ? "invalidated" : "invalid";
    return {
      status, actionable: false, canBatchAccept: false, partiallyAccepted,
      requiresChallengeConfirm: false, requiredChallenges: [], allOfferIds, pendingOfferIds,
      actionableOfferIds, acceptedOfferIds,
      includedOfferIds: acceptedOfferIds.length > 0 ? acceptedOfferIds : allOfferIds, groups,
    };
  }

  if (actionableOfferIds.length === 0) {
    const pendingStatuses = new Set(pendingEvals.map((e) => e.status));
    const status: OfferNodeLiveStatus =
      pendingStatuses.has("blocked_by_keep") ? "blocked_by_keep" :
      pendingStatuses.has("blocked_by_clamp") ? "blocked_by_clamp" :
      pendingStatuses.has("blocked_by_dependency") ? "blocked_by_dependency" :
      pendingStatuses.has("suppressed") ? "suppressed" :
      pendingStatuses.has("stale") ? "stale" : "invalid";
    return {
      status, actionable: false, canBatchAccept: false, partiallyAccepted,
      requiresChallengeConfirm: false, requiredChallenges: [], allOfferIds, pendingOfferIds,
      actionableOfferIds: [], acceptedOfferIds, includedOfferIds: pendingOfferIds, groups,
    };
  }

  const batchResolved = resolveOfferBatch(state, actionableOfferIds);
  if (batchResolved.ok) {
    const includedOfferIds = batchResolved.chain.map((o) => o.id);
    const noAuthVal = validateOffersInState(state, actionableOfferIds, []);
    if (noAuthVal.valid) {
      return {
        status: "ready", actionable: true, canBatchAccept: true, partiallyAccepted,
        requiresChallengeConfirm: false, requiredChallenges: [], allOfferIds, pendingOfferIds,
        actionableOfferIds, acceptedOfferIds, includedOfferIds, groups,
      };
    }
    const chainChallenges = dedupChallenges(batchResolved.chain.flatMap((o) => o.challenges));
    if ((noAuthVal.code === "PROTECTED_CLAMP" || noAuthVal.code === "PROTECTED_KEEP") && chainChallenges.length > 0) {
      if (validateOffersInState(state, actionableOfferIds, chainChallenges.map(toAuth)).valid) {
        return {
          status: "requires_challenge", actionable: true, canBatchAccept: true, partiallyAccepted,
          requiresChallengeConfirm: true, requiredChallenges: chainChallenges, allOfferIds, pendingOfferIds,
          actionableOfferIds, acceptedOfferIds, includedOfferIds, groups,
        };
      }
    }
  }

  return {
    status: "needs_selection",
    actionable: true,
    canBatchAccept: false,
    partiallyAccepted,
    requiresChallengeConfirm: actionableEvals.every((e) => e.requiresChallengeConfirm),
    requiredChallenges: dedupChallenges(actionableEvals.flatMap((e) => e.requiredChallenges)),
    allOfferIds,
    pendingOfferIds,
    actionableOfferIds,
    acceptedOfferIds,
    includedOfferIds: dedupOfferIds(actionableEvals.flatMap((e) => e.includedOfferIds)),
    groups,
  };
}

export function evaluateGroupInState(
  state: KernelState,
  group: OfferGroup,
  offerStates?: ReadonlyMap<OfferId, EvaluatedOfferState>,
): EvaluatedOfferGroup {
  return {
    groupId: group.id,
    group,
    ...evaluateNodeCore(state, group.offerIds, group.groups ?? [], offerStates),
  };
}

export function evaluateProposalInState(
  state: KernelState,
  proposal: OfferProposal,
  offerStates?: ReadonlyMap<OfferId, EvaluatedOfferState>,
): EvaluatedOfferProposal {
  return {
    proposalId: proposal.id,
    proposal,
    ...evaluateNodeCore(state, proposal.offerIds, proposal.groups, offerStates),
  };
}

export function createOfferSignals(store: ReactiveKernelStore, onCompute?: () => void) {
  const offerStates = computed<ReadonlyMap<OfferId, EvaluatedOfferState>>(() => {
    onCompute?.();
    const offers = store.offersSig();
    if (offers.size === 0) return new Map();
    store.pulseRevSig(); store.segmentationRevSig(); store.soundsRevSig(); store.offersRevSig(); store.rejectionsSig();
    const state = store.state;
    const out = new Map<OfferId, EvaluatedOfferState>();
    for (const [id, offer] of offers) out.set(id, evaluateOfferInState(state, offer));
    return out;
  });
  const actionableOffers = computed<readonly EvaluatedOfferState[]>(() =>
    Array.from(offerStates().values()).filter((e) => e.actionable),
  );
  const proposalStates = computed<ReadonlyMap<OfferProposalId, EvaluatedOfferProposal>>(() => {
    const proposals = store.proposalsSig();
    if (proposals.size === 0) return new Map();
    const evaluatedOffers = offerStates();
    const state = store.state;
    const out = new Map<OfferProposalId, EvaluatedOfferProposal>();
    for (const [id, proposal] of proposals) out.set(id, evaluateProposalInState(state, proposal, evaluatedOffers));
    return out;
  });
  const actionableProposals = computed<readonly EvaluatedOfferProposal[]>(() =>
    Array.from(proposalStates().values()).filter((p) => p.actionable),
  );
  return { offerStates, actionableOffers, proposalStates, actionableProposals };
}
