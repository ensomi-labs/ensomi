import type {
  Approval, AudioBinding, Beat, BeatFlags, BeatId, BeatSoundBinding, Boundary, BoundaryId,
  LayerName, LayerRevisions, OfferId, Origin, RangeUs, Revision, Segment, SegmentId,
  SegmentKinematics, SegmentRegime, Sound, SoundAnchor, SoundCharacteristics, SoundClass,
  SoundClassId, SoundEndKind, SoundFacet, SoundId, Span, SpanId, SpanPolicy, TxId, Unbeat,
  UnbeatId, Us, VerdictKind,
} from "./index.ts";

export type SignalLane = "song_open" | "micro_assist" | "heavy_recompute";
export type ChallengeKind = "confirm_replacement" | "clear_verdict";
export type OfferStatus = "pending" | "accepted" | "superseded" | "rejected";
export type TempoPointKind = "steady" | "ramp" | "free_pulse" | "fermata_hold";

export interface SignalTrigger { readonly lane: SignalLane; readonly scope: RangeUs; readonly reason: string }
export interface RangeReadEntry { readonly kind: "beats" | "sounds" | "segments"; readonly range: RangeUs; readonly signature: string }
export interface ReadStamp {
  readonly audioEpoch: number;
  readonly layers: Partial<Record<LayerName, Revision>>;
  readonly entities: Readonly<Record<string, Revision>>;
  readonly ranges?: readonly RangeReadEntry[];
}
export interface OfferChallenge { readonly kind: ChallengeKind; readonly entityId: string; readonly facet?: SoundFacet; readonly reason?: string }
export interface ChallengeAuthorization { readonly kind: ChallengeKind; readonly entityId: string; readonly facet?: SoundFacet }

export type DeltaOp =
  | { readonly kind: "bind_audio"; readonly audio: AudioBinding; readonly rootSegmentId: SegmentId }
  | { readonly kind: "reset_entities"; readonly rootSegmentId: SegmentId }
  | { readonly kind: "upsert_beat"; readonly id: BeatId; readonly atUs: Us; readonly origin: Origin; readonly verdictKind?: VerdictKind; readonly boundTo?: BeatSoundBinding | null; readonly flags?: BeatFlags }
  | { readonly kind: "remove_beat"; readonly id: BeatId }
  | { readonly kind: "upsert_unbeat"; readonly id: UnbeatId; readonly atUs: Us; readonly origin: Origin; readonly verdictKind?: VerdictKind; readonly exclusionUs?: Us; readonly replacesBeatId?: BeatId }
  | { readonly kind: "remove_unbeat"; readonly id: UnbeatId }
  | { readonly kind: "upsert_sound"; readonly id: SoundId; readonly startUs: Us; readonly endUs: Us; readonly endKind: SoundEndKind; readonly origin: Origin; readonly anchors: readonly SoundAnchor[]; readonly characteristics?: SoundCharacteristics; readonly voiceGroupId?: string; readonly classId?: SoundClassId; readonly confirmFacet?: SoundFacet }
  | { readonly kind: "remove_sound"; readonly id: SoundId }
  | { readonly kind: "upsert_sound_class"; readonly id: SoundClassId; readonly label?: string; readonly origin: Origin }
  | { readonly kind: "place_boundary"; readonly id: BoundaryId; readonly atUs: Us; readonly origin: Origin; readonly verdictKind?: VerdictKind; readonly leftSegmentId: SegmentId; readonly rightSegmentId: SegmentId }
  | { readonly kind: "move_boundary"; readonly id: BoundaryId; readonly atUs: Us; readonly verdictKind?: VerdictKind }
  | { readonly kind: "remove_boundary"; readonly id: BoundaryId; readonly mergedSegmentId: SegmentId }
  | { readonly kind: "update_segment"; readonly id: SegmentId; readonly regime?: SegmentRegime; readonly kinematics?: SegmentKinematics; readonly approval?: Approval | null }
  | { readonly kind: "upsert_span"; readonly id: SpanId; readonly startUs: Us; readonly endUs: Us; readonly policy: SpanPolicy; readonly approval?: Approval | null }
  | { readonly kind: "remove_span"; readonly id: SpanId }
  | { readonly kind: "set_verdict"; readonly targetKind: "beat" | "unbeat" | "boundary" | "sound"; readonly id: string; readonly verdictKind: VerdictKind | null; readonly facet?: SoundFacet };

export interface StateDelta { readonly ops: readonly DeltaOp[] }

export interface Offer {
  readonly id: OfferId;
  readonly batchId: string;
  readonly alternativeGroup: string;
  readonly lane: SignalLane;
  readonly delta: StateDelta;
  readonly challenges: readonly OfferChallenge[];
  readonly readStamp: ReadStamp;
  readonly status: OfferStatus;
  readonly summary?: string;
}

export interface RejectedSuppression { readonly offerId: OfferId; readonly readStamp: ReadStamp; readonly ops: readonly DeltaOp[] }

export type TransitionOriginContext =
  | { readonly kind: "user"; readonly allowResetProtected?: boolean }
  | { readonly kind: "offer"; readonly offerId: OfferId; readonly challenges: readonly OfferChallenge[]; readonly authorizations: readonly ChallengeAuthorization[] };

export interface TraceTransaction {
  readonly txId: TxId;
  readonly label: string;
  readonly delta: StateDelta;
  readonly context: TransitionOriginContext;
  readonly prereqIds: readonly string[];
  readonly createdIds: readonly string[];
}

export interface KernelState {
  readonly audio: AudioBinding | null;
  readonly audioEpoch: number;
  readonly beats: ReadonlyMap<BeatId, Beat>;
  readonly unbeats: ReadonlyMap<UnbeatId, Unbeat>;
  readonly sounds: ReadonlyMap<SoundId, Sound>;
  readonly soundClasses: ReadonlyMap<SoundClassId, SoundClass>;
  readonly boundaries: ReadonlyMap<BoundaryId, Boundary>;
  readonly segments: ReadonlyMap<SegmentId, Segment>;
  readonly spans: ReadonlyMap<SpanId, Span>;
  readonly offers: ReadonlyMap<OfferId, Offer>;
  readonly suppressedRejections: readonly RejectedSuppression[];
  readonly trace: readonly TraceTransaction[];
  readonly retractedTxIds: ReadonlySet<TxId>;
  readonly orphanedTxIds: ReadonlySet<TxId>;
  readonly retiredIds: ReadonlySet<string>;
  readonly layerRevisions: LayerRevisions;
  readonly nextRevision: Revision;
  readonly nextTxId: TxId;
  readonly nextEntityCounter: number;
}

export interface OfferValidationResult {
  readonly valid: boolean;
  readonly stale: boolean;
  readonly suppressed: boolean;
  readonly code?: "STALE_OFFER" | "SUPPRESSED_OFFER" | "PROTECTED_VERIFIED" | "PROTECTED_KEEP" | "INVALID_OFFER";
  readonly message?: string;
}

export interface OfferPreview {
  readonly offerId: OfferId;
  readonly validation: OfferValidationResult;
  readonly addedIds: readonly string[];
  readonly updatedIds: readonly string[];
  readonly removedIds: readonly string[];
  readonly afterBeats: readonly Beat[];
  readonly afterUnbeats: readonly Unbeat[];
  readonly afterSounds: readonly Sound[];
  readonly afterBoundaries: readonly Boundary[];
  readonly afterSegments: readonly Segment[];
}

export interface TempoPoint {
  readonly kind: TempoPointKind;
  readonly atUs: Us;
  readonly endUs: Us;
  readonly startPeriodUs?: number;
  readonly endPeriodUs?: number;
  readonly bpm?: number;
  readonly endBpm?: number;
  readonly intervalCount: number;
  readonly segmentId: SegmentId;
}

export interface GridResidual {
  readonly soundId: SoundId;
  readonly soundAtUs: Us;
  readonly slotBeatId?: BeatId;
  readonly slotAtUs?: Us;
  readonly residualUs?: number;
  readonly offGrid: boolean;
}

export interface TroubleSpan {
  readonly range: RangeUs;
  readonly reason: "unexplained_sounds" | "stale_binding" | "unknown_kinematics" | "passive_keep_advisory";
  readonly severity: number;
  readonly relatedIds: readonly string[];
}

export interface InboxViewData {
  readonly actionableOffers: readonly Offer[];
  readonly passiveKeepAdvisories: readonly Offer[];
  readonly troubleSpans: readonly TroubleSpan[];
}
