// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

export type Brand<T, B extends string> = T & { readonly __brand: B };
export type Us = Brand<number, "Us">;
export type SampleIndex = Brand<number, "SampleIndex">;
export type Revision = Brand<number, "Revision">;
export type TxId = Brand<number, "TxId">;
export type EntityKind =
  | "beat"
  | "unbeat"
  | "sound"
  | "boundary"
  | "segment"
  | "span"
  | "approval"
  | "offer"
  | "offer_proposal"
  | "offer_group";
export type EntityId<K extends EntityKind = EntityKind> = Brand<string, `EntityId:${K}`>;
export type BeatId = EntityId<"beat">;
export type UnbeatId = EntityId<"unbeat">;
export type SoundId = EntityId<"sound">;
export type BoundaryId = EntityId<"boundary">;
export type SegmentId = EntityId<"segment">;
export type SpanId = EntityId<"span">;
export type ApprovalId = EntityId<"approval">;
export type OfferId = EntityId<"offer">;
export type OfferProposalId = EntityId<"offer_proposal">;
export type OfferGroupId = EntityId<"offer_group">;

export const US_PER_SEC = 1_000_000;
export const US_PER_MS = 1_000;

export type KernelErrorCode =
  | "INVALID_SCALAR" | "OUT_OF_BOUNDS" | "DUPLICATE_ID" | "RETIRED_ID_REUSE"
  | "INVALID_PARTITION" | "MISSING_ENTITY" | "PROTECTED_CLAMP" | "PROTECTED_KEEP"
  | "PROTECTED_DOCUMENT" | "STALE_OFFER" | "SUPPRESSED_OFFER" | "BLOCKED_BY_DEPENDENCY"
  | "CONFLICTING_OFFERS" | "INVALID_OFFER_STATE" | "INVALID_OPERATION";

export class KernelError extends Error {
  readonly code: KernelErrorCode;
  constructor(code: KernelErrorCode, message: string) {
    super(message);
    this.name = "KernelError";
    this.code = code;
  }
}

export interface RangeUs { readonly startUs: Us; readonly endUs: Us }
export interface AudioBinding { readonly audioHash: string; readonly sampleRateHz: number; readonly sampleCount: SampleIndex; readonly durationUs: Us }

export function us(value: number): Us {
  if (!Number.isSafeInteger(value) || value < 0) throw new KernelError("INVALID_SCALAR", `Invalid Us: ${String(value)}`);
  return (value === 0 ? 0 : value) as Us;
}
export function sampleIndex(value: number): SampleIndex {
  if (!Number.isSafeInteger(value) || value < 0) throw new KernelError("INVALID_SCALAR", `Invalid SampleIndex: ${String(value)}`);
  return (value === 0 ? 0 : value) as SampleIndex;
}
export function revision(value: number): Revision {
  if (!Number.isSafeInteger(value) || value < 0) throw new KernelError("INVALID_SCALAR", `Invalid Revision: ${String(value)}`);
  return (value === 0 ? 0 : value) as Revision;
}
export function txId(value: number): TxId {
  if (!Number.isSafeInteger(value) || value <= 0) throw new KernelError("INVALID_SCALAR", `Invalid TxId: ${String(value)}`);
  return value as TxId;
}
export function entityId<K extends EntityKind>(kind: K, raw: string): EntityId<K> {
  if (raw.length === 0) throw new KernelError("INVALID_SCALAR", `Empty ${kind} ID`);
  return raw as EntityId<K>;
}
export function sampleToUs(sample: SampleIndex | number, sampleRateHz: number): Us {
  const s = sampleIndex(sample);
  if (!Number.isFinite(sampleRateHz) || sampleRateHz <= 0) throw new KernelError("INVALID_SCALAR", `Invalid rate: ${String(sampleRateHz)}`);
  const wholeSec = Math.floor(s / sampleRateHz);
  return us(wholeSec * US_PER_SEC + Math.round(((s - wholeSec * sampleRateHz) * US_PER_SEC) / sampleRateHz));
}
export function usToNearestSample(atUs: Us | number, sampleRateHz: number): SampleIndex {
  const t = us(atUs);
  if (!Number.isFinite(sampleRateHz) || sampleRateHz <= 0) throw new KernelError("INVALID_SCALAR", `Invalid rate: ${String(sampleRateHz)}`);
  const wholeSec = Math.floor(t / US_PER_SEC);
  return sampleIndex(Math.round(wholeSec * sampleRateHz + Math.round(((t - wholeSec * US_PER_SEC) * sampleRateHz) / US_PER_SEC)));
}
export function secToUs(seconds: number): Us {
  if (!Number.isFinite(seconds) || seconds < 0) throw new KernelError("INVALID_SCALAR", `Invalid seconds: ${String(seconds)}`);
  return us(Math.round(seconds * US_PER_SEC));
}
export const usToSec = (atUs: Us | number): number => us(atUs) / US_PER_SEC;
export function rangeUs(start: Us | number, end: Us | number): RangeUs {
  const [startUs, endUs] = [us(start), us(end)];
  if (endUs < startUs) throw new KernelError("OUT_OF_BOUNDS", `Invalid range [${startUs}, ${endUs}]`);
  return { startUs, endUs };
}
export const rangesOverlap = (a: RangeUs, b: RangeUs): boolean => a.startUs < b.endUs && b.startUs < a.endUs;
export const pointInClosedRange = (atUs: Us, range: RangeUs): boolean => atUs >= range.startUs && atUs <= range.endUs;
