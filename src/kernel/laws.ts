import {
  type ChallengeAuthorization, type ChallengeKind, type DeltaOp, KernelError, type KernelState,
  type OfferChallenge, type Sound, type SoundFacet, type TransitionOriginContext, type Us,
} from "../types/index.ts";

const DEFAULT_UNBEAT_EXCLUSION_US = 25_000;

export const hasChallengeAuth = (
  chs: readonly OfferChallenge[], auths: readonly ChallengeAuthorization[],
  kind: ChallengeKind, id: string, facet?: SoundFacet,
): boolean =>
  chs.some((c) => c.kind === kind && c.entityId === id && (facet === undefined || c.facet === facet) &&
    auths.some((a) => a.kind === kind && a.entityId === id && (facet === undefined || a.facet === facet)));

export const sameAnchors = (a: Sound["anchors"], b: Sound["anchors"]): boolean =>
  a.length === b.length && a.every((x, i) => x.role === b[i]?.role && x.atUs === b[i]?.atUs);

function projectInterval(s: KernelState, lo: Us, hi: Us): string {
  const bnds = Array.from(s.boundaries.values()).filter((b) => b.atUs >= lo && b.atUs <= hi).map((b) => `${b.id}@${b.atUs}`).sort();
  const segs = Array.from(s.segments.values()).filter((g) => g.startUs < hi && g.endUs > lo)
    .map((g) => `${Math.max(g.startUs, lo)}-${Math.min(g.endUs, hi)}:${g.regime}:${g.kinematics}`).sort();
  const beats = Array.from(s.beats.values()).filter((b) => b.atUs >= lo && b.atUs <= hi)
    .map((b) => `${b.id}@${b.atUs}[${b.boundTo ? `${b.boundTo.soundId}:${b.boundTo.anchorRole}:${b.boundTo.anchorAtUs}` : ""}](${b.flags?.downbeat ?? false},${b.flags?.phraseReset ?? false},${b.flags?.fermata ?? false})`).sort();
  const unbeats = Array.from(s.unbeats.values())
    .filter((u) => { const ex = u.exclusionUs ?? DEFAULT_UNBEAT_EXCLUSION_US; return u.atUs - ex <= hi && u.atUs + ex >= lo; })
    .map((u) => `${u.id}@${u.atUs}:${u.exclusionUs ?? DEFAULT_UNBEAT_EXCLUSION_US}`).sort();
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
  if (before.audioEpoch !== after.audioEpoch || ops?.some((o) => o.kind === "bind_audio" || o.kind === "reset_entities") === true) {
    throw new KernelError("INVALID_OPERATION", "Offers cannot bind audio or reset entities");
  }
  for (const b of after.beats.values()) if ((b.origin === "user" && before.beats.get(b.id)?.origin !== "user") || (b.verdict !== undefined && before.beats.get(b.id)?.verdict === undefined)) throw new KernelError("INVALID_OPERATION", `Offer unauthorized beat ${b.id}`);
  for (const u of after.unbeats.values()) if ((u.origin === "user" && before.unbeats.get(u.id)?.origin !== "user") || (u.verdict !== undefined && before.unbeats.get(u.id)?.verdict === undefined)) throw new KernelError("INVALID_OPERATION", `Offer unauthorized unbeat ${u.id}`);
  for (const bnd of after.boundaries.values()) if ((bnd.origin === "user" && before.boundaries.get(bnd.id)?.origin !== "user") || (bnd.verdict !== undefined && before.boundaries.get(bnd.id)?.verdict === undefined)) throw new KernelError("INVALID_OPERATION", `Offer unauthorized boundary ${bnd.id}`);
  for (const sc of after.soundClasses.values()) if (sc.origin === "user" && before.soundClasses.get(sc.id)?.origin !== "user") throw new KernelError("INVALID_OPERATION", `Offer unauthorized soundClass ${sc.id}`);
  for (const ns of after.sounds.values()) {
    const bs = before.sounds.get(ns.id);
    if (ns.origin === "user" && bs?.origin !== "user") throw new KernelError("INVALID_OPERATION", `Offer unauthorized sound ${ns.id}`);
    for (const f of (ns.verdicts ? Object.keys(ns.verdicts) : []) as SoundFacet[]) if (ns.verdicts?.[f] !== undefined && bs?.verdicts?.[f] === undefined) throw new KernelError("INVALID_OPERATION", `Offer cannot fabricate '${f}' verdict on sound ${ns.id}`);
  }
  for (const seg of after.segments.values()) {
    const bseg = before.segments.get(seg.id);
    if (seg.approval && (!bseg?.approval || seg.approval.id !== bseg.approval.id || seg.approval.txId !== bseg.approval.txId)) throw new KernelError("INVALID_OPERATION", `Offer cannot fabricate approval on segment ${seg.id}`);
  }
  for (const sp of after.spans.values()) {
    const bsp = before.spans.get(sp.id);
    if (sp.approval && (!bsp?.approval || sp.approval.id !== bsp.approval.id || sp.approval.txId !== bsp.approval.txId)) throw new KernelError("INVALID_OPERATION", `Offer cannot fabricate approval on span ${sp.id}`);
  }
  const { challenges: chs, authorizations: auths } = context;
  const authOk = (id: string, afterHasVerdict: boolean, facet?: SoundFacet): boolean =>
    hasChallengeAuth(chs, auths, "confirm_replacement", id, facet) || (!afterHasVerdict && hasChallengeAuth(chs, auths, "clear_verdict", id, facet));
  for (const b of before.beats.values()) {
    const nb = after.beats.get(b.id);
    const same = nb?.atUs === b.atUs && nb.verdict?.kind === b.verdict?.kind && nb.boundTo?.soundId === b.boundTo?.soundId && nb.boundTo?.anchorRole === b.boundTo?.anchorRole && nb.boundTo?.anchorAtUs === b.boundTo?.anchorAtUs && (!b.boundTo || before.sounds.has(b.boundTo.soundId) === after.sounds.has(b.boundTo.soundId));
    if (b.verdict && !same && !authOk(b.id, nb?.verdict !== undefined)) throw new KernelError("PROTECTED_VERIFIED", `Protected verified beat ${b.id}`);
  }
  for (const u of before.unbeats.values()) if (u.verdict && !(after.unbeats.get(u.id)?.atUs === u.atUs && after.unbeats.get(u.id)?.verdict?.kind === u.verdict.kind) && !authOk(u.id, after.unbeats.get(u.id)?.verdict !== undefined)) throw new KernelError("PROTECTED_VERIFIED", `Protected verified unbeat ${u.id}`);
  for (const bnd of before.boundaries.values()) if (bnd.verdict && !(after.boundaries.get(bnd.id)?.atUs === bnd.atUs && after.boundaries.get(bnd.id)?.verdict?.kind === bnd.verdict.kind) && !authOk(bnd.id, after.boundaries.get(bnd.id)?.verdict !== undefined)) throw new KernelError("PROTECTED_VERIFIED", `Protected verified boundary ${bnd.id}`);
  for (const s of before.sounds.values()) {
    const ns = after.sounds.get(s.id);
    for (const f of (s.verdicts ? Object.keys(s.verdicts) : []) as SoundFacet[]) {
      const nv = ns?.verdicts?.[f];
      const ok = ns !== undefined && nv?.kind === s.verdicts![f]!.kind && (f === "anchor" || f === "occurrence" ? ns.startUs === s.startUs && sameAnchors(ns.anchors, s.anchors) : f === "voice" ? ns.voiceGroupId === s.voiceGroupId && ns.classId === s.classId : ns.endUs === s.endUs && ns.endKind === s.endKind);
      if (!ok && !authOk(s.id, nv !== undefined, f)) throw new KernelError("PROTECTED_VERIFIED", `Protected '${f}' facet on sound ${s.id}`);
    }
  }
  for (const seg of before.segments.values()) if (seg.approval && (!after.segments.get(seg.id)?.approval || after.segments.get(seg.id)?.startUs !== seg.startUs || after.segments.get(seg.id)?.endUs !== seg.endUs || projectInterval(before, seg.startUs, seg.endUs) !== projectInterval(after, seg.startUs, seg.endUs))) throw new KernelError("PROTECTED_KEEP", `Protected kept segment ${seg.id}`);
  for (const sp of before.spans.values()) if (sp.policy === "keep" && sp.approval && (after.spans.get(sp.id)?.policy !== "keep" || !after.spans.get(sp.id)?.approval || after.spans.get(sp.id)?.startUs !== sp.startUs || after.spans.get(sp.id)?.endUs !== sp.endUs || projectInterval(before, sp.startUs, sp.endUs) !== projectInterval(after, sp.startUs, sp.endUs))) throw new KernelError("PROTECTED_KEEP", `Protected kept span ${sp.id}`);
}
