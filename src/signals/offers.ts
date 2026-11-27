import { computed } from "alien-signals";
import { resolveOfferChain, validateOfferInState } from "../kernel/engine.ts";
import type { ChallengeAuthorization, EvaluatedOfferState, KernelState, Offer, OfferChallenge, OfferId } from "../types/index.ts";
import type { ReactiveKernelStore } from "./store.ts";

const toAuth = (c: OfferChallenge): ChallengeAuthorization => ({
  kind: c.kind, entityId: c.entityId, ...(c.facet !== undefined ? { facet: c.facet } : {}),
});

export function evaluateOfferInState(state: KernelState, offer: Offer): EvaluatedOfferState {
  if (offer.status !== "pending") {
    return {
      offerId: offer.id, offer, status: offer.status, actionable: false, requiresChallengeConfirm: false,
      requiredChallenges: [], includedOfferIds: [offer.id],
      validation: { valid: false, stale: false, suppressed: false, code: "INVALID_OFFER", message: `Offer is ${offer.status}` },
    };
  }
  const resolved = resolveOfferChain(state, offer.id);
  if (!resolved.ok) {
    const code = resolved.code;
    const status = code === "BLOCKED_BY_DEPENDENCY" ? "blocked_by_dependency" : code === "STALE_OFFER" ? "stale" : code === "SUPPRESSED_OFFER" ? "suppressed" : "invalid";
    return {
      offerId: offer.id, offer, status, actionable: false, requiresChallengeConfirm: false,
      requiredChallenges: [], includedOfferIds: [offer.id],
      validation: { valid: false, stale: code === "STALE_OFFER", suppressed: code === "SUPPRESSED_OFFER", code, message: resolved.message },
    };
  }

  const chainIds = resolved.chain.map((o) => o.id);
  const noAuthVal = validateOfferInState(state, offer, []);
  if (noAuthVal.valid) {
    return {
      offerId: offer.id, offer, status: "ready", actionable: true, requiresChallengeConfirm: false,
      requiredChallenges: [], includedOfferIds: chainIds, validation: noAuthVal,
    };
  }

  const chainChallenges = resolved.chain.flatMap((o) => o.challenges);
  if ((noAuthVal.code === "PROTECTED_CLAMP" || noAuthVal.code === "PROTECTED_KEEP") && chainChallenges.length > 0) {
    const withAuthVal = validateOfferInState(state, offer, chainChallenges.map(toAuth));
    if (withAuthVal.valid) {
      return {
        offerId: offer.id, offer, status: "requires_challenge", actionable: true, requiresChallengeConfirm: true,
        requiredChallenges: chainChallenges, includedOfferIds: chainIds, validation: withAuthVal,
      };
    }
    const failStatus = withAuthVal.code === "PROTECTED_KEEP" ? "blocked_by_keep" : withAuthVal.code === "PROTECTED_CLAMP" ? "blocked_by_clamp" : "invalid";
    return {
      offerId: offer.id, offer, status: failStatus, actionable: false, requiresChallengeConfirm: false,
      requiredChallenges: [], includedOfferIds: chainIds, validation: withAuthVal,
    };
  }

  const status =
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
  return { offerStates, actionableOffers };
}
