import type {
  ApprovalId, BeatId, BoundaryId, RangeUs, Revision, SegmentId,
  SoundClassId, SoundId, SpanId, TxId, UnbeatId, Us,
} from "./time.ts";

export type Origin = "import" | "model" | "rule" | "user";
export type VerdictKind = "placed" | "adjusted" | "confirmed";
export type SoundFacet = "occurrence" | "anchor" | "voice" | "span";
export type SnapRole = "transient_attack" | "p_center" | "harmonic_change" | "release";
export type SoundEndKind = "observed" | "estimated" | "right_censored";
export type SegmentRegime = "auto" | "free" | "break";
export type SegmentKinematics = "steady" | "ramp" | "rubato" | "unknown";
export type SpanPolicy = "keep" | "free";
export type LayerName = "audio" | "evidence" | "sounds" | "segmentation" | "pulse" | "views";

export interface Verdict { readonly kind: VerdictKind; readonly txId: TxId; readonly atRev: Revision }
export interface SoundVerdict extends Verdict { readonly facet: SoundFacet }
export interface Approval { readonly id: ApprovalId; readonly txId: TxId; readonly createdAtRev: Revision }
export interface SoundAnchor { readonly role: SnapRole; readonly atUs: Us; readonly confidence?: number }
export interface BeatSoundBinding { readonly soundId: SoundId; readonly anchorRole: SnapRole; readonly anchorAtUs: Us }
export interface BeatFlags { readonly downbeat?: boolean; readonly phraseReset?: boolean; readonly fermata?: boolean }
export interface SoundCharacteristics { readonly pitchHz?: number; readonly brightness?: number; readonly loudnessDb?: number }

export interface Beat {
  readonly id: BeatId;
  readonly atUs: Us;
  readonly origin: Origin;
  readonly verdict?: Verdict;
  readonly boundTo?: BeatSoundBinding;
  readonly flags?: BeatFlags;
  readonly revision: Revision;
}

export interface ReplacedBeatRef {
  readonly beatId: BeatId;
  readonly creationTxId: TxId;
  readonly priorRevision: Revision;
  readonly atUs: Us;
}

export interface Unbeat {
  readonly id: UnbeatId;
  readonly atUs: Us;
  readonly origin: Origin;
  readonly verdict?: Verdict;
  readonly exclusionUs?: Us;
  readonly replaces?: ReplacedBeatRef;
  readonly revision: Revision;
}

export interface Sound {
  readonly id: SoundId;
  readonly startUs: Us;
  readonly endUs: Us;
  readonly endKind: SoundEndKind;
  readonly origin: Origin;
  readonly anchors: readonly SoundAnchor[];
  readonly characteristics?: SoundCharacteristics;
  readonly voiceGroupId?: string;
  readonly classId?: SoundClassId;
  readonly verdicts?: Partial<Record<SoundFacet, SoundVerdict>>;
  readonly revision: Revision;
}

export interface SoundClass { readonly id: SoundClassId; readonly label?: string; readonly origin: Origin; readonly revision: Revision }
export interface Boundary { readonly id: BoundaryId; readonly atUs: Us; readonly origin: Origin; readonly verdict?: Verdict; readonly revision: Revision }

export interface Segment {
  readonly id: SegmentId;
  readonly startUs: Us;
  readonly endUs: Us;
  readonly regime: SegmentRegime;
  readonly kinematics: SegmentKinematics;
  readonly approval?: Approval;
  readonly revision: Revision;
}

export interface Span {
  readonly id: SpanId;
  readonly startUs: Us;
  readonly endUs: Us;
  readonly policy: SpanPolicy;
  readonly approval?: Approval;
  readonly revision: Revision;
}

export type ConstraintVariable = "offset" | "pulse_exists" | "boundaries" | "period" | "phase" | "level" | "subdivision" | "sound_binding";

export interface ObserveConstraint {
  readonly form: "observe";
  readonly variable: ConstraintVariable;
  readonly value: number | string;
  readonly sigmaUs: number;
  readonly range: RangeUs;
  readonly sourceId: string;
  readonly staleBinding?: boolean;
}

export interface ClampConstraint {
  readonly form: "clamp";
  readonly variable: ConstraintVariable;
  readonly value: number | string;
  readonly range: RangeUs;
  readonly sourceId: string;
  readonly staleBinding?: boolean;
}

export interface ForbidConstraint {
  readonly form: "forbid";
  readonly variable: ConstraintVariable;
  readonly target: string;
  readonly range: RangeUs;
  readonly sourceId: string;
}

export interface FreezeConstraint {
  readonly form: "freeze";
  readonly range: RangeUs;
  readonly reason: "segment_keep" | "span_keep";
  readonly sourceId: string;
}

export type ConstraintIR = ObserveConstraint | ClampConstraint | ForbidConstraint | FreezeConstraint;

export interface LayerRevisions {
  readonly audio: Revision;
  readonly evidence: Revision;
  readonly sounds: Revision;
  readonly segmentation: Revision;
  readonly pulse: Revision;
  readonly views: Revision;
}
