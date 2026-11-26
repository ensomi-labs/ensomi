export * from "./types/index.ts";
export {
  ReactiveKernelStore, advanceLayerRevisions, computeRangeSignature, getEntityRevision,
  isOfferStale, isOfferSuppressed, isStampStale, sameDeltaOps, type TrackedReader,
} from "./signals/store.ts";
export { createKernelViews, type KernelReactiveViews, type ViewComputeStats } from "./signals/views.ts";
export { hasChallengeAuth, hasHumanProtection, sameAnchors, verifyTransitionLaws } from "./kernel/laws.ts";
export {
  activeEntityExists, applyDelta, commitTransaction, createInitialKernelState,
  previewOfferInState, retractTransactionInState, validateOfferInState,
} from "./kernel/engine.ts";
export {
  DagScheduler, type DagNodeId, type EvidenceOutput, type LaneRunResult,
  type NodeExecutionContext, type OfferDraft, type SnapCandidate,
  type SpecialistHandler, type SpecialistNodeOutputs, type SpecialistRegistry,
} from "./kernel/scheduler.ts";
export { createKernelSession, type DraftPayload, type KernelSession, type PublishOfferInput } from "./primitives/session.ts";
