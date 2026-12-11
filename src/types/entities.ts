import type {
  ApprovalId, BeatId, BoundaryId, OfferId, RangeUs, Revision, SegmentId,
  SoundId, SpanId, TxId, UnbeatId, Us,
} from "./time.ts";

export type OfferScopeKind = "song" | "segment" | "span";
export interface OfferScope { readonly kind: OfferScopeKind; readonly range: RangeUs }
export type ProvenanceKind = "import" | "rule" | "user";
export type Provenance =
  | { readonly kind: "import" }
  | { readonly kind: "rule"; readonly txId: TxId }
  | { readonly kind: "user"; readonly txId: TxId }
  | { readonly kind: "offer"; readonly offerId: OfferId; readonly txId: TxId; readonly scope: OfferScopeKind };

/**
 * Low-level kernel epistemic protection and UI edit-door mark (`observe` = refinable human hint;
 * `clamp` = protected `0 µs` pin/anchor blocking unchallenged offers).
 *
 * Distinct from the typed soft constraints across rhythm-grammar subspaces produced upstream by
 * the Human Intent Interpretation Layer.
 */
export type ConstraintIntent = "observe" | "clamp";
/** Parked (`d-poc-before-kernel-trim-20261207`): facet scope for parked `Sound` entities; retained untouched pending POC. */
export type SoundFacet = "occurrence" | "anchor" | "voice" | "span";
export type SnapRole = "transient_attack" | "p_center" | "harmonic_change" | "release";
export type SoundEndKind = "observed" | "estimated" | "right_censored";
/** Parked (`d-poc-before-kernel-trim-20261207`): source-role taxonomy for parked `Sound` entities; retained untouched pending POC. */
export type SoundSourceRole = "percussive" | "bass" | "harmony" | "vocal_lead";
export type SegmentRegime = "auto" | "free" | "break";
export type SegmentKinematics = "steady" | "ramp" | "rubato" | "unknown";
export type SpanPolicy = "keep" | "free";
export type LayerName = "sounds" | "segmentation" | "pulse" | "offers";

export interface Approval { readonly id: ApprovalId; readonly txId: TxId; readonly createdAtRev: Revision }
export interface SoundAnchor { readonly role: SnapRole; readonly atUs: Us; readonly confidence?: number }
export interface BeatSoundBinding { readonly soundId: SoundId; readonly anchorRole: SnapRole; readonly anchorAtUs: Us }
export interface BeatFlags { readonly downbeat?: boolean; readonly phraseReset?: boolean; readonly fermata?: boolean }
export interface SoundCharacteristics { readonly pitchHz?: number; readonly brightness?: number; readonly loudnessDb?: number }
export interface ReplacedBeatRef { readonly beatId: BeatId; readonly creationTxId: TxId; readonly priorRevision: Revision; readonly atUs: Us }

/**
 * Flat materialized pulse point tracked by the v2 epistemic lock / journal kernel.
 *
 * Higher-level parametric rhythm structure (`KeyframeWarpIR`, beat-indexed `MicroSpan`s for
 * subdivisions/continuous swing/groupings, and `anchored | virtual` realization) lives above this
 * layer until promoted into the grammar-space IR.
 */
export interface Beat { readonly id: BeatId; readonly atUs: Us; readonly provenance: Provenance; readonly intent?: ConstraintIntent; readonly boundTo?: BeatSoundBinding; readonly flags?: BeatFlags; readonly revision: Revision }
export interface Unbeat { readonly id: UnbeatId; readonly atUs: Us; readonly provenance: Provenance; readonly intent?: ConstraintIntent; readonly replaces?: ReplacedBeatRef; readonly revision: Revision }
/**
 * Parked (`d-poc-before-kernel-trim-20261207`): sound-understanding entity retained untouched in
 * `agy/ts-kernel` pending rhythm-tracking POC validation.
 */
export interface Sound {
  readonly id: SoundId; readonly startUs: Us; readonly endUs: Us; readonly endKind: SoundEndKind;
  readonly provenance: Provenance; readonly anchors: readonly SoundAnchor[]; readonly characteristics?: SoundCharacteristics;
  readonly voiceGroupId?: string; readonly intents?: Partial<Record<SoundFacet, ConstraintIntent>>;
  readonly revision: Revision;
}
export interface Boundary { readonly id: BoundaryId; readonly atUs: Us; readonly provenance: Provenance; readonly intent?: ConstraintIntent; readonly revision: Revision }
export interface Segment { readonly id: SegmentId; readonly startUs: Us; readonly endUs: Us; readonly regime: SegmentRegime; readonly kinematics: SegmentKinematics; readonly approval?: Approval; readonly revision: Revision }
export interface Span { readonly id: SpanId; readonly startUs: Us; readonly endUs: Us; readonly policy: SpanPolicy; readonly approval?: Approval; readonly revision: Revision }

/**
 * Raw low-level entity constraint variables emitted by `signals/constraints.ts`.
 *
 * Represents pointwise kernel state projections only — NOT the typed grammar-space constraint
 * vocabulary emitted by the Human Intent Interpretation Layer.
 */
export type ConstraintVariable = "offset" | "pulse_exists" | "boundaries" | "period" | "phase" | "level" | "subdivision" | "sound_binding";
export interface ObserveConstraint { readonly form: "observe"; readonly variable: ConstraintVariable; readonly value: number | string; readonly range: RangeUs; readonly sourceId: string; readonly staleBinding?: boolean }
export interface ClampConstraint { readonly form: "clamp"; readonly variable: ConstraintVariable; readonly value: number | string; readonly range: RangeUs; readonly sourceId: string; readonly staleBinding?: boolean }
export interface ForbidConstraint { readonly form: "forbid"; readonly variable: "pulse_exists"; readonly target: "beat"; readonly range: RangeUs; readonly sourceId: string }
export interface FreezeConstraint { readonly form: "freeze"; readonly range: RangeUs; readonly reason: "segment_keep" | "span_keep"; readonly sourceId: string }
export type ConstraintIR = ObserveConstraint | ClampConstraint | ForbidConstraint | FreezeConstraint;
export interface LayerRevisions { readonly sounds: Revision; readonly segmentation: Revision; readonly pulse: Revision; readonly offers: Revision }
