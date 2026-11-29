import { computed } from "alien-signals";
import {
  type Beat, type Boundary, type ConstraintIR, type KeptRegion, type KernelState, type RangeUs,
  type Segment, type Sound, type SoundFacet, type SoundId, type Span, type Unbeat, us,
} from "../types/index.ts";
import type { ReactiveKernelStore, TrackedReader } from "./store.ts";

export function isBindingStale(beat: Beat, getSound: (id: SoundId) => Sound | undefined): boolean {
  if (beat.boundTo === undefined) return false;
  const snd = getSound(beat.boundTo.soundId);
  if (snd === undefined) return true;
  const anchorAt = snd.anchors.find((a) => a.role === beat.boundTo?.anchorRole)?.atUs ?? snd.startUs;
  return anchorAt !== beat.boundTo.anchorAtUs || beat.atUs !== anchorAt;
}

export function collectKeptRegions(reader: TrackedReader, state?: KernelState): readonly KeptRegion[] {
  const fullRange: RangeUs = { startUs: us(0), endUs: reader.audio().durationUs };
  const segments = state !== undefined
    ? state.segments.filter((g) => g.approval !== undefined).map((g) => reader.segment(g.id) ?? g)
    : reader.segmentsInRange(fullRange);
  const spans = state !== undefined
    ? Array.from(state.spans.values()).filter((p) => p.policy === "keep" && p.approval !== undefined).map((p) => reader.span(p.id) ?? p)
    : reader.spansInRange(fullRange);
  const out: KeptRegion[] = [];
  for (const seg of segments) {
    if (seg.approval === undefined) continue;
    const range: RangeUs = { startUs: seg.startUs, endUs: seg.endUs };
    out.push({
      sourceKind: "segment",
      sourceId: seg.id,
      range,
      regime: seg.regime,
      kinematics: seg.kinematics,
      beats: reader.beatsInRange(range),
      unbeats: reader.unbeatsInRange(range),
      sounds: reader.soundsInRange(range),
      boundaries: reader.boundariesInRange(range),
    });
  }
  for (const sp of spans) {
    if (sp.policy !== "keep" || sp.approval === undefined) continue;
    const range: RangeUs = { startUs: sp.startUs, endUs: sp.endUs };
    out.push({
      sourceKind: "span",
      sourceId: sp.id,
      range,
      beats: reader.beatsInRange(range),
      unbeats: reader.unbeatsInRange(range),
      sounds: reader.soundsInRange(range),
      boundaries: reader.boundariesInRange(range),
    });
  }
  return out;
}

function appendSegmentationConstraints(ir: ConstraintIR[], segments: readonly Segment[], spans: readonly Span[], boundaries: readonly Boundary[]): void {
  for (const seg of segments) {
    const range = { startUs: seg.startUs, endUs: seg.endUs };
    if (seg.regime === "break") ir.push({ form: "forbid", variable: "pulse_exists", target: "beat", range, sourceId: seg.id });
    else if (seg.regime === "free") ir.push({ form: "observe", variable: "period", value: "free", range, sourceId: seg.id });
    if (seg.approval !== undefined) ir.push({ form: "freeze", range, reason: "segment_keep", sourceId: seg.id });
  }
  for (const sp of spans) {
    const range = { startUs: sp.startUs, endUs: sp.endUs };
    if (sp.policy === "keep" && sp.approval !== undefined) ir.push({ form: "freeze", range, reason: "span_keep", sourceId: sp.id });
    else if (sp.policy === "free") ir.push({ form: "observe", variable: "period", value: "free", range, sourceId: sp.id });
  }
  for (const bnd of boundaries) {
    if (bnd.intent !== undefined) ir.push({ form: bnd.intent, variable: "boundaries", value: bnd.atUs, range: { startUs: bnd.atUs, endUs: bnd.atUs }, sourceId: bnd.id });
  }
}

function appendSoundConstraints(ir: ConstraintIR[], sounds: Iterable<Sound>): void {
  for (const s of sounds) {
    if (s.intents === undefined) continue;
    for (const f of ["occurrence", "anchor", "voice", "span"] as readonly SoundFacet[]) {
      const intent = s.intents[f];
      if (intent === undefined) continue;
      if (f === "occurrence" || f === "anchor") ir.push({ form: intent, variable: "offset", value: s.anchors[0]?.atUs ?? s.startUs, range: { startUs: s.startUs, endUs: s.startUs }, sourceId: s.id });
      else if (f === "span") ir.push({ form: intent, variable: "period", value: s.endUs - s.startUs, range: { startUs: s.startUs, endUs: s.endUs }, sourceId: s.id });
      else ir.push({ form: intent, variable: "level", value: s.voiceGroupId ?? "voice", range: { startUs: s.startUs, endUs: s.endUs }, sourceId: s.id });
    }
  }
}

function appendPulseConstraints(ir: ConstraintIR[], beats: readonly Beat[], unbeats: readonly Unbeat[], getSound: (id: SoundId) => Sound | undefined): void {
  for (const b of beats) {
    if (b.intent === undefined && b.boundTo === undefined) continue;
    const stale = isBindingStale(b, getSound);
    const pt = { startUs: b.atUs, endUs: b.atUs };
    if (b.intent !== undefined) ir.push({ form: b.intent, variable: "offset", value: b.atUs, range: pt, sourceId: b.id, ...(stale ? { staleBinding: true } : {}) });
    if (b.boundTo !== undefined) ir.push({ form: b.intent ?? "observe", variable: "sound_binding", value: `${b.boundTo.soundId}:${b.boundTo.anchorRole}`, range: pt, sourceId: b.id, ...(stale ? { staleBinding: true } : {}) });
  }
  for (const u of unbeats) ir.push({ form: "forbid", variable: "pulse_exists", target: "beat", range: { startUs: u.atUs, endUs: u.atUs }, sourceId: u.id });
}

export function compileConstraintsInRange(reader: TrackedReader, scope: RangeUs): readonly ConstraintIR[] {
  const ir: ConstraintIR[] = [];
  const [segments, spans, boundaries, sounds] = [reader.segmentsInRange(scope), reader.spansInRange(scope), reader.boundariesInRange(scope), reader.soundsInRange(scope)];
  const soundMap = new Map<SoundId, Sound>();
  for (const s of sounds) soundMap.set(s.id, s);
  const [beats, unbeats] = [reader.beatsInRange(scope), reader.unbeatsInRange(scope)];
  appendSegmentationConstraints(ir, segments, spans, boundaries);
  appendSoundConstraints(ir, sounds);
  appendPulseConstraints(ir, beats, unbeats, (id) => soundMap.get(id) ?? reader.sound(id));
  return ir;
}

export function createConstraintsSignal(store: ReactiveKernelStore, onCompute?: () => void): () => readonly ConstraintIR[] {
  const segPart = computed<readonly ConstraintIR[]>(() => {
    const ir: ConstraintIR[] = [];
    appendSegmentationConstraints(
      ir,
      store.segmentsSig(),
      Array.from(store.spansSig().values()).sort((a, b) => a.startUs - b.startUs),
      Array.from(store.boundariesSig().values()).sort((a, b) => a.atUs - b.atUs),
    );
    return ir;
  });
  const soundPart = computed<readonly ConstraintIR[]>(() => {
    const ir: ConstraintIR[] = [];
    appendSoundConstraints(ir, store.soundsSig().values());
    return ir;
  });
  const pulsePart = computed<readonly ConstraintIR[]>(() => {
    const ir: ConstraintIR[] = [];
    const sounds = store.soundsSig();
    appendPulseConstraints(
      ir,
      Array.from(store.beatsSig().values()).sort((a, b) => a.atUs - b.atUs),
      Array.from(store.unbeatsSig().values()).sort((a, b) => a.atUs - b.atUs),
      (id) => sounds.get(id),
    );
    return ir;
  });
  return computed<readonly ConstraintIR[]>(() => {
    onCompute?.();
    return [...segPart(), ...soundPart(), ...pulsePart()];
  });
}
