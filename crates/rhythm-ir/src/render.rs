// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

//! Deterministic 3-stage `KeepOverlay` renderer for `rhythm-grammar-ir.v2`.
//!
//! Closes Wave 5 Caveat `R02`:
//! 1. Cross-epoch `leadInQ < 0`, forward anticipation resolution, and `displacedByQ` convert
//!    through shared unfolded `qRef` (`dq_other = dq_self * (scale_other / scale_self)`).
//! 2. Epoch boundary coordinates `(q_active_min, q_active_max)` are derived from `ep.range_us`
//!    (never exterior PCHIP stencil keyframes).
//! 3. Preceding/following continuous epochs resolve at `t_prev = ep_start_us - 1` / `t_next = ep_end_us`
//!    against the winning `beats` owner (`frozen_beats.curves` when inside `Keep(beats)`, else `base_timeline`).

use crate::curve::{
    active_epoch_q_bounds, active_swing, build_swing_index, compute_epoch_segments,
    effective_swing, eval_epoch_segs_us, eval_segment_us, swing_warp_frac,
    time_to_q_bounds_on_segs,
};
use crate::rational::{Frac128, Rational, gcd_u64, us_to_sample};
use crate::types::{
    Articulation, BadgeKind, EpochGauge, EpochSummary, FrozenCurveSegment, InterpMode, Junction,
    KeepLayer, KeepOverlay, L2Badge, MAX_L2_DIVISIONS, MotifDef, MotifInstance, PulseEpoch,
    Realization, RenderedBeat, RenderedGrammarV2, RenderedRhythmEvent, RhythmGrammarV2, Salience,
    SwingPolicy, SwingSpec, TimeWindow, TimelineElement, VoiceLayer,
};
use std::collections::{HashMap, HashSet};

pub fn owner_index(overlays: &[KeepOverlay], layer: KeepLayer, t_us: i64) -> Option<usize> {
    for (idx, ov) in overlays.iter().enumerate().rev() {
        let wins = match layer {
            KeepLayer::Beats => ov.frozen_beats.as_ref().map(|s| &s.windows),
            KeepLayer::Micro => ov.frozen_micro.as_ref().map(|s| &s.windows),
        };
        if let Some(ws) = wins
            && ws.iter().any(|w| w.contains(t_us))
        {
            return Some(idx);
        }
    }
    None
}

pub fn winning_windows(overlays: &[KeepOverlay], idx: usize, layer: KeepLayer) -> Vec<TimeWindow> {
    let slice_wins = match layer {
        KeepLayer::Beats => overlays[idx].frozen_beats.as_ref().map(|s| &s.windows),
        KeepLayer::Micro => overlays[idx].frozen_micro.as_ref().map(|s| &s.windows),
    };
    let Some(raw) = slice_wins else {
        return Vec::new();
    };
    let mut wins: Vec<TimeWindow> = raw.iter().copied().filter(|w| !w.is_empty()).collect();
    for later in &overlays[idx + 1..] {
        let later_wins = match layer {
            KeepLayer::Beats => later.frozen_beats.as_ref().map(|s| &s.windows),
            KeepLayer::Micro => later.frozen_micro.as_ref().map(|s| &s.windows),
        };
        if let Some(lws) = later_wins {
            for &lw in lws {
                wins = wins.into_iter().flat_map(|w| w.subtract(lw)).collect();
            }
        }
    }
    wins
}

pub fn subtract_windows_half_open(ranges: &[(i64, i64)], wins: &[TimeWindow]) -> Vec<(i64, i64)> {
    let mut cur: Vec<(i64, i64)> = ranges.iter().copied().filter(|(a, b)| a < b).collect();
    for &w in wins {
        if w.is_empty() {
            continue;
        }
        let w_lo = w.start_us;
        let w_hi = w.end_us.saturating_add(1);
        let mut nxt = Vec::with_capacity(cur.len());
        for (a, b) in cur {
            if w_hi <= a || w_lo >= b {
                nxt.push((a, b));
            } else {
                if a < w_lo {
                    nxt.push((a, w_lo));
                }
                if w_hi < b {
                    nxt.push((w_hi, b));
                }
            }
        }
        cur = nxt;
    }
    cur
}

pub fn intersect_windows_half_open(ranges: &[(i64, i64)], wins: &[TimeWindow]) -> Vec<(i64, i64)> {
    let mut out = Vec::new();
    for &(a, b) in ranges {
        if a >= b {
            continue;
        }
        for &w in wins {
            if w.is_empty() {
                continue;
            }
            let lo = a.max(w.start_us);
            let hi = b.min(w.end_us.saturating_add(1));
            if lo < hi {
                out.push((lo, hi));
            }
        }
    }
    out
}

pub fn merge_ranges(ranges: &[(i64, i64)]) -> Vec<(i64, i64)> {
    let mut sr: Vec<(i64, i64)> = ranges.iter().copied().filter(|(a, b)| a < b).collect();
    sr.sort_unstable();
    if sr.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(sr.len());
    out.push(sr[0]);
    for &(a, b) in &sr[1..] {
        let last = out.last_mut().expect("non-empty");
        if a <= last.1 {
            last.1 = last.1.max(b);
        } else {
            out.push((a, b));
        }
    }
    out
}

fn merge_badges(badges: Vec<L2Badge>) -> Vec<L2Badge> {
    #[derive(PartialEq, Eq, Hash, Clone)]
    struct BadgeKey {
        source_id: String,
        epoch_id: String,
        kind: BadgeKind,
        tags: Vec<String>,
        divisions: Vec<i64>,
        swing_bits: Option<u64>,
        has_tuplet: bool,
        has_pchip_warp: bool,
        layer: Option<VoiceLayer>,
        sound_id: Option<String>,
    }

    let mut grouped: HashMap<BadgeKey, Vec<(i64, i64)>> = HashMap::new();
    let mut meta_map: HashMap<BadgeKey, Option<f64>> = HashMap::new();
    for b in badges {
        if b.range_us.0 >= b.range_us.1 {
            continue;
        }
        let key = BadgeKey {
            source_id: b.source_id,
            epoch_id: b.epoch_id,
            kind: b.kind,
            tags: b.tags,
            divisions: b.divisions,
            swing_bits: b.swing_ratio.map(f64::to_bits),
            has_tuplet: b.has_tuplet,
            has_pchip_warp: b.has_pchip_warp,
            layer: b.layer,
            sound_id: b.sound_id,
        };
        meta_map.entry(key.clone()).or_insert(b.swing_ratio);
        grouped.entry(key).or_default().push(b.range_us);
    }

    let mut out = Vec::new();
    for (key, rngs) in grouped {
        let swing_ratio = meta_map.get(&key).copied().flatten();
        for (lo, hi) in merge_ranges(&rngs) {
            out.push(L2Badge {
                source_id: key.source_id.clone(),
                epoch_id: key.epoch_id.clone(),
                range_us: (lo, hi),
                kind: key.kind,
                tags: key.tags.clone(),
                divisions: key.divisions.clone(),
                swing_ratio,
                has_tuplet: key.has_tuplet,
                has_pchip_warp: key.has_pchip_warp,
                layer: key.layer,
                sound_id: key.sound_id.clone(),
            });
        }
    }
    out.sort_by(|a, b| {
        a.range_us
            .0
            .cmp(&b.range_us.0)
            .then_with(|| a.range_us.1.cmp(&b.range_us.1))
            .then_with(|| a.source_id.cmp(&b.source_id))
            .then_with(|| a.sound_id.cmp(&b.sound_id))
            .then_with(|| a.kind.cmp(&b.kind))
    });
    out
}

#[allow(clippy::too_many_arguments)]
pub fn eval_q_with_beat_overlays(
    ep_id: &str,
    q: Rational,
    ep: Option<&PulseEpoch>,
    base_segs: &[FrozenCurveSegment],
    overlays: &[KeepOverlay],
    swing: Option<&SwingSpec>,
    dwell: &[(i64, i64)],
    is_int: bool,
) -> Option<i64> {
    let q_f = q.to_frac128();
    let qf_i = q_f.floor_i64();
    let qf = Frac128::from_int(qf_i);
    let qw = if !q.is_integer() && swing.is_some() {
        qf + swing_warp_frac(q_f - qf, swing)
    } else {
        q_f
    };

    for (idx, ov) in overlays.iter().enumerate().rev() {
        let Some(ref fb) = ov.frozen_beats else {
            continue;
        };
        for seg in &fb.curves {
            if seg.epoch_id != ep_id || seg.gauge.scale.num() <= 0 || seg.q_ref1 <= seg.q_ref0 {
                continue;
            }
            let qr = (qw - seg.gauge.phase_offset.to_frac128()) / seg.gauge.scale.to_frac128();
            if seg.q_ref0.to_frac128() <= qr && qr <= seg.q_ref1.to_frac128() {
                let t_fr = eval_segment_us(seg, qr);
                if t_fr < seg.clip_range_us.0
                    || t_fr > seg.clip_range_us.1
                    || (!seg.end_inclusive && t_fr == seg.clip_range_us.1)
                {
                    continue;
                }
                if fb.windows.iter().any(|w| w.contains(t_fr))
                    && owner_index(overlays, KeepLayer::Beats, t_fr) == Some(idx)
                {
                    if !is_int && seg.hold_us0 > 0 {
                        let d_lo = seg.at_us0.floor_half_up();
                        if d_lo <= t_fr && t_fr <= d_lo.saturating_add(seg.hold_us0) {
                            return None;
                        }
                    }
                    return Some(t_fr);
                }
            }
        }
    }

    let ep = ep?;
    if ep.gauge.scale.num() <= 0 {
        return None;
    }
    let qr = (qw - ep.gauge.phase_offset.to_frac128()) / ep.gauge.scale.to_frac128();
    let t_b = eval_epoch_segs_us(base_segs, qr)?;
    if t_b < ep.range_us.0 || t_b > ep.range_us.1 || (!ep.end_inclusive && t_b == ep.range_us.1) {
        return None;
    }
    if owner_index(overlays, KeepLayer::Beats, t_b).is_some() {
        return None;
    }
    if !is_int && dwell.iter().any(|&(d0, d1)| d0 <= t_b && t_b <= d1) {
        return None;
    }
    Some(t_b)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn eval_span_badge_ranges(
    ep_id: &str,
    q_start: Rational,
    q_end: Rational,
    ep: Option<&PulseEpoch>,
    base_segs: &[FrozenCurveSegment],
    overlays: &[KeepOverlay],
    beats_wins_by_ov: &[Vec<TimeWindow>],
    all_beats_wins: &[TimeWindow],
) -> Vec<(i64, i64)> {
    let mut raw = Vec::new();
    let qs_f = q_start.to_frac128();
    let qe_f = q_end.to_frac128();

    if let Some(ep) = ep
        && !base_segs.is_empty()
        && ep.gauge.scale.num() > 0
    {
        let s = ep.gauge.scale.to_frac128();
        let phi = ep.gauge.phase_offset.to_frac128();
        let q0_r = base_segs[0].q_ref0.to_frac128().max((qs_f - phi) / s);
        let q1_r = base_segs[base_segs.len() - 1]
            .q_ref1
            .to_frac128()
            .min((qe_f - phi) / s);
        if q0_r < q1_r
            && let (Some(t0), Some(t1)) = (
                eval_epoch_segs_us(base_segs, q0_r),
                eval_epoch_segs_us(base_segs, q1_r),
            )
        {
            let lo = ep.range_us.0.max(t0);
            let hi = ep.range_us.1.min(t1);
            if lo < hi {
                raw.extend(subtract_windows_half_open(&[(lo, hi)], all_beats_wins));
            }
        }
    }

    for (idx, ov) in overlays.iter().enumerate() {
        let Some(ref fb) = ov.frozen_beats else {
            continue;
        };
        if beats_wins_by_ov[idx].is_empty() {
            continue;
        }
        for s in &fb.curves {
            if s.epoch_id != ep_id || s.gauge.scale.num() <= 0 || s.q_ref1 <= s.q_ref0 {
                continue;
            }
            let sc = s.gauge.scale.to_frac128();
            let phi = s.gauge.phase_offset.to_frac128();
            let q0_r = s.q_ref0.to_frac128().max((qs_f - phi) / sc);
            let q1_r = s.q_ref1.to_frac128().min((qe_f - phi) / sc);
            if q0_r < q1_r {
                let t0 = eval_segment_us(s, q0_r);
                let t1 = eval_segment_us(s, q1_r);
                let lo = s.clip_range_us.0.max(t0);
                let hi_cap = s.clip_range_us.1.saturating_add(i64::from(s.end_inclusive));
                let hi = hi_cap.min(t1);
                if lo < hi {
                    raw.extend(intersect_windows_half_open(
                        &[(lo, hi)],
                        &beats_wins_by_ov[idx],
                    ));
                }
            }
        }
    }
    merge_ranges(&raw)
}

#[derive(Debug, Clone)]
pub(crate) struct EffectiveEpochInfo {
    pub(crate) gauge: EpochGauge,
    pub(crate) segs: Vec<FrozenCurveSegment>,
    pub(crate) range_us: (i64, i64),
    pub(crate) end_inclusive: bool,
    pub(crate) q_min: Rational,
    pub(crate) q_max: Rational,
    pub(crate) l2_q_min: Frac128,
    pub(crate) l2_q_max: Frac128,
    pub(crate) is_continuous_from_prev: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct NeighborEpochRef {
    pub(crate) id: String,
    pub(crate) scale: Rational,
    pub(crate) q_at_junction: Rational,
}

pub(crate) struct EffectiveTimeline<'a> {
    pub(crate) ep_map: HashMap<String, &'a PulseEpoch>,
    pub(crate) segs_map: HashMap<String, Vec<FrozenCurveSegment>>,
    pub(crate) dwell_map: HashMap<String, Vec<(i64, i64)>>,
    pub(crate) pchip_map: HashMap<String, bool>,
    pub(crate) frozen_ep_ids: HashSet<String>,
    pub(crate) eff_map: HashMap<String, EffectiveEpochInfo>,
    pub(crate) beats_wins_by_ov: Vec<Vec<TimeWindow>>,
    pub(crate) micro_wins_by_ov: Vec<Vec<TimeWindow>>,
    pub(crate) all_beats_wins: Vec<TimeWindow>,
    pub(crate) all_micro_wins: Vec<TimeWindow>,
    pub(crate) prev_cont_map: HashMap<String, NeighborEpochRef>,
    pub(crate) next_cont_map: HashMap<String, NeighborEpochRef>,
}

pub(crate) fn convert_cross_scale_delta(
    delta_self: Rational,
    scale_self: Rational,
    scale_other: Rational,
) -> Option<Rational> {
    if scale_self.num() <= 0 || scale_other.num() <= 0 {
        return None;
    }
    let f = delta_self.to_frac128() * (scale_other.to_frac128() / scale_self.to_frac128());
    Rational::from_frac_bounded(f).ok()
}

fn resolve_neighbor_epoch(
    cur_id: &str,
    junc_us: i64,
    probe_us: i64,
    is_prev: bool,
    base_timeline: &[TimelineElement],
    eff_map: &HashMap<String, EffectiveEpochInfo>,
    overlays: &[KeepOverlay],
) -> Option<NeighborEpochRef> {
    if let Some(ov_idx) = owner_index(overlays, KeepLayer::Beats, probe_us) {
        let fb = overlays[ov_idx].frozen_beats.as_ref()?;
        if fb
            .breaks
            .iter()
            .any(|&(a, b)| a <= probe_us && probe_us < b)
        {
            return None;
        }
        let seg = fb.curves.iter().find(|s| {
            s.epoch_id != cur_id
                && s.clip_range_us.0 <= probe_us
                && (probe_us < s.clip_range_us.1
                    || (s.end_inclusive && probe_us == s.clip_range_us.1))
        })?;
        let mut ov_ep_segs: Vec<FrozenCurveSegment> = fb
            .curves
            .iter()
            .filter(|s| s.epoch_id == seg.epoch_id)
            .cloned()
            .collect();
        ov_ep_segs.sort_by_key(|a| a.q_ref0);
        let q_at_junction = time_to_q_bounds_on_segs(&seg.gauge, &ov_ep_segs, junc_us).1;
        return Some(NeighborEpochRef {
            id: seg.epoch_id.clone(),
            scale: seg.gauge.scale,
            q_at_junction,
        });
    }

    for el in base_timeline {
        if let TimelineElement::PulseEpoch(ep) = el
            && ep.id != cur_id
        {
            let matched = if is_prev {
                ep.range_us.1 == junc_us
            } else {
                ep.range_us.0 == junc_us && ep.junction_from_prev == Junction::Continuous
            };
            if matched {
                let info = eff_map.get(&ep.id)?;
                return Some(NeighborEpochRef {
                    id: ep.id.clone(),
                    scale: ep.gauge.scale,
                    q_at_junction: if is_prev { info.q_max } else { info.q_min },
                });
            }
        }
    }
    None
}

fn resolve_anticipation_target(
    eid: &str,
    res_eid: Option<&str>,
    res_q: Option<Rational>,
    eff_map: &HashMap<String, EffectiveEpochInfo>,
    next_cont_map: &HashMap<String, NeighborEpochRef>,
) -> (Option<String>, Option<Rational>) {
    let Some(rq) = res_q else {
        return (None, None);
    };
    if let Some(re) = res_eid {
        let out_e = if re != eid {
            Some(re.to_string())
        } else {
            None
        };
        return (out_e, Some(rq));
    }
    if let Some(cur) = eff_map.get(eid)
        && (rq > cur.q_max || (rq == cur.q_max && !cur.end_inclusive))
        && let Some(nxt) = next_cont_map.get(eid)
    {
        let dq_cur = Rational::from_frac_bounded(rq.to_frac128() - cur.q_max.to_frac128())
            .unwrap_or(Rational::ZERO);
        if let Some(dq_nxt) = convert_cross_scale_delta(dq_cur, cur.gauge.scale, nxt.scale)
            && let Ok(q_nxt) =
                Rational::from_frac_bounded(nxt.q_at_junction.to_frac128() + dq_nxt.to_frac128())
        {
            return (Some(nxt.id.clone()), Some(q_nxt));
        }
    }
    (None, Some(rq))
}

pub(crate) fn build_effective_timeline(doc: &RhythmGrammarV2) -> EffectiveTimeline<'_> {
    let mut ep_map: HashMap<String, &PulseEpoch> = HashMap::new();
    let mut segs_map: HashMap<String, Vec<FrozenCurveSegment>> = HashMap::new();
    let mut dwell_map: HashMap<String, Vec<(i64, i64)>> = HashMap::new();
    let mut pchip_map: HashMap<String, bool> = HashMap::new();
    let mut eff_map: HashMap<String, EffectiveEpochInfo> = HashMap::new();

    for el in &doc.base_timeline {
        if let TimelineElement::PulseEpoch(ep) = el {
            let segs = compute_epoch_segments(ep);
            let (q_min, q_max) = active_epoch_q_bounds(ep, &segs);
            let dwell: Vec<(i64, i64)> = ep
                .keyframes
                .iter()
                .filter(|k| k.hold_us > 0)
                .map(|k| {
                    let t0 = k.at_us.floor_half_up();
                    (t0, t0.saturating_add(k.hold_us))
                })
                .collect();
            let has_pchip = ep
                .keyframes
                .iter()
                .take(ep.keyframes.len().saturating_sub(1))
                .any(|k| k.interp_to_next == InterpMode::Pchip);

            ep_map.insert(ep.id.clone(), ep);
            dwell_map.insert(ep.id.clone(), dwell);
            pchip_map.insert(ep.id.clone(), has_pchip);
            eff_map.insert(
                ep.id.clone(),
                EffectiveEpochInfo {
                    gauge: ep.gauge.clone(),
                    segs: segs.clone(),
                    range_us: ep.range_us,
                    end_inclusive: ep.end_inclusive,
                    q_min,
                    q_max,
                    l2_q_min: q_min.to_frac128(),
                    l2_q_max: q_max.to_frac128(),
                    is_continuous_from_prev: ep.junction_from_prev == Junction::Continuous,
                },
            );
            segs_map.insert(ep.id.clone(), segs);
        }
    }

    let beats_wins_by_ov: Vec<Vec<TimeWindow>> = (0..doc.overlays.len())
        .map(|i| winning_windows(&doc.overlays, i, KeepLayer::Beats))
        .collect();
    let micro_wins_by_ov: Vec<Vec<TimeWindow>> = (0..doc.overlays.len())
        .map(|i| winning_windows(&doc.overlays, i, KeepLayer::Micro))
        .collect();
    let all_beats_wins: Vec<TimeWindow> = beats_wins_by_ov.iter().flatten().copied().collect();
    let all_micro_wins: Vec<TimeWindow> = micro_wins_by_ov.iter().flatten().copied().collect();

    let mut frozen_ep_ids: HashSet<String> = HashSet::new();
    let mut frozen_segs_by_ep: HashMap<String, Vec<FrozenCurveSegment>> = HashMap::new();
    for (idx, ov) in doc.overlays.iter().enumerate() {
        if let Some(ref fb) = ov.frozen_beats
            && !beats_wins_by_ov[idx].is_empty()
        {
            for seg in &fb.curves {
                if seg.gauge.scale.num() <= 0 || seg.q_ref1 <= seg.q_ref0 {
                    continue;
                }
                frozen_ep_ids.insert(seg.epoch_id.clone());
                if seg.interp == InterpMode::Pchip {
                    pchip_map.insert(seg.epoch_id.clone(), true);
                }
                frozen_segs_by_ep
                    .entry(seg.epoch_id.clone())
                    .or_default()
                    .push(seg.clone());
            }
        }
    }

    for (fid, mut fsegs) in frozen_segs_by_ep {
        if !fsegs.is_empty() {
            fsegs.sort_by_key(|a| a.q_ref0);
            let min_lo = fsegs.iter().map(|s| s.clip_range_us.0).min().unwrap_or(0);
            let (max_hi, end_inc) = fsegs
                .iter()
                .max_by_key(|s| (s.clip_range_us.1, s.end_inclusive))
                .map(|s| (s.clip_range_us.1, s.end_inclusive))
                .unwrap_or((0, false));
            let gauge = fsegs[0].gauge.clone();
            let q_min = time_to_q_bounds_on_segs(&gauge, &fsegs, min_lo).1;
            let q_max = time_to_q_bounds_on_segs(&gauge, &fsegs, max_hi).1;
            eff_map
                .entry(fid)
                .and_modify(|info| {
                    info.l2_q_min = info.l2_q_min.min(q_min.to_frac128());
                    info.l2_q_max = info.l2_q_max.max(q_max.to_frac128());
                })
                .or_insert(EffectiveEpochInfo {
                    gauge,
                    segs: fsegs,
                    range_us: (min_lo, max_hi),
                    end_inclusive: end_inc,
                    q_min,
                    q_max,
                    l2_q_min: q_min.to_frac128(),
                    l2_q_max: q_max.to_frac128(),
                    is_continuous_from_prev: min_lo > 0,
                });
        }
    }

    let mut prev_cont_map: HashMap<String, NeighborEpochRef> = HashMap::new();
    let mut next_cont_map: HashMap<String, NeighborEpochRef> = HashMap::new();
    for (eid, info) in &eff_map {
        if info.is_continuous_from_prev
            && info.range_us.0 > 0
            && let Some(prev_ref) = resolve_neighbor_epoch(
                eid,
                info.range_us.0,
                info.range_us.0 - 1,
                true,
                &doc.base_timeline,
                &eff_map,
                &doc.overlays,
            )
        {
            prev_cont_map.insert(eid.clone(), prev_ref);
        }
        if let Some(next_ref) = resolve_neighbor_epoch(
            eid,
            info.range_us.1,
            info.range_us.1,
            false,
            &doc.base_timeline,
            &eff_map,
            &doc.overlays,
        ) {
            next_cont_map.insert(eid.clone(), next_ref);
        }
    }

    EffectiveTimeline {
        ep_map,
        segs_map,
        dwell_map,
        pchip_map,
        frozen_ep_ids,
        eff_map,
        beats_wins_by_ov,
        micro_wins_by_ov,
        all_beats_wins,
        all_micro_wins,
        prev_cont_map,
        next_cont_map,
    }
}

pub(crate) fn clamped_instance_cycle_range(
    inst: &MotifInstance,
    md: &MotifDef,
    cur_info: &EffectiveEpochInfo,
    prev_ref: Option<&NeighborEpochRef>,
    eff_map: &HashMap<String, EffectiveEpochInfo>,
) -> std::ops::RangeInclusive<i64> {
    if md.length_q.num() <= 0 || inst.q_end <= inst.q_start {
        return std::ops::RangeInclusive::new(1, 0);
    }
    let (len_f, qo_f, qs_f, qe_f, lead_f) = (
        md.length_q.to_frac128(),
        inst.q_origin.to_frac128(),
        inst.q_start.to_frac128(),
        inst.q_end.to_frac128(),
        md.lead_in_q.to_frac128(),
    );
    let mut c_lo = ((qs_f - qo_f) / len_f).floor_i64();
    let mut c_hi = ((qe_f - qo_f - lead_f) / len_f).ceil_i64();
    if c_hi.saturating_sub(c_lo) > 256 {
        let min_dq = md
            .events
            .iter()
            .map(|e| e.dq.to_frac128())
            .min()
            .unwrap_or(Frac128::ZERO)
            .min(lead_f);
        let max_dq = md
            .events
            .iter()
            .map(|e| e.dq.to_frac128())
            .max()
            .unwrap_or(Frac128::ZERO);
        let q_lo_eff = if let Some(prev) = prev_ref
            && cur_info.gauge.scale.num() > 0
            && prev.scale.num() > 0
            && let Some(p_info) = eff_map.get(&prev.id)
        {
            let prev_span = (p_info.l2_q_max - p_info.l2_q_min + Frac128::ONE).max(Frac128::ONE);
            let reach = prev_span * cur_info.gauge.scale.to_frac128() / prev.scale.to_frac128();
            cur_info.l2_q_min.min(cur_info.q_min.to_frac128() - reach) - Frac128::ONE
        } else {
            cur_info.l2_q_min.min(cur_info.q_min.to_frac128()) - Frac128::ONE
        };
        let orig_min = (qs_f + lead_f).max(q_lo_eff) - max_dq;
        let orig_max = qe_f.min(cur_info.l2_q_max + Frac128::ONE) - min_dq;
        if orig_min > orig_max {
            return std::ops::RangeInclusive::new(1, 0);
        }
        c_lo = c_lo.max(((orig_min - qo_f) / len_f).floor_i64());
        c_hi = c_hi
            .min(((orig_max - qo_f) / len_f).ceil_i64())
            .min(c_lo.saturating_add(250_000));
    }
    c_lo..=c_hi
}

pub(crate) type ResolvedMotifEv<'a> = (
    usize,
    &'a crate::types::MotifEvent,
    &'a str,
    Rational,
    Option<&'a str>,
    Option<Rational>,
);

pub(crate) fn clamped_motif_cycles<'a>(
    inst: &'a MotifInstance,
    md: &'a MotifDef,
    cur: &EffectiveEpochInfo,
    prev_ref: Option<&'a NeighborEpochRef>,
    eff_map: &HashMap<String, EffectiveEpochInfo>,
    skip_unpaired_rest: bool,
) -> Vec<(Frac128, Vec<ResolvedMotifEv<'a>>)> {
    if skip_unpaired_rest && md.events.is_empty() {
        return Vec::new();
    }
    let has_neg_ant_0 = skip_unpaired_rest
        && md.events.iter().any(|e| {
            e.dq.num() < 0
                && e.articulation == Articulation::Anticipate
                && e.resolves_dq == Some(Rational::ZERO)
        });
    let (len_f, qo_f, qs_f, qe_f, lead_f) = (
        md.length_q.to_frac128(),
        inst.q_origin.to_frac128(),
        inst.q_start.to_frac128(),
        inst.q_end.to_frac128(),
        md.lead_in_q.to_frac128(),
    );
    let mut out = Vec::new();
    for cyc in clamped_instance_cycle_range(inst, md, cur, prev_ref, eff_map) {
        let orig_f = qo_f + len_f * Frac128::from_int(cyc);
        if skip_unpaired_rest && Rational::from_frac_bounded(orig_f).is_err() {
            continue;
        }
        let skip_r0 = has_neg_ant_0 && orig_f == cur.q_min.to_frac128() && prev_ref.is_none();
        let mut buf = Vec::with_capacity(md.events.len());
        for (e_idx, me) in md.events.iter().enumerate() {
            let qp_f = orig_f + me.dq.to_frac128();
            if qp_f < qs_f + lead_f || qp_f >= qe_f {
                continue;
            }
            let Ok(qp) = Rational::from_frac_bounded(qp_f) else {
                continue;
            };
            let res_q = me
                .resolves_dq
                .and_then(|r| Rational::from_frac_bounded(orig_f + r.to_frac128()).ok());
            if qp < cur.q_min {
                let Some(prev) = prev_ref else { continue };
                let Some(q_p) = Rational::from_frac_bounded(qp_f - cur.q_min.to_frac128())
                    .ok()
                    .and_then(|d| convert_cross_scale_delta(d, cur.gauge.scale, prev.scale))
                    .and_then(|dp| {
                        Rational::from_frac_bounded(
                            prev.q_at_junction.to_frac128() + dp.to_frac128(),
                        )
                        .ok()
                    })
                else {
                    continue;
                };
                let res_eid = res_q
                    .filter(|&rq| rq >= cur.q_min)
                    .map(|_| inst.epoch_id.as_str());
                buf.push((e_idx, me, prev.id.as_str(), q_p, res_eid, res_q));
            } else if qp <= cur.q_max
                && (cur.end_inclusive || qp < cur.q_max)
                && !(skip_r0 && me.dq.is_zero() && me.articulation == Articulation::Rest)
            {
                buf.push((e_idx, me, inst.epoch_id.as_str(), qp, None, res_q));
            }
        }
        out.push((orig_f, buf));
    }
    out
}

pub fn render_unchecked(doc: &RhythmGrammarV2) -> RenderedGrammarV2 {
    let sr = doc.sample_rate_hz;
    let obs_map: HashMap<(&str, i64), (&f64, &str)> = doc
        .observation_masks
        .iter()
        .map(|m| {
            (
                (m.epoch_id.as_str(), m.q),
                (&m.p_anchored, m.dominant_channel.as_str()),
            )
        })
        .collect();

    let EffectiveTimeline {
        ep_map,
        segs_map,
        dwell_map,
        pchip_map,
        frozen_ep_ids,
        eff_map,
        beats_wins_by_ov,
        micro_wins_by_ov,
        all_beats_wins,
        all_micro_wins,
        prev_cont_map,
        next_cont_map,
    } = build_effective_timeline(doc);

    let sw_by_ep = build_swing_index(&doc.base_l2.time_fields);

    // Stage 1: Evaluate winning micro events & masked L2 badges
    let mut base_evs: Vec<RenderedRhythmEvent> = Vec::new();
    let mut badges: Vec<L2Badge> = Vec::new();

    // F08 & CNF-1': SparseRhythmEvent shadows MotifInstance per (epochId, soundId, layer, q)
    let mut sparse_override_keys: HashSet<(&str, Option<&str>, VoiceLayer, Rational)> =
        HashSet::new();
    for sev in &doc.base_l2.sparse_events {
        if ep_map.contains_key(&sev.epoch_id) || frozen_ep_ids.contains(&sev.epoch_id) {
            let sw = effective_swing(&sw_by_ep, &sev.epoch_id, sev.q, sev.swing_policy);
            let t_chk = eval_q_with_beat_overlays(
                &sev.epoch_id,
                sev.q,
                ep_map.get(&sev.epoch_id).copied(),
                segs_map.get(&sev.epoch_id).map_or(&[], Vec::as_slice),
                &doc.overlays,
                sw.as_ref(),
                dwell_map.get(&sev.epoch_id).map_or(&[], Vec::as_slice),
                sev.q.is_integer(),
            );
            if let Some(t0) = t_chk
                && owner_index(&doc.overlays, KeepLayer::Micro, t0).is_none()
            {
                let eff_layer = doc
                    .base_l2
                    .resolve_layer(sev.layer, sev.sound_id.as_deref());
                sparse_override_keys.insert((
                    sev.epoch_id.as_str(),
                    sev.sound_id.as_deref(),
                    eff_layer,
                    sev.q,
                ));
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    let emit_ev = |base_evs: &mut Vec<RenderedRhythmEvent>,
                   src: &str,
                   eid: &str,
                   q: Rational,
                   kind: &str,
                   layer: VoiceLayer,
                   sound_id: Option<&str>,
                   sw_pol: SwingPolicy,
                   sal: Salience,
                   art: Articulation,
                   res_eid: Option<&str>,
                   res_q: Option<Rational>,
                   wt: Option<f64>,
                   off: i64,
                   sw: Option<&SwingSpec>,
                   div: Option<i64>,
                   mid: Option<&str>| {
        if art == Articulation::Mute {
            return;
        }
        let ep = ep_map.get(eid).copied();
        if ep.is_none() && !frozen_ep_ids.contains(eid) {
            return;
        }
        let Some(t0) = eval_q_with_beat_overlays(
            eid,
            q,
            ep,
            segs_map.get(eid).map_or(&[], Vec::as_slice),
            &doc.overlays,
            sw,
            dwell_map.get(eid).map_or(&[], Vec::as_slice),
            q.is_integer(),
        ) else {
            return;
        };
        let t_us = t0.saturating_add(off);
        if owner_index(&doc.overlays, KeepLayer::Micro, t0).is_some()
            || owner_index(&doc.overlays, KeepLayer::Micro, t_us).is_some()
        {
            return;
        }
        let (eff_res_eid, eff_res_q) = if art == Articulation::Anticipate {
            resolve_anticipation_target(eid, res_eid, res_q, &eff_map, &next_cont_map)
        } else {
            (None, res_q)
        };
        base_evs.push(RenderedRhythmEvent {
            source_id: src.to_string(),
            epoch_id: eid.to_string(),
            q,
            at_us: t_us,
            sample: us_to_sample(t_us, sr),
            kind: kind.to_string(),
            layer,
            sound_id: sound_id.map(str::to_string),
            swing_policy: sw_pol,
            salience: sal,
            articulation: art,
            resolves_beat_q: eff_res_q,
            weight: wt.unwrap_or_else(|| sal.default_weight()),
            division: div,
            motif_id: mid.map(str::to_string),
            resolves_epoch_id: eff_res_eid,
        });
    };

    let half_q = Rational::new_raw(1, 2).expect("1/2 valid");

    for tf in &doc.base_l2.time_fields {
        let ep = ep_map.get(&tf.epoch_id).copied();
        if ep.is_none() && !frozen_ep_ids.contains(&tf.epoch_id) {
            continue;
        }
        let mut tags: Vec<String> = Vec::new();
        if let Some(ref sw) = tf.swing
            && sw.ratio != half_q
        {
            let pct = (sw.ratio.to_f64() * 100.0).round_ties_even() as i64;
            tags.push(format!("Swing {pct}%"));
        }
        for st in &tf.span_tuplets {
            let sb = st.span_beats;
            if sb.is_integer() {
                tags.push(format!("Tuplet {}:{}", st.count, sb.num()));
            } else {
                tags.push(format!("Tuplet {}:{}/{}", st.count, sb.num(), sb.den()));
            }
            if st.emit_ticks && sb.num() > 0 && (2..=MAX_L2_DIVISIONS).contains(&st.count) {
                let kt = if sb.is_integer() {
                    format!("tuplet_{}_{}", st.count, sb.num())
                } else {
                    format!("tuplet_{}_{}_{}", st.count, sb.num(), sb.den())
                };
                let sb_f = sb.to_frac128();
                let qo_f = tf.q_origin.to_frac128();
                let qs_raw = tf.q_start.to_frac128();
                let qe_raw = tf.q_end.to_frac128();
                let mut kc_lo = ((qs_raw - qo_f) / sb_f).floor_i64();
                let mut kc_hi = ((qe_raw - qo_f) / sb_f).ceil_i64();
                if kc_hi.saturating_sub(kc_lo) > 512 {
                    let (q_b_lo, q_b_hi) = eff_map
                        .get(&tf.epoch_id)
                        .map_or((Frac128::ZERO, Frac128::ZERO), |i| (i.l2_q_min, i.l2_q_max));
                    let eff_qs = qs_raw.max(q_b_lo - Frac128::ONE);
                    let eff_qe = qe_raw.min(q_b_hi + Frac128::ONE);
                    if eff_qs >= eff_qe {
                        continue;
                    }
                    kc_lo = ((eff_qs - qo_f) / sb_f).floor_i64();
                    kc_hi = ((eff_qe - qo_f) / sb_f)
                        .ceil_i64()
                        .min(kc_lo.saturating_add(250_000));
                }
                for kc in kc_lo..=kc_hi {
                    let w0 = qo_f + sb_f * Frac128::from_int(kc);
                    if w0 >= qe_raw {
                        break;
                    }
                    for j in 0..st.count {
                        let qp_f = w0 + sb_f * Frac128::new(i128::from(j), i128::from(st.count));
                        if qs_raw <= qp_f
                            && qp_f < qe_raw
                            && let Ok(qp) = Rational::from_frac_bounded(qp_f)
                            && !qp.is_integer()
                        {
                            emit_ev(
                                &mut base_evs,
                                &tf.id,
                                &tf.epoch_id,
                                qp,
                                &kt,
                                VoiceLayer::Counter,
                                None,
                                SwingPolicy::Inherit,
                                Salience::Normal,
                                Articulation::Hit,
                                None,
                                None,
                                Some(0.72),
                                0,
                                None,
                                Some(st.count),
                                None,
                            );
                        }
                    }
                }
            }
        }

        let mut seen_q: HashSet<Rational> = HashSet::new();
        let mut sorted_divs: Vec<i64> = tf
            .divisions
            .iter()
            .copied()
            .filter(|&d| (2..=MAX_L2_DIVISIONS).contains(&d))
            .collect();
        sorted_divs.sort_unstable();
        for d in sorted_divs {
            tags.push(format!("1/{d}"));
            let mut qi_lo = tf.q_start.floor_i64();
            let mut qi_hi = tf.q_end.ceil_i64();
            if qi_hi.saturating_sub(qi_lo) > 512 {
                let (q_b_lo, q_b_hi) = eff_map
                    .get(&tf.epoch_id)
                    .map_or((Frac128::ZERO, Frac128::ZERO), |i| (i.l2_q_min, i.l2_q_max));
                qi_lo = qi_lo.max(q_b_lo.floor_i64().saturating_sub(1));
                qi_hi = qi_hi
                    .min(q_b_hi.ceil_i64().saturating_add(1))
                    .min(qi_lo.saturating_add(250_000));
            }
            for qi in qi_lo..qi_hi {
                for j in 1..d {
                    let Ok(qp) = Rational::new(qi.saturating_mul(d).saturating_add(j), d) else {
                        continue;
                    };
                    if tf.q_start <= qp && qp < tf.q_end && seen_q.insert(qp) {
                        let ks = if d <= 4 {
                            let g = gcd_u64(j as u64, d as u64) as i64;
                            format!("sub_1_{}", d / g)
                        } else {
                            format!("sub_1_{d}")
                        };
                        let sw = active_swing(&sw_by_ep, &tf.epoch_id, qp);
                        emit_ev(
                            &mut base_evs,
                            &tf.id,
                            &tf.epoch_id,
                            qp,
                            &ks,
                            VoiceLayer::Counter,
                            None,
                            SwingPolicy::Inherit,
                            Salience::Ghost,
                            Articulation::Hit,
                            None,
                            None,
                            Some(0.48),
                            0,
                            sw.as_ref(),
                            Some(d),
                            None,
                        );
                    }
                }
            }
        }
        let has_pchip = pchip_map.get(&tf.epoch_id).copied().unwrap_or(false);
        if has_pchip {
            tags.push("Rubato (PCHIP)".to_string());
        }
        let raw_rngs = eval_span_badge_ranges(
            &tf.epoch_id,
            tf.q_start,
            tf.q_end,
            ep,
            segs_map.get(&tf.epoch_id).map_or(&[], Vec::as_slice),
            &doc.overlays,
            &beats_wins_by_ov,
            &all_beats_wins,
        );
        for (b_lo, b_hi) in subtract_windows_half_open(&raw_rngs, &all_micro_wins) {
            badges.push(L2Badge {
                source_id: tf.id.clone(),
                epoch_id: tf.epoch_id.clone(),
                range_us: (b_lo, b_hi),
                kind: BadgeKind::TimeField,
                tags: tags.clone(),
                divisions: tf.divisions.clone(),
                swing_ratio: tf.swing.map(|s| s.ratio.to_f64()),
                has_tuplet: !tf.span_tuplets.is_empty(),
                has_pchip_warp: has_pchip,
                layer: None,
                sound_id: None,
            });
        }
    }

    for inst in &doc.base_l2.instances {
        let Some(md) = doc.base_l2.motifs.get(&inst.motif_id) else {
            continue;
        };
        let ep = ep_map.get(&inst.epoch_id).copied();
        let Some(cur_info) = eff_map.get(&inst.epoch_id) else {
            continue;
        };
        if md.length_q.num() <= 0 {
            continue;
        }
        let inst_layer = doc
            .base_l2
            .resolve_layer(inst.layer, inst.sound_id.as_deref());
        for (_, evs) in clamped_motif_cycles(
            inst,
            md,
            cur_info,
            prev_cont_map.get(&inst.epoch_id),
            &eff_map,
            true,
        ) {
            for (_, me, emit_eid, emit_q, res_eid, res_q) in evs {
                if !sparse_override_keys.contains(&(
                    emit_eid,
                    inst.sound_id.as_deref(),
                    inst_layer,
                    emit_q,
                )) {
                    let sw = effective_swing(&sw_by_ep, emit_eid, emit_q, inst.swing_policy);
                    emit_ev(
                        &mut base_evs,
                        &inst.id,
                        emit_eid,
                        emit_q,
                        "rhythm",
                        inst_layer,
                        inst.sound_id.as_deref(),
                        inst.swing_policy,
                        me.salience,
                        me.articulation,
                        res_eid,
                        res_q,
                        me.weight,
                        me.offset_us,
                        sw.as_ref(),
                        None,
                        Some(&inst.motif_id),
                    );
                }
            }
        }

        let sw_eff = effective_swing(&sw_by_ep, &inst.epoch_id, inst.q_start, inst.swing_policy);
        let has_pchip = pchip_map.get(&inst.epoch_id).copied().unwrap_or(false);
        let mut tags = vec![
            format!("Motif:{}", inst.motif_id),
            format!("Layer:{}", inst_layer.as_str()),
        ];
        if let Some(ref sw) = sw_eff
            && sw.ratio != half_q
        {
            let pct = (sw.ratio.to_f64() * 100.0).round_ties_even() as i64;
            tags.push(format!("Swing {pct}%"));
        }
        if has_pchip {
            tags.push("Rubato (PCHIP)".to_string());
        }
        let raw_rngs = eval_span_badge_ranges(
            &inst.epoch_id,
            inst.q_start,
            inst.q_end,
            ep,
            segs_map.get(&inst.epoch_id).map_or(&[], Vec::as_slice),
            &doc.overlays,
            &beats_wins_by_ov,
            &all_beats_wins,
        );
        for (b_lo, b_hi) in subtract_windows_half_open(&raw_rngs, &all_micro_wins) {
            badges.push(L2Badge {
                source_id: inst.id.clone(),
                epoch_id: inst.epoch_id.clone(),
                range_us: (b_lo, b_hi),
                kind: BadgeKind::Motif,
                tags: tags.clone(),
                divisions: Vec::new(),
                swing_ratio: sw_eff.map(|s| s.ratio.to_f64()),
                has_tuplet: false,
                has_pchip_warp: has_pchip,
                layer: Some(inst_layer),
                sound_id: inst.sound_id.clone(),
            });
        }
    }

    for sev in &doc.base_l2.sparse_events {
        let sev_layer = doc
            .base_l2
            .resolve_layer(sev.layer, sev.sound_id.as_deref());
        let sw = effective_swing(&sw_by_ep, &sev.epoch_id, sev.q, sev.swing_policy);
        emit_ev(
            &mut base_evs,
            &sev.id,
            &sev.epoch_id,
            sev.q,
            "rhythm",
            sev_layer,
            sev.sound_id.as_deref(),
            sev.swing_policy,
            sev.salience,
            sev.articulation,
            sev.resolves_epoch_id.as_deref(),
            sev.resolves_beat_q,
            sev.weight,
            sev.offset_us,
            sw.as_ref(),
            None,
            None,
        );
    }

    for (idx, ov) in doc.overlays.iter().enumerate() {
        if let Some(ref fm) = ov.frozen_micro
            && !micro_wins_by_ov[idx].is_empty()
        {
            for e in &fm.events {
                if owner_index(&doc.overlays, KeepLayer::Micro, e.at_us) == Some(idx) {
                    base_evs.push(e.clone());
                }
            }
            for b in &fm.badges {
                for (b_lo, b_hi) in
                    intersect_windows_half_open(&[b.range_us], &micro_wins_by_ov[idx])
                {
                    let mut cb = b.clone();
                    cb.range_us = (b_lo, b_hi);
                    badges.push(cb);
                }
            }
        }
    }

    let mut indexed_evs: Vec<(usize, RenderedRhythmEvent)> =
        base_evs.into_iter().enumerate().collect();
    indexed_evs.sort_by(|a, b| {
        a.1.at_us
            .cmp(&b.1.at_us)
            .then_with(|| b.1.layer.priority().cmp(&a.1.layer.priority()))
            .then_with(|| a.1.sound_id.cmp(&b.1.sound_id))
            .then_with(|| a.1.kind.cmp(&b.1.kind))
            .then_with(|| b.1.salience.priority().cmp(&a.1.salience.priority()))
            .then_with(|| b.1.weight.total_cmp(&a.1.weight))
            .then_with(|| a.0.cmp(&b.0))
    });
    let mut winning_evs: Vec<RenderedRhythmEvent> = Vec::with_capacity(indexed_evs.len());
    for (_, ev) in indexed_evs {
        if let Some(prev) = winning_evs.last()
            && prev.at_us == ev.at_us
            && prev.layer == ev.layer
            && prev.sound_id == ev.sound_id
            && prev.kind == ev.kind
        {
            continue;
        }
        winning_evs.push(ev);
    }

    // Stage 2: Derive rested / attacked_p / displaced from winning micro stream
    let mut rested: HashSet<(&str, i64)> = HashSet::new();
    let mut attacked_p: HashSet<(&str, i64)> = HashSet::new();
    let mut displaced: HashMap<(&str, i64), Rational> = HashMap::new();

    for ev in &winning_evs {
        if ev.articulation == Articulation::Anticipate
            && let Some(rbq) = ev.resolves_beat_q
            && rbq.is_integer()
        {
            let tgt_eid = ev.resolves_epoch_id.as_deref().unwrap_or(&ev.epoch_id);
            let tgt_q = rbq.num();
            let disp_q = if tgt_eid == ev.epoch_id {
                ev.q
            } else if let (Some(src_info), Some(tgt_info)) =
                (eff_map.get(&ev.epoch_id), eff_map.get(tgt_eid))
            {
                let junc_us = tgt_info.range_us.0;
                let q_src_end =
                    time_to_q_bounds_on_segs(&src_info.gauge, &src_info.segs, junc_us).1;
                let q_tgt_start = tgt_info.q_min;
                let dq_src =
                    Rational::from_frac_bounded(ev.q.to_frac128() - q_src_end.to_frac128())
                        .unwrap_or(Rational::ZERO);
                convert_cross_scale_delta(dq_src, src_info.gauge.scale, tgt_info.gauge.scale)
                    .and_then(|dq_tgt| {
                        Rational::from_frac_bounded(q_tgt_start.to_frac128() + dq_tgt.to_frac128())
                            .ok()
                    })
                    .unwrap_or(ev.q)
            } else {
                ev.q
            };
            displaced.insert((tgt_eid, tgt_q), disp_q);
        }
        if ev.q.is_integer() && ev.layer == VoiceLayer::Pulse {
            let bk = (ev.epoch_id.as_str(), ev.q.num());
            if ev.articulation == Articulation::Rest {
                rested.insert(bk);
            } else if ev.articulation != Articulation::Mute {
                attacked_p.insert(bk);
            }
        }
    }

    // Stage 3: Emit beats & overlay-masked breakRangesUs preserving pre-L2 (pAnchored, dominantChannel)
    let mut all_beats: Vec<RenderedBeat> = Vec::new();
    let mut raw_breaks: Vec<(i64, i64)> = Vec::new();
    let mut summaries: Vec<EpochSummary> = Vec::new();

    let mut kept_beat_keys: HashSet<(&str, i64)> = HashSet::new();
    for (idx, ov) in doc.overlays.iter().enumerate() {
        if let Some(ref fb) = ov.frozen_beats
            && !beats_wins_by_ov[idx].is_empty()
        {
            for b in &fb.beats {
                if !b.is_standalone
                    && owner_index(&doc.overlays, KeepLayer::Beats, b.at_us) == Some(idx)
                {
                    kept_beat_keys.insert((b.epoch_id.as_str(), b.q));
                }
            }
        }
    }

    let res_real = |eid: &str,
                    q: i64,
                    p0: f64,
                    at_us: i64,
                    frozen_disp: Option<Rational>|
     -> (Realization, Option<Rational>) {
        let bk = (eid, q);
        let is_rested = rested.contains(&bk) && !attacked_p.contains(&bk);
        let real = if is_rested || p0 < 0.5 {
            Realization::Virtual
        } else {
            Realization::Anchored
        };
        let mut disp = displaced.get(&bk).copied();
        if disp.is_none()
            && real == Realization::Virtual
            && frozen_disp.is_some()
            && owner_index(&doc.overlays, KeepLayer::Micro, at_us).is_some()
        {
            disp = frozen_disp;
        }
        (real, disp)
    };

    for el in &doc.base_timeline {
        match el {
            TimelineElement::BreakSpan(brk) => {
                raw_breaks.extend(subtract_windows_half_open(&[brk.range_us], &all_beats_wins));
                summaries.push(EpochSummary::BreakSpan {
                    id: brk.id.clone(),
                    range_us: brk.range_us,
                    beat_count: 0,
                });
            }
            TimelineElement::StandaloneBeat(sb) => {
                if owner_index(&doc.overlays, KeepLayer::Beats, sb.at_us).is_none() {
                    let (pa, ch) = obs_map
                        .get(&(sb.id.as_str(), 0))
                        .map_or((1.0, "transient_sharp"), |(p, c)| (**p, *c));
                    let (real, disp) = res_real(&sb.id, 0, pa, sb.at_us, None);
                    all_beats.push(RenderedBeat {
                        epoch_id: sb.id.clone(),
                        q: 0,
                        at_us: sb.at_us,
                        sample: us_to_sample(sb.at_us, sr),
                        hold_us: sb.hold_us,
                        downbeat: sb.downbeat,
                        realization: real,
                        p_anchored: pa,
                        dominant_channel: ch.to_string(),
                        is_standalone: true,
                        displaced_by_q: disp,
                    });
                }
                summaries.push(EpochSummary::StandaloneBeat {
                    id: sb.id.clone(),
                    at_us: sb.at_us,
                    beat_count: 1,
                });
            }
            TimelineElement::PulseEpoch(ep) => {
                let segs: &[FrozenCurveSegment] = segs_map.get(&ep.id).map_or(&[], Vec::as_slice);
                let mut emitted = 0usize;
                if ep.keyframes.len() >= 2 && ep.gauge.scale.num() > 0 && !segs.is_empty() {
                    let s = ep.gauge.scale.to_frac128();
                    let phi = ep.gauge.phase_offset.to_frac128();
                    let kf_by_q: HashMap<Rational, _> =
                        ep.keyframes.iter().map(|k| (k.q_ref, k)).collect();
                    let mut q_lo = (ep.keyframes[0].q_ref.to_frac128() * s + phi).ceil_i64();
                    let mut q_hi = (ep.keyframes[ep.keyframes.len() - 1].q_ref.to_frac128() * s
                        + phi)
                        .floor_i64();
                    if q_hi.saturating_sub(q_lo) > 10_000
                        && let Some(info) = eff_map.get(&ep.id)
                    {
                        q_lo = q_lo.max(info.q_min.floor_i64().saturating_sub(1));
                        q_hi = q_hi
                            .min(info.q_max.ceil_i64().saturating_add(1))
                            .min(q_lo.saturating_add(250_000));
                    }
                    for q in q_lo..=q_hi {
                        let qr_f = (Frac128::from_int(q) - phi) / s;
                        let Some(at_us) = eval_epoch_segs_us(segs, qr_f) else {
                            continue;
                        };
                        if at_us < ep.range_us.0
                            || (if ep.end_inclusive {
                                at_us > ep.range_us.1
                            } else {
                                at_us >= ep.range_us.1
                            })
                            || owner_index(&doc.overlays, KeepLayer::Beats, at_us).is_some()
                            || (!kept_beat_keys.is_empty()
                                && kept_beat_keys.contains(&(ep.id.as_str(), q)))
                        {
                            continue;
                        }
                        let km = Rational::from_frac_bounded(qr_f)
                            .ok()
                            .filter(|r| r.to_frac128() == qr_f)
                            .and_then(|r| kf_by_q.get(&r).copied());
                        let db = match km.and_then(|k| k.downbeat) {
                            Some(d) => Some(d),
                            None => match (&ep.gauge.meter, ep.gauge.downbeat_mod_q) {
                                (Some(m), Some(mod_q)) if m.numerator > 0 => {
                                    Some((q - mod_q).rem_euclid(m.numerator) == 0)
                                }
                                _ => None,
                            },
                        };
                        let (pa, ch) = obs_map
                            .get(&(ep.id.as_str(), q))
                            .map_or((1.0, "transient_sharp"), |(p, c)| (**p, *c));
                        let (real, disp) = res_real(&ep.id, q, pa, at_us, None);
                        all_beats.push(RenderedBeat {
                            epoch_id: ep.id.clone(),
                            q,
                            at_us,
                            sample: us_to_sample(at_us, sr),
                            hold_us: km.map_or(0, |k| k.hold_us),
                            downbeat: db,
                            realization: real,
                            p_anchored: pa,
                            dominant_channel: ch.to_string(),
                            is_standalone: false,
                            displaced_by_q: disp,
                        });
                        emitted += 1;
                    }
                }
                summaries.push(EpochSummary::PulseEpoch {
                    id: ep.id.clone(),
                    range_us: ep.range_us,
                    beat_count: emitted,
                    keyframe_count: ep.keyframes.len(),
                });
            }
        }
    }

    for (idx, ov) in doc.overlays.iter().enumerate() {
        if let Some(ref fb) = ov.frozen_beats
            && !beats_wins_by_ov[idx].is_empty()
        {
            for b in &fb.beats {
                if owner_index(&doc.overlays, KeepLayer::Beats, b.at_us) != Some(idx) {
                    continue;
                }
                let (real, disp) =
                    res_real(&b.epoch_id, b.q, b.p_anchored, b.at_us, b.displaced_by_q);
                all_beats.push(RenderedBeat {
                    epoch_id: b.epoch_id.clone(),
                    q: b.q,
                    at_us: b.at_us,
                    sample: b.sample,
                    hold_us: b.hold_us,
                    downbeat: b.downbeat,
                    realization: real,
                    p_anchored: b.p_anchored,
                    dominant_channel: b.dominant_channel.clone(),
                    is_standalone: b.is_standalone,
                    displaced_by_q: disp,
                });
            }
            raw_breaks.extend(intersect_windows_half_open(
                &fb.breaks,
                &beats_wins_by_ov[idx],
            ));
        }
    }

    all_beats.sort_by(|a, b| {
        a.at_us
            .cmp(&b.at_us)
            .then_with(|| a.epoch_id.cmp(&b.epoch_id))
            .then_with(|| a.q.cmp(&b.q))
    });

    RenderedGrammarV2 {
        version: doc.version.clone(),
        duration_us: doc.duration_us,
        sample_rate_hz: sr,
        beats: all_beats,
        rhythm_events: winning_evs,
        break_ranges_us: merge_ranges(&raw_breaks),
        l2_badges: merge_badges(badges),
        epoch_summaries: summaries,
    }
}
