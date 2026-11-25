import {
  type ChallengeAuthorization, type DeltaOp, KernelError, type KernelState,
  type OfferChallenge, type Sound, type SoundFacet, type TransitionOriginContext, type Us,
} from "../types/index.ts";

const hasAuth = (chs: readonly OfferChallenge[], auths: readonly ChallengeAuthorization[], id: string, facet?: SoundFacet): boolean =>
  chs.some((c) => c.entityId === id && (facet === undefined || c.facet === facet) &&
    auths.some((a) => a.kind === c.kind && a.entityId === c.entityId && (facet === undefined || a.facet === facet)));

const sameAnchors = (a: Sound["anchors"], b: Sound["anchors"]): boolean =>
  a.length === b.length && a.every((x, i) => x.role === b[i]?.role && x.atUs === b[i]?.atUs);

function projectInterval(s: KernelState, lo: Us, hi: Us): string {
  const bnds = Array.from(s.boundaries.values()).filter((b) => b.atUs >= lo && b.atUs <= hi).map((b) => `${b.id}@${b.atUs}`).sort();
  const segs = Array.from(s.segments.values()).filter((g) => g.startUs < hi && g.endUs > lo)
    .map((g) => `${Math.max(g.startUs, lo)}-${Math.min(g.endUs, hi)}:${g.regime}:${g.kinematics}`).sort();
  const beats = Array.from(s.beats.values()).filter((b) => b.atUs >= lo && b.atUs <= hi)
    .map((b) => `${b.id}@${b.atUs}[${b.boundTo ? `${b.boundTo.soundId}:${b.boundTo.anchorRole}:${b.boundTo.anchorAtUs}` : ""}](${b.flags?.downbeat ?? false},${b.flags?.phraseReset ?? false},${b.flags?.fermata ?? false})`).sort();
  const unbeats = Array.from(s.unbeats.values()).filter((u) => u.atUs >= lo && u.atUs <= hi).map((u) => `${u.id}@${u.atUs}:${u.exclusionUs ?? ""}`).sort();
  const sounds = Array.from(s.sounds.values()).filter((x) => x.startUs <= hi && x.endUs >= lo)
    .map((x) => `${x.id}:${x.startUs}-${x.endUs}:${x.endKind}:${x.voiceGroupId ?? ""}:${x.classId ?? ""}[${x.anchors.map((a) => `${a.role}@${a.atUs}`).join(",")}]`).sort();
  return [bnds, segs, beats, unbeats, sounds].map((x) => x.join("|")).join("#");
}

export const hasHumanProtection = (s: KernelState): boolean =>
  Array.from(s.beats.values()).some((b) => b.verdict !== undefined) ||
  Array.from(s.unbeats.values()).some((u) => u.verdict !== undefined) ||
  Array.from(s.boundaries.values()).some((b) => b.verdict !== undefined) ||
  Array.from(s.sounds.values()).some((x) => x.verdicts !== undefined && Object.keys(x.verdicts).length > 0) ||
  Array.from(s.segments.values()).some((g) => g.approval !== undefined) ||
  Array.from(s.spans.values()).some((p) => p.approval !== undefined);

export function verifyTransitionLaws(before: KernelState, after: KernelState, context: TransitionOriginContext, ops?: readonly DeltaOp[]): void {
  if (context.kind === "user" && context.allowResetProtected !== true && ops?.some((o) => o.kind === "reset_entities") === true && hasHumanProtection(before)) {
    throw new KernelError("PROTECTED_DOCUMENT", "Refusing silent wipe while human Verdict or Approval exists");
  }
  const seen = new Set<string>();
  for (const keys of [after.beats.keys(), after.unbeats.keys(), after.sounds.keys(), after.soundClasses.keys(), after.boundaries.keys(), after.segments.keys(), after.spans.keys(), after.retiredIds]) {
    for (const k of keys) { if (seen.has(k)) throw new KernelError("DUPLICATE_ID", `Duplicate ID '${k}'`); seen.add(k); }
  }
  if (after.audio !== null) {
    const dur = after.audio.durationUs;
    for (const b of after.beats.values()) if (b.atUs < 0 || b.atUs > dur) throw new KernelError("OUT_OF_BOUNDS", `Beat ${b.id} out of bounds`);
    for (const u of after.unbeats.values()) if (u.atUs < 0 || u.atUs > dur) throw new KernelError("OUT_OF_BOUNDS", `Unbeat ${u.id} out of bounds`);
    for (const x of after.sounds.values()) if (x.startUs < 0 || x.endUs <= x.startUs || x.endUs > dur) throw new KernelError("OUT_OF_BOUNDS", `Sound ${x.id} out of bounds`);
    for (const p of after.spans.values()) if (p.startUs < 0 || p.endUs <= p.startUs || p.endUs > dur) throw new KernelError("OUT_OF_BOUNDS", `Span ${p.id} out of bounds`);
    const bnds = Array.from(after.boundaries.values()).sort((a, b) => a.atUs - b.atUs);
    const segs = Array.from(after.segments.values()).sort((a, b) => a.startUs - b.startUs);
    if (segs.length !== bnds.length + 1 || bnds.some((b, i) => b.atUs <= 0 || b.atUs >= dur || (i > 0 && bnds[i - 1]!.atUs === b.atUs))) {
      throw new KernelError("INVALID_PARTITION", "Invalid interior boundary set");
    }
    for (let i = 0, cur = 0; i < segs.length; i++) {
      const end = i < bnds.length ? bnds[i]!.atUs : dur;
      if (segs[i]!.startUs !== cur || segs[i]!.endUs !== end || end <= cur) throw new KernelError("INVALID_PARTITION", `Discontiguous segment ${segs[i]!.id}`);
      cur = end;
    }
  }
  if (context.kind !== "offer") return;
  const { challenges: chs, authorizations: auths } = context;
  for (const b of before.beats.values()) {
    const nb = after.beats.get(b.id);
    if (b.verdict && !(nb?.atUs === b.atUs && nb.verdict?.kind === b.verdict.kind && nb.boundTo?.soundId === b.boundTo?.soundId && nb.boundTo?.anchorAtUs === b.boundTo?.anchorAtUs) && !hasAuth(chs, auths, b.id)) {
      throw new KernelError("PROTECTED_VERIFIED", `Protected verified beat ${b.id}`);
    }
  }
  for (const u of before.unbeats.values()) if (u.verdict && !(after.unbeats.get(u.id)?.atUs === u.atUs && after.unbeats.get(u.id)?.verdict?.kind === u.verdict.kind) && !hasAuth(chs, auths, u.id)) throw new KernelError("PROTECTED_VERIFIED", `Protected verified unbeat ${u.id}`);
  for (const bnd of before.boundaries.values()) if (bnd.verdict && !(after.boundaries.get(bnd.id)?.atUs === bnd.atUs && after.boundaries.get(bnd.id)?.verdict?.kind === bnd.verdict.kind) && !hasAuth(chs, auths, bnd.id)) throw new KernelError("PROTECTED_VERIFIED", `Protected verified boundary ${bnd.id}`);
  for (const s of before.sounds.values()) {
    const ns = after.sounds.get(s.id);
    for (const f of (s.verdicts ? Object.keys(s.verdicts) : []) as SoundFacet[]) {
      const ok = ns?.verdicts?.[f] !== undefined && (f === "anchor" || f === "occurrence" ? ns.startUs === s.startUs && sameAnchors(ns.anchors, s.anchors) : f === "voice" ? ns.voiceGroupId === s.voiceGroupId && ns.classId === s.classId : ns.endUs === s.endUs && ns.endKind === s.endKind);
      if (!ok && !hasAuth(chs, auths, s.id, f)) throw new KernelError("PROTECTED_VERIFIED", `Protected '${f}' facet on sound ${s.id}`);
    }
  }
  for (const seg of before.segments.values()) if (seg.approval && (!after.segments.get(seg.id)?.approval || projectInterval(before, seg.startUs, seg.endUs) !== projectInterval(after, seg.startUs, seg.endUs))) throw new KernelError("PROTECTED_KEEP", `Protected kept segment ${seg.id}`);
  for (const sp of before.spans.values()) if (sp.policy === "keep" && sp.approval && (!after.spans.get(sp.id)?.approval || projectInterval(before, sp.startUs, sp.endUs) !== projectInterval(after, sp.startUs, sp.endUs))) throw new KernelError("PROTECTED_KEEP", `Protected kept span ${sp.id}`);
}
