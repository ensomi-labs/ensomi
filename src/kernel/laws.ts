// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

import { findSegment } from "../signals/store.ts";
import {
  type BeatId, type BoundaryId, type ChallengeAuthorization, type ChallengeKind, type ConstraintIntent,
  type DeltaOp, KernelError, type KernelState, type OfferChallenge, type OfferGroup, type OfferId,
  type OfferProposalId, type Sound, type SoundFacet, type SoundId, type SpanId,
  type TransitionOriginContext, type UnbeatId, type Us,
} from "../types/index.ts";

const ALL_FACETS: readonly SoundFacet[] = ["occurrence", "anchor", "voice", "span"];
const intentRank = (intent?: ConstraintIntent): number => (intent === "clamp" ? 2 : intent === "observe" ? 1 : 0);

export const hasChallengeAuth = (
  chs: readonly OfferChallenge[], auths: readonly ChallengeAuthorization[],
  kind: ChallengeKind, id: string, facet?: SoundFacet,
): boolean =>
  chs.some((c) => c.kind === kind && c.entityId === id && (facet === undefined || c.facet === facet) &&
    auths.some((a) => a.kind === kind && a.entityId === id && (facet === undefined || a.facet === facet)));

export const sameAnchors = (a: Sound["anchors"], b: Sound["anchors"]): boolean =>
  a.length === b.length && a.every((x, i) => x.role === b[i]?.role && x.atUs === b[i]?.atUs);

export function projectInterval(s: KernelState, lo: Us, hi: Us): string {
  const bnds = Array.from(s.boundaries.values()).filter((b) => b.atUs >= lo && b.atUs <= hi).map((b) => `${b.id}@${b.atUs}`).sort();
  const segs = s.segments.filter((g) => g.startUs < hi && g.endUs > lo)
    .map((g) => `${Math.max(g.startUs, lo)}-${Math.min(g.endUs, hi)}:${g.regime}:${g.kinematics}`).sort();
  const beats = Array.from(s.beats.values()).filter((b) => b.atUs >= lo && b.atUs <= hi)
    .map((b) => `${b.id}@${b.atUs}[${b.boundTo ? `${b.boundTo.soundId}:${b.boundTo.anchorRole}:${b.boundTo.anchorAtUs}` : ""}](${b.flags?.downbeat ?? false},${b.flags?.phraseReset ?? false},${b.flags?.fermata ?? false})`).sort();
  const unbeats = Array.from(s.unbeats.values()).filter((u) => u.atUs >= lo && u.atUs <= hi).map((u) => `${u.id}@${u.atUs}`).sort();
  const sounds = Array.from(s.sounds.values()).filter((x) => x.startUs <= hi && x.endUs >= lo)
    .map((x) => `${x.id}:${x.startUs}-${x.endUs}:${x.endKind}:${x.voiceGroupId ?? ""}[${x.anchors.map((a) => `${a.role}@${a.atUs}`).join(",")}]`).sort();
  return [bnds, segs, beats, unbeats, sounds].map((x) => x.join("|")).join("#");
}

export const hasHumanProtection = (s: KernelState): boolean =>
  Array.from(s.beats.values()).some((b) => b.intent !== undefined) ||
  Array.from(s.unbeats.values()).some((u) => u.intent !== undefined) ||
  Array.from(s.boundaries.values()).some((b) => b.intent !== undefined) ||
  Array.from(s.sounds.values()).some((x) => x.intents !== undefined && Object.keys(x.intents).length > 0) ||
  s.segments.some((g) => g.approval !== undefined) ||
  Array.from(s.spans.values()).some((p) => p.approval !== undefined);

function checkSegmentPartition(after: KernelState, dur: Us): void {
  const bnds = Array.from(after.boundaries.values()).sort((a, b) => a.atUs - b.atUs);
  const segs = after.segments;
  if (segs.length !== bnds.length + 1 || bnds.some((b, i) => b.atUs <= 0 || b.atUs >= dur || (i > 0 && bnds[i - 1]!.atUs === b.atUs))) {
    throw new KernelError("INVALID_PARTITION", "Invalid interior boundary set");
  }
  for (let i = 0, cur = 0; i < segs.length; i++) {
    const end = i < bnds.length ? bnds[i]!.atUs : dur;
    if (segs[i]!.startUs !== cur || segs[i]!.endUs !== end || end <= cur) throw new KernelError("INVALID_PARTITION", `Discontiguous segment ${segs[i]!.id}`);
    cur = end;
  }
}

function collectGroupIdsInto(groups: readonly OfferGroup[], target: string[]): void {
  for (const g of groups) {
    target.push(g.id);
    if (g.groups !== undefined) collectGroupIdsInto(g.groups, target);
  }
}

function countGroupIdMatches(groups: readonly OfferGroup[], id: string): number {
  let c = 0;
  for (const g of groups) {
    if (g.id === id) c += 1;
    if (g.groups !== undefined) c += countGroupIdMatches(g.groups, id);
  }
  return c;
}

function countIdOccurrences(s: KernelState, id: string): number {
  let c = (s.beats.has(id as BeatId) ? 1 : 0) + (s.unbeats.has(id as UnbeatId) ? 1 : 0) + (s.sounds.has(id as SoundId) ? 1 : 0) +
    (s.boundaries.has(id as BoundaryId) ? 1 : 0) + (s.spans.has(id as SpanId) ? 1 : 0) +
    (s.offers.has(id as OfferId) ? 1 : 0) + (s.offerProposals.has(id as OfferProposalId) ? 1 : 0) +
    (s.retiredIds.has(id) ? 1 : 0);
  for (const g of s.segments) if (g.id === id) c += 1;
  for (const p of s.offerProposals.values()) c += countGroupIdMatches(p.groups, id);
  return c;
}

function checkSoundBounds(x: Sound, dur: Us): void {
  if (x.startUs < 0 || x.endUs <= x.startUs || x.endUs > dur) {
    throw new KernelError("OUT_OF_BOUNDS", `Sound ${x.id} out of bounds`);
  }
  for (const a of x.anchors) {
    if (a.atUs < x.startUs || a.atUs > x.endUs) {
      throw new KernelError("OUT_OF_BOUNDS", `Anchor on sound ${x.id} at ${a.atUs} outside [${x.startUs}, ${x.endUs}]`);
    }
  }
}

function collectTouchedInfo(before: KernelState, after: KernelState, ops: readonly DeltaOp[]) {
  const ids = new Set<string>();
  const removedSoundIds = new Set<string>();
  const intervals: Array<[number, number]> = [];
  const addPt = (t?: number): void => { if (t !== undefined) intervals.push([t, t]); };
  const addRange = (lo?: number, hi?: number): void => { if (lo !== undefined && hi !== undefined) intervals.push([Math.min(lo, hi), Math.max(lo, hi)]); };

  for (const op of ops) {
    if ("id" in op) ids.add(op.id);
    if (op.kind === "place_boundary") { ids.add(op.leftSegmentId); ids.add(op.rightSegmentId); addPt(op.atUs); }
    else if (op.kind === "remove_boundary") { ids.add(op.mergedSegmentId); addPt(before.boundaries.get(op.id)?.atUs); }
    else if (op.kind === "move_boundary") addRange(before.boundaries.get(op.id)?.atUs, op.atUs);
    else if (op.kind === "remove_sound") removedSoundIds.add(op.id);
  }
  if (after.segments !== before.segments) {
    for (const g of before.segments) ids.add(g.id);
    for (const g of after.segments) ids.add(g.id);
  }
  for (const id of ids) {
    addPt(before.beats.get(id as BeatId)?.atUs); addPt(after.beats.get(id as BeatId)?.atUs);
    addPt(before.unbeats.get(id as UnbeatId)?.atUs); addPt(after.unbeats.get(id as UnbeatId)?.atUs);
    const [bs, as] = [before.sounds.get(id as SoundId), after.sounds.get(id as SoundId)];
    if (bs) addRange(bs.startUs, bs.endUs);
    if (as) addRange(as.startUs, as.endUs);
    const [bg, ag] = [findSegment(before, id as never), findSegment(after, id as never)];
    if (bg && (!ag || bg.regime !== ag.regime || bg.kinematics !== ag.kinematics || bg.startUs !== ag.startUs || bg.endUs !== ag.endUs)) addRange(bg.startUs, bg.endUs);
  }
  if (removedSoundIds.size > 0) {
    for (const b of before.beats.values()) if (b.boundTo && removedSoundIds.has(b.boundTo.soundId)) ids.add(b.id);
  }
  return { ids, intervals };
}

export function verifyTransitionLaws(before: KernelState, after: KernelState, context: TransitionOriginContext, ops?: readonly DeltaOp[]): void {
  const hasReset = ops?.some((o) => o.kind === "reset_entities") === true;
  if (context.kind === "user" && context.allowResetProtected !== true && hasReset && hasHumanProtection(before)) {
    throw new KernelError("PROTECTED_DOCUMENT", "Refusing silent wipe while human ConstraintIntent or Approval exists");
  }
  const dur = after.audio.durationUs;
  const incremental = ops !== undefined && !hasReset;
  const touched = incremental ? collectTouchedInfo(before, after, ops) : undefined;

  if (!incremental) {
    const groupIds: string[] = [];
    for (const p of after.offerProposals.values()) collectGroupIdsInto(p.groups, groupIds);
    const seen = new Set<string>();
    for (const keys of [after.beats.keys(), after.unbeats.keys(), after.sounds.keys(), after.boundaries.keys(), after.segments.map((g) => g.id), after.spans.keys(), after.offers.keys(), after.offerProposals.keys(), groupIds, after.retiredIds]) {
      for (const k of keys) {
        if (seen.has(k)) throw new KernelError(before.retiredIds.has(k) ? "RETIRED_ID_REUSE" : "DUPLICATE_ID", `Duplicate or retired ID '${k}'`);
        seen.add(k);
      }
    }
    for (const b of after.beats.values()) if (b.atUs < 0 || b.atUs > dur) throw new KernelError("OUT_OF_BOUNDS", `Beat ${b.id} out of bounds`);
    for (const u of after.unbeats.values()) if (u.atUs < 0 || u.atUs > dur) throw new KernelError("OUT_OF_BOUNDS", `Unbeat ${u.id} out of bounds`);
    for (const x of after.sounds.values()) checkSoundBounds(x, dur);
    for (const p of after.spans.values()) if (p.startUs < 0 || p.endUs <= p.startUs || p.endUs > dur) throw new KernelError("OUT_OF_BOUNDS", `Span ${p.id} out of bounds`);
    checkSegmentPartition(after, dur);
  } else {
    for (const id of touched!.ids) {
      if (countIdOccurrences(after, id) > 1) throw new KernelError(before.retiredIds.has(id) ? "RETIRED_ID_REUSE" : "DUPLICATE_ID", `Duplicate or retired ID '${id}'`);
      const b = after.beats.get(id as BeatId);
      if (b && (b.atUs < 0 || b.atUs > dur)) throw new KernelError("OUT_OF_BOUNDS", `Beat ${b.id} out of bounds`);
      const u = after.unbeats.get(id as UnbeatId);
      if (u && (u.atUs < 0 || u.atUs > dur)) throw new KernelError("OUT_OF_BOUNDS", `Unbeat ${u.id} out of bounds`);
      const x = after.sounds.get(id as SoundId);
      if (x) checkSoundBounds(x, dur);
      const p = after.spans.get(id as SpanId);
      if (p && (p.startUs < 0 || p.endUs <= p.startUs || p.endUs > dur)) throw new KernelError("OUT_OF_BOUNDS", `Span ${p.id} out of bounds`);
    }
    if (after.boundaries !== before.boundaries || after.segments !== before.segments) checkSegmentPartition(after, dur);
  }

  if (context.kind !== "offer") return;
  if (hasReset) throw new KernelError("INVALID_OPERATION", "Offers cannot reset entities");
  const checkIds = touched
    ? touched.ids
    : new Set<string>([...before.beats.keys(), ...after.beats.keys(), ...before.unbeats.keys(), ...after.unbeats.keys(), ...before.sounds.keys(), ...after.sounds.keys(), ...before.boundaries.keys(), ...after.boundaries.keys(), ...before.spans.keys(), ...after.spans.keys()]);
  const { challenges: chs, authorizations: auths } = context;

  for (const id of checkIds) {
    const [bb, nb] = [before.beats.get(id as BeatId), after.beats.get(id as BeatId)];
    if (nb && nb !== bb && (nb.provenance.kind !== "offer" || intentRank(nb.intent) > intentRank(bb?.intent))) {
      throw new KernelError("INVALID_OPERATION", `Offer unauthorized beat ${nb.id}`);
    }
    if (bb?.intent === "clamp") {
      const intact = nb !== undefined && nb.intent === "clamp" && nb.atUs === bb.atUs && nb.boundTo?.soundId === bb.boundTo?.soundId &&
        nb.boundTo?.anchorRole === bb.boundTo?.anchorRole && nb.boundTo?.anchorAtUs === bb.boundTo?.anchorAtUs &&
        (bb.boundTo === undefined || before.sounds.has(bb.boundTo.soundId) === after.sounds.has(bb.boundTo.soundId));
      if (!intact && !hasChallengeAuth(chs, auths, "override_clamp", bb.id)) throw new KernelError("PROTECTED_CLAMP", `Protected clamped beat ${bb.id}`);
    }

    const [bu, nu] = [before.unbeats.get(id as UnbeatId), after.unbeats.get(id as UnbeatId)];
    if (nu && nu !== bu && (nu.provenance.kind !== "offer" || intentRank(nu.intent) > intentRank(bu?.intent))) {
      throw new KernelError("INVALID_OPERATION", `Offer unauthorized unbeat ${nu.id}`);
    }
    if (bu?.intent === "clamp" && !(nu !== undefined && nu.intent === "clamp" && nu.atUs === bu.atUs) && !hasChallengeAuth(chs, auths, "override_clamp", bu.id)) {
      throw new KernelError("PROTECTED_CLAMP", `Protected clamped unbeat ${bu.id}`);
    }

    const [bbnd, nbnd] = [before.boundaries.get(id as BoundaryId), after.boundaries.get(id as BoundaryId)];
    if (nbnd && nbnd !== bbnd && (nbnd.provenance.kind !== "offer" || intentRank(nbnd.intent) > intentRank(bbnd?.intent))) {
      throw new KernelError("INVALID_OPERATION", `Offer unauthorized boundary ${nbnd.id}`);
    }
    if (bbnd?.intent === "clamp" && !(nbnd !== undefined && nbnd.intent === "clamp" && nbnd.atUs === bbnd.atUs) && !hasChallengeAuth(chs, auths, "override_clamp", bbnd.id)) {
      throw new KernelError("PROTECTED_CLAMP", `Protected clamped boundary ${bbnd.id}`);
    }

    const [bs, ns] = [before.sounds.get(id as SoundId), after.sounds.get(id as SoundId)];
    if (ns && ns !== bs) {
      if (ns.provenance.kind !== "offer" || ALL_FACETS.some((f) => intentRank(ns.intents?.[f]) > intentRank(bs?.intents?.[f]))) {
        throw new KernelError("INVALID_OPERATION", `Offer unauthorized sound ${ns.id}`);
      }
    }
    if (bs?.intents) {
      for (const f of ALL_FACETS) {
        if (bs.intents[f] !== "clamp") continue;
        const ok = ns !== undefined && ns.intents?.[f] === "clamp" &&
          (f === "anchor" || f === "occurrence" ? ns.startUs === bs.startUs && sameAnchors(ns.anchors, bs.anchors) : f === "voice" ? ns.voiceGroupId === bs.voiceGroupId : ns.endUs === bs.endUs && ns.endKind === bs.endKind);
        if (!ok && !hasChallengeAuth(chs, auths, "override_sound_facet", bs.id, f)) throw new KernelError("PROTECTED_CLAMP", `Protected clamped '${f}' facet on sound ${bs.id}`);
      }
    }

    const [bsp, nsp] = [before.spans.get(id as SpanId), after.spans.get(id as SpanId)];
    if (nsp?.approval && (!bsp?.approval || nsp.approval.id !== bsp.approval.id || nsp.approval.txId !== bsp.approval.txId)) {
      throw new KernelError("INVALID_OPERATION", `Offer cannot fabricate approval on span ${nsp.id}`);
    }
  }

  for (const seg of after.segments) {
    if (seg.approval) {
      const bseg = findSegment(before, seg.id);
      if (!bseg?.approval || seg.approval.id !== bseg.approval.id || seg.approval.txId !== bseg.approval.txId) {
        throw new KernelError("INVALID_OPERATION", `Offer cannot fabricate approval on segment ${seg.id}`);
      }
    }
  }

  const mayOverlap = (lo: Us, hi: Us): boolean => !touched || touched.intervals.some(([a, b]) => a <= hi && b >= lo);
  for (const seg of before.segments) {
    if (!seg.approval) continue;
    const nseg = findSegment(after, seg.id);
    const intact = nseg?.approval !== undefined && nseg.startUs === seg.startUs && nseg.endUs === seg.endUs &&
      (!mayOverlap(seg.startUs, seg.endUs) || projectInterval(before, seg.startUs, seg.endUs) === projectInterval(after, seg.startUs, seg.endUs));
    if (!intact && !hasChallengeAuth(chs, auths, "reopen_keep", seg.id)) throw new KernelError("PROTECTED_KEEP", `Protected kept segment ${seg.id}`);
  }
  for (const sp of before.spans.values()) {
    if (sp.policy !== "keep" || !sp.approval) continue;
    const nsp = after.spans.get(sp.id);
    const intact = nsp?.policy === "keep" && nsp.approval !== undefined && nsp.startUs === sp.startUs && nsp.endUs === sp.endUs &&
      (!mayOverlap(sp.startUs, sp.endUs) || projectInterval(before, sp.startUs, sp.endUs) === projectInterval(after, sp.startUs, sp.endUs));
    if (!intact && !hasChallengeAuth(chs, auths, "reopen_keep", sp.id)) throw new KernelError("PROTECTED_KEEP", `Protected kept span ${sp.id}`);
  }
}
