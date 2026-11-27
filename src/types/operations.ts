import type {
  Approval, ApprovalId, AudioBinding, Beat, BeatFlags, BeatId, BeatSoundBinding, Boundary, BoundaryId,
  ConstraintIntent, LayerName, LayerRevisions, OfferId, OfferScope, OfferScopeKind, ProvenanceKind,
  RangeUs, Revision, Segment, SegmentId, SegmentKinematics, SegmentRegime, Sound, SoundAnchor,
  SoundCharacteristics, SoundClass, SoundClassId, SoundEndKind, SoundFacet, SoundId, Span, SpanId,
  SpanPolicy, TxId, Unbeat, UnbeatId, Us,
} from "./index.ts";

export type SignalLane = "song_open" | "micro_assist" | "heavy_recompute";
export type ChallengeKind = "override_clamp" | "override_sound_facet" | "reopen_keep";
export type OfferStatus = "pending" | "accepted" | "superseded" | "rejected" | "invalidated";
export type RangeReadKind = "beats" | "unbeats" | "sounds" | "boundaries" | "segments" | "spans";

export interface SignalTrigger { readonly lane: SignalLane; readonly scope: RangeUs; readonly reason: string }
export interface RangeReadEntry { readonly kind: RangeReadKind; readonly range: RangeUs; readonly signature: string }
export interface ReadStamp { readonly layers: Partial<Record<LayerName, Revision>>; readonly entities: Readonly<Record<string, Revision>>; readonly ranges?: readonly RangeReadEntry[] }
export interface OfferChallenge { readonly kind: ChallengeKind; readonly entityId: string; readonly facet?: SoundFacet; readonly reason?: string }
export interface ChallengeAuthorization { readonly kind: ChallengeKind; readonly entityId: string; readonly facet?: SoundFacet }

export type DeltaOp =
  | { readonly kind: "reset_entities"; readonly rootSegmentId: SegmentId }
  | { readonly kind: "upsert_beat"; readonly id: BeatId; readonly atUs: Us; readonly provenanceKind?: ProvenanceKind; readonly intent?: ConstraintIntent | null; readonly boundTo?: BeatSoundBinding | null; readonly flags?: BeatFlags }
  | { readonly kind: "remove_beat"; readonly id: BeatId }
  | { readonly kind: "upsert_unbeat"; readonly id: UnbeatId; readonly atUs: Us; readonly provenanceKind?: ProvenanceKind; readonly intent?: ConstraintIntent | null; readonly replacesBeatId?: BeatId }
  | { readonly kind: "remove_unbeat"; readonly id: UnbeatId }
  | { readonly kind: "upsert_sound"; readonly id: SoundId; readonly startUs: Us; readonly endUs: Us; readonly endKind: SoundEndKind; readonly provenanceKind?: ProvenanceKind; readonly anchors: readonly SoundAnchor[]; readonly characteristics?: SoundCharacteristics; readonly voiceGroupId?: string; readonly classId?: SoundClassId; readonly facetIntents?: Partial<Record<SoundFacet, ConstraintIntent | null>> }
  | { readonly kind: "remove_sound"; readonly id: SoundId }
  | { readonly kind: "upsert_sound_class"; readonly id: SoundClassId; readonly label?: string; readonly provenanceKind?: ProvenanceKind }
  | { readonly kind: "place_boundary"; readonly id: BoundaryId; readonly atUs: Us; readonly provenanceKind?: ProvenanceKind; readonly intent?: ConstraintIntent | null; readonly leftSegmentId: SegmentId; readonly rightSegmentId: SegmentId; readonly leftApprovalId?: ApprovalId; readonly rightApprovalId?: ApprovalId }
  | { readonly kind: "move_boundary"; readonly id: BoundaryId; readonly atUs: Us; readonly provenanceKind?: ProvenanceKind; readonly intent?: ConstraintIntent | null }
  | { readonly kind: "remove_boundary"; readonly id: BoundaryId; readonly mergedSegmentId: SegmentId; readonly mergedApprovalId?: ApprovalId }
  | { readonly kind: "update_segment"; readonly id: SegmentId; readonly regime?: SegmentRegime; readonly kinematics?: SegmentKinematics; readonly approval?: Approval | null }
  | { readonly kind: "upsert_span"; readonly id: SpanId; readonly startUs: Us; readonly endUs: Us; readonly policy: SpanPolicy; readonly approval?: Approval | null }
  | { readonly kind: "remove_span"; readonly id: SpanId }
  | { readonly kind: "set_intent"; readonly targetKind: "beat" | "unbeat" | "boundary" | "sound"; readonly id: string; readonly intent: ConstraintIntent | null; readonly facet?: SoundFacet };

export interface StateDelta { readonly ops: readonly DeltaOp[] }
export interface PublishedOfferRecord {
  readonly id: OfferId; readonly batchId?: string; readonly scope: OfferScope; readonly lane: SignalLane;
  readonly delta: StateDelta; readonly readStamp: ReadStamp; readonly dependsOn: readonly OfferId[];
  readonly conflictsWith: readonly OfferId[]; readonly supersedes: readonly OfferId[];
  readonly challenges: readonly OfferChallenge[]; readonly alternativeGroup?: string; readonly summary?: string;
}
export interface Offer extends PublishedOfferRecord { readonly status: OfferStatus; readonly resolvedByOfferId?: OfferId }
export interface RejectedSuppression { readonly offerId: OfferId; readonly readStamp: ReadStamp; readonly ops: readonly DeltaOp[] }
export interface OfferStepSpec { readonly offerId: OfferId; readonly scope: OfferScopeKind; readonly delta: StateDelta; readonly challenges: readonly OfferChallenge[] }
export type TransitionOriginContext =
  | { readonly kind: "user"; readonly allowResetProtected?: boolean }
  | { readonly kind: "offer"; readonly offerId: OfferId; readonly scope: OfferScopeKind; readonly challenges: readonly OfferChallenge[]; readonly authorizations: readonly ChallengeAuthorization[]; readonly steps?: readonly OfferStepSpec[] };

export interface TraceTransaction { readonly txId: TxId; readonly label: string; readonly delta: StateDelta; readonly context: TransitionOriginContext; readonly prereqIds: readonly string[]; readonly createdIds: readonly string[] }
export type JournalEntry =
  | { readonly kind: "tx"; readonly tx: TraceTransaction }
  | { readonly kind: "publish_offers"; readonly offers: readonly PublishedOfferRecord[] }
  | { readonly kind: "reject_offer"; readonly offerId: OfferId }
  | { readonly kind: "retract"; readonly targetTxId: TxId; readonly viaUndo?: boolean }
  | { readonly kind: "unretract"; readonly targetTxId: TxId; readonly viaRedo?: boolean };

export interface KernelState {
  readonly audio: AudioBinding; readonly beats: ReadonlyMap<BeatId, Beat>; readonly unbeats: ReadonlyMap<UnbeatId, Unbeat>;
  readonly sounds: ReadonlyMap<SoundId, Sound>; readonly soundClasses: ReadonlyMap<SoundClassId, SoundClass>;
  readonly boundaries: ReadonlyMap<BoundaryId, Boundary>; readonly segments: readonly Segment[];
  readonly spans: ReadonlyMap<SpanId, Span>; readonly offers: ReadonlyMap<OfferId, Offer>;
  readonly suppressedRejections: readonly RejectedSuppression[]; readonly trace: readonly TraceTransaction[];
  readonly journal: readonly JournalEntry[]; readonly retractedTxIds: ReadonlySet<TxId>;
  readonly orphanedTxIds: ReadonlySet<TxId>; readonly undoStack: readonly TxId[]; readonly redoStack: readonly TxId[];
  readonly retiredIds: ReadonlySet<string>; readonly layerRevisions: LayerRevisions;
  readonly nextRevision: Revision; readonly nextTxId: TxId; readonly nextEntityCounter: number;
}

export type OfferValidationCode = "STALE_OFFER" | "SUPPRESSED_OFFER" | "BLOCKED_BY_DEPENDENCY" | "PROTECTED_CLAMP" | "PROTECTED_KEEP" | "INVALID_OFFER";
export interface OfferValidationResult { readonly valid: boolean; readonly stale: boolean; readonly suppressed: boolean; readonly code?: OfferValidationCode; readonly message?: string }
export interface OfferPreview {
  readonly offerId: OfferId; readonly includedOfferIds: readonly OfferId[]; readonly validation: OfferValidationResult;
  readonly addedIds: readonly string[]; readonly updatedIds: readonly string[]; readonly removedIds: readonly string[];
  readonly touchedObserveIds: readonly string[]; readonly afterBeats: readonly Beat[]; readonly afterUnbeats: readonly Unbeat[];
  readonly afterSounds: readonly Sound[]; readonly afterBoundaries: readonly Boundary[];
  readonly afterSegments: readonly Segment[]; readonly afterSpans: readonly Span[];
}
export type OfferLiveStatus = "ready" | "requires_challenge" | "blocked_by_keep" | "blocked_by_clamp" | "blocked_by_dependency" | "stale" | "suppressed" | "invalid" | "accepted" | "rejected" | "superseded" | "invalidated";
export interface EvaluatedOfferState {
  readonly offerId: OfferId; readonly offer: Offer; readonly status: OfferLiveStatus;
  readonly actionable: boolean; readonly requiresChallengeConfirm: boolean;
  readonly requiredChallenges: readonly OfferChallenge[]; readonly includedOfferIds: readonly OfferId[];
  readonly validation: OfferValidationResult;
}
