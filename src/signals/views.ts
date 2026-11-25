import { computed } from "alien-signals";
import {
  type Beat, type ConstraintIR, type GridResidual, type InboxViewData, type Offer,
  type OfferValidationResult, type Segment, type Sound, type TempoPoint, type TroubleSpan,
  US_PER_SEC, us,
} from "../types/index.ts";
import { type ReactiveKernelStore, isOfferStale, isOfferSuppressed } from "./store.ts";

const DEFAULT_UNBEAT_EXCLUSION_US = 25_000;
const DEFAULT_GRID_TOLERANCE_US = 35_000;
const STEADY_PERIOD_TOLERANCE_US = 1_500;

export interface ViewComputeStats {
  segments: number;
  constraints: number;
  gridFit: number;
  tempoMap: number;
  inbox: number;
}

export interface KernelReactiveViews {
  readonly segmentsView: () => readonly Segment[];
  readonly constraintsView: () => readonly ConstraintIR[];
  readonly gridFitView: () => readonly GridResidual[];
  readonly tempoMapView: () => readonly TempoPoint[];
  readonly inboxView: () => InboxViewData;
  readonly computeStats: ViewComputeStats;
}

const primarySoundTimeUs = (s: Sound): number => s.anchors[0]?.atUs ?? s.startUs;

function isBindingStale(beat: Beat, sounds: ReadonlyMap<Sound["id"], Sound>): boolean {
  if (beat.boundTo === undefined) return false;
  const snd = sounds.get(beat.boundTo.soundId);
  if (snd === undefined) return true;
  const anchorAt = snd.anchors.find((a) => a.role === beat.boundTo?.anchorRole)?.atUs ?? snd.startUs;
  return anchorAt !== beat.boundTo.anchorAtUs || beat.atUs !== anchorAt;
}

export function createKernelViews(
  store: ReactiveKernelStore,
  validatePendingOffer: (offer: Offer) => OfferValidationResult,
): KernelReactiveViews {
  const computeStats: ViewComputeStats = { segments: 0, constraints: 0, gridFit: 0, tempoMap: 0, inbox: 0 };

  const segmentsView = computed<readonly Segment[]>(() => {
    computeStats.segments += 1;
    store.boundariesSig();
    return Array.from(store.segmentsSig().values()).sort((a, b) => a.startUs - b.startUs);
  });

  const sortedBeats = computed<readonly Beat[]>(() =>
    Array.from(store.beatsSig().values()).sort((a, b) => a.atUs - b.atUs),
  );

  const constraintsView = computed<readonly ConstraintIR[]>(() => {
    computeStats.constraints += 1;
    const maxUs = store.audioSig()?.durationUs ?? us(Number.MAX_SAFE_INTEGER);
    const beats = sortedBeats();
    const unbeats = store.unbeatsSig();
    const sounds = store.soundsSig();
    const ir: ConstraintIR[] = [];

    for (const seg of segmentsView()) {
      if (seg.regime === "break") {
        ir.push({ form: "forbid", variable: "pulse_exists", target: "beat", range: { startUs: seg.startUs, endUs: seg.endUs }, sourceId: seg.id });
      }
      if (seg.approval !== undefined) {
        ir.push({ form: "freeze", range: { startUs: seg.startUs, endUs: seg.endUs }, reason: "segment_keep", sourceId: seg.id });
      }
    }
    for (const sp of store.spansSig().values()) {
      if (sp.policy === "keep" && sp.approval !== undefined) {
        ir.push({ form: "freeze", range: { startUs: sp.startUs, endUs: sp.endUs }, reason: "span_keep", sourceId: sp.id });
      }
    }
    for (const b of beats) {
      const stale = isBindingStale(b, sounds);
      const pt = { startUs: b.atUs, endUs: b.atUs };
      if (b.verdict !== undefined) {
        ir.push(
          b.verdict.kind === "confirmed"
            ? { form: "clamp", variable: "offset", value: b.atUs, range: pt, sourceId: b.id, ...(stale ? { staleBinding: true } : {}) }
            : { form: "observe", variable: "offset", value: b.atUs, sigmaUs: 2_000, range: pt, sourceId: b.id, ...(stale ? { staleBinding: true } : {}) },
        );
      }
      if (b.boundTo !== undefined) {
        const bindVal = `${b.boundTo.soundId}:${b.boundTo.anchorRole}`;
        ir.push(
          b.verdict?.kind === "confirmed"
            ? { form: "clamp", variable: "sound_binding", value: bindVal, range: pt, sourceId: b.id, ...(stale ? { staleBinding: true } : {}) }
            : { form: "observe", variable: "sound_binding", value: bindVal, sigmaUs: 1_500, range: pt, sourceId: b.id, ...(stale ? { staleBinding: true } : {}) },
        );
      }
    }
    for (const u of Array.from(unbeats.values()).sort((a, b) => a.atUs - b.atUs)) {
      const excl = u.exclusionUs ?? DEFAULT_UNBEAT_EXCLUSION_US;
      ir.push({
        form: "forbid",
        variable: "pulse_exists",
        target: "beat",
        range: { startUs: us(Math.max(0, u.atUs - excl)), endUs: us(Math.min(maxUs, u.atUs + excl)) },
        sourceId: u.id,
      });
    }
    return ir;
  });

  const gridFitView = computed<readonly GridResidual[]>(() => {
    computeStats.gridFit += 1;
    const beats = sortedBeats();
    const sounds = Array.from(store.soundsSig().values()).sort((a, b) => primarySoundTimeUs(a) - primarySoundTimeUs(b));
    const out: GridResidual[] = [];
    let bi = 0;

    for (const snd of sounds) {
      const t = us(primarySoundTimeUs(snd));
      while (bi + 1 < beats.length && beats[bi + 1]!.atUs <= t) bi += 1;
      const left = beats[bi];
      const right = beats[bi + 1];
      const chosen =
        left !== undefined && right !== undefined && Math.abs(t - right.atUs) < Math.abs(t - left.atUs)
          ? right
          : left;
      if (chosen === undefined) {
        out.push({ soundId: snd.id, soundAtUs: t, offGrid: true });
      } else {
        const residualUs = t - chosen.atUs;
        out.push({
          soundId: snd.id,
          soundAtUs: t,
          slotBeatId: chosen.id,
          slotAtUs: chosen.atUs,
          residualUs,
          offGrid: Math.abs(residualUs) > DEFAULT_GRID_TOLERANCE_US,
        });
      }
    }
    return out;
  });

  const tempoMapView = computed<readonly TempoPoint[]>(() => {
    computeStats.tempoMap += 1;
    store.audioSig();
    const beats = sortedBeats();
    const points: TempoPoint[] = [];

    for (const seg of segmentsView()) {
      if (seg.regime === "break") continue;
      const sb = beats.filter((b) => b.atUs >= seg.startUs && b.atUs <= seg.endUs);
      if (sb.length < 2) continue;
      const first = sb[0]!;
      const last = sb[sb.length - 1]!;
      if (last.atUs <= first.atUs) continue;

      if (seg.regime === "free" || seg.kinematics === "rubato") {
        points.push({ kind: "free_pulse", atUs: first.atUs, endUs: last.atUs, intervalCount: sb.length - 1, segmentId: seg.id });
        continue;
      }
      if (seg.kinematics === "ramp") {
        const startPeriodUs = sb[1]!.atUs - first.atUs;
        const endPeriodUs = last.atUs - sb[sb.length - 2]!.atUs;
        points.push({
          kind: "ramp",
          atUs: first.atUs,
          endUs: last.atUs,
          startPeriodUs,
          endPeriodUs,
          bpm: (60 * US_PER_SEC) / startPeriodUs,
          endBpm: (60 * US_PER_SEC) / endPeriodUs,
          intervalCount: sb.length - 1,
          segmentId: seg.id,
        });
        continue;
      }

      let i = 0;
      while (i + 1 < sb.length) {
        const b0 = sb[i]!;
        const b1 = sb[i + 1]!;
        if (b0.flags?.fermata === true) {
          points.push({ kind: "fermata_hold", atUs: b0.atUs, endUs: b1.atUs, startPeriodUs: b1.atUs - b0.atUs, intervalCount: 1, segmentId: seg.id });
          i += 1;
          continue;
        }
        const basePeriod = b1.atUs - b0.atUs;
        let j = i + 1;
        while (j + 1 < sb.length) {
          const cur = sb[j]!;
          const nxt = sb[j + 1]!;
          if (cur.flags?.fermata === true || cur.flags?.phraseReset === true) break;
          if (Math.abs(nxt.atUs - cur.atUs - basePeriod) > STEADY_PERIOD_TOLERANCE_US) break;
          j += 1;
        }
        const endBeat = sb[j]!;
        const count = j - i;
        if (count > 0 && endBeat.atUs > b0.atUs) {
          const avg = (endBeat.atUs - b0.atUs) / count;
          points.push({ kind: "steady", atUs: b0.atUs, endUs: endBeat.atUs, startPeriodUs: avg, endPeriodUs: avg, bpm: (60 * US_PER_SEC) / avg, intervalCount: count, segmentId: seg.id });
        }
        i = j;
      }
    }
    return points;
  });

  const inboxView = computed<InboxViewData>(() => {
    computeStats.inbox += 1;
    store.viewsRevSig();
    store.pulseRevSig();
    store.segmentationRevSig();
    store.soundsRevSig();
    store.rejectionsSig();
    const state = store.state;
    const actionableOffers: Offer[] = [];
    const passiveKeepAdvisories: Offer[] = [];
    const troubleSpans: TroubleSpan[] = [];

    for (const offer of store.offersSig().values()) {
      if (offer.status !== "pending" || isOfferStale(offer, state) || isOfferSuppressed(offer.delta.ops, state)) continue;
      const v = validatePendingOffer(offer);
      if (v.valid) actionableOffers.push(offer);
      else if (v.code === "PROTECTED_KEEP") {
        passiveKeepAdvisories.push(offer);
        troubleSpans.push({ range: { startUs: us(0), endUs: state.audio?.durationUs ?? us(0) }, reason: "passive_keep_advisory", severity: 30, relatedIds: [offer.id] });
      }
    }
    for (const c of constraintsView()) {
      if ((c.form === "clamp" || c.form === "observe") && c.staleBinding === true) {
        troubleSpans.push({ range: c.range, reason: "stale_binding", severity: 90, relatedIds: [c.sourceId] });
      }
    }
    const offGrid = gridFitView().filter((r) => r.offGrid);
    if (offGrid.length > 0) {
      troubleSpans.push({
        range: { startUs: offGrid[0]!.soundAtUs, endUs: offGrid[offGrid.length - 1]!.soundAtUs },
        reason: "unexplained_sounds",
        severity: 70,
        relatedIds: offGrid.map((r) => r.soundId),
      });
    }
    for (const seg of segmentsView()) {
      if (seg.regime === "auto" && seg.kinematics === "unknown" && seg.approval === undefined) {
        troubleSpans.push({ range: { startUs: seg.startUs, endUs: seg.endUs }, reason: "unknown_kinematics", severity: 40, relatedIds: [seg.id] });
      }
    }
    troubleSpans.sort((a, b) => b.severity - a.severity || a.range.startUs - b.range.startUs);
    return { actionableOffers, passiveKeepAdvisories, troubleSpans };
  });

  return { segmentsView, constraintsView, gridFitView, tempoMapView, inboxView, computeStats };
}
