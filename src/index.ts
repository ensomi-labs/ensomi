export * from "./types/index.ts";
export {
  ReactiveKernelStore, advanceLayerRevisions, buildRangeReadStamp, computeRangeSignature, findSegment,
  getEntityRevision, isOfferStale, isOfferSuppressed, isStampStale, sameDeltaOps, type TrackedReader,
} from "./signals/store.ts";
export { collectKeptRegions, compileConstraintsInRange, createConstraintsSignal, isBindingStale } from "./signals/constraints.ts";
export { createOfferSignals, evaluateGroupInState, evaluateOfferInState, evaluateProposalInState } from "./signals/offers.ts";
export { hasChallengeAuth, hasHumanProtection, projectInterval, sameAnchors, verifyTransitionLaws } from "./kernel/laws.ts";
export {
  activeEntityExists, applyAcceptOffersInState, applyDelta, applyJournalEntry, applyPublishOffersRecords,
  applyRejectOffersInState, bumpCounterForOps, bumpEntityCounter, cascadeInvalidations, commitTransaction,
  createInitialKernelState, dedupSoundAnchors, deltasConflict, extractRecentEdits, foldKernelJournal, normalizeOfferScope,
  previewOffersInState, resolveOfferBatch, retractTransactionInState, semanticEqual, unretractTransactionInState,
  validateOffersInState, verifyOfferDag,
} from "./kernel/engine.ts";
export {
  DagScheduler, type DagNodeId, type EvidenceOutput, type LaneRunResult, type NodeExecutionContext,
  type ScheduleRequest, type SnapCandidate, type SpecialistHandler, type SpecialistNodeOutputs, type SpecialistRegistry,
} from "./kernel/scheduler.ts";
export {
  createKernelSession, resolveBarSnap, resolveSemanticBarSnaps, sanitizeSoundAnchors,
  type BarSnapResolution, type DraftPayload, type IntentTarget, type KernelSession,
  type KernelSessionOptions, type PublishOfferInput, type ResolveBarSnapOptions,
  type ResolveSemanticBarSnapsOptions, type SemanticBarSnapsResult,
  type SnapBarInput, type SnapBarResult, type SnapBarTarget,
} from "./primitives/session.ts";
