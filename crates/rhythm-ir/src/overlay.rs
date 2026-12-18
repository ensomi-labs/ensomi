// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

//! Non-destructive `KeepOverlay` operations (`apply_keep`, `reopen_keep`, `seed_base_from_keep`),
//! `C5` bounded-scope splice (`splice_c5_patch`), and `P8` global shift (`shift_ir`).
//!
//! Closes Wave 5 Caveats:
//! - `R01`: `splice_c5_patch` partitions & remaps `ov.frozen_beats.{curves, beats}` and
//!   `ov.frozen_micro.{events, badges}` falling on out-of-scope flanks (`< s_lo` / `>= s_hi`)
//!   onto `left_id` / `right_id`.
//! - `R02(b)`: `splice_c5_patch` sets split `right_id.junction_from_prev` from the immediately
//!   preceding element in sorted `base_timeline` (`Continuous` iff adjacent `PulseEpoch`, else `PostBreak`).
//! - `R04`: `reopen_keep` remains purely non-destructive (matching `spec/kernel.qnt:applyReopenKeepStrip`),
//!   with composable `seed_base_from_keep` for HITL callers that want to materialize frozen state first.

use crate::curve::{
    build_swing_index, compute_epoch_segments, effective_swing, eval_epoch_segs_us, is_pow2,
    swing_warp_frac, time_to_q_bounds_on_segs,
};
use crate::rational::{Frac128, Rational, rat_rem_euclid};
use crate::render::{
    intersect_windows_half_open, merge_ranges, owner_index, render_unchecked,
    subtract_windows_half_open, winning_windows,
};
use crate::types::{
    AltReadingSummary, BadgeKind, BeatKeyframe, BeatObservationMask, BreakSpan, C5Patch,
    CueSnapLock, FreePinLock, FrozenBeatsSlice, FrozenCurveSegment, FrozenMicroSlice, InterpMode,
    Junction, KeepLayer, KeepOverlay, KeepStage, MAX_EVENT_OFFSET_US, MAX_L2_DIVISIONS,
    MotifInstance, PointLocks, PulseEpoch, Realization, Regime, RenderedBeat, RhythmGrammarV2,
    SparseRhythmEvent, StandaloneBeat, SwingPolicy, SwingSpec, TimeFieldSpan, TimeWindow,
    TimelineElement, UnbeatLock, VoiceLayer,
};
use std::collections::{HashMap, HashSet};

fn clip_curve_range(
    rng: (i64, i64),
    end_inc: bool,
    lo: i64,
    hi: i64,
) -> Option<((i64, i64), bool)> {
    let c_lo = rng.0.max(lo);
    if end_inc {
        let c_hi = rng.1.min(hi);
        if c_lo <= c_hi {
            Some(((c_lo, c_hi), true))
        } else {
            None
        }
    } else if hi < rng.1 {
        if c_lo <= hi {
            Some(((c_lo, hi), true))
        } else {
            None
        }
    } else if c_lo < rng.1 {
        Some(((c_lo, rng.1), false))
    } else {
        None
    }
}

fn clip_curve_half_open_slice(
    rng: (i64, i64),
    end_inc: bool,
    lo_opt: Option<i64>,
    hi_excl_opt: Option<i64>,
) -> Option<((i64, i64), bool)> {
    let mut a = rng.0;
    let mut b = rng.1;
    let mut inc = end_inc;
    if let Some(lo) = lo_opt {
        a = a.max(lo);
    }
    if let Some(hi_excl) = hi_excl_opt
        && b >= hi_excl
    {
        b = hi_excl;
        inc = false;
    }
    if (inc && a <= b) || (!inc && a < b) {
        Some(((a, b), inc))
    } else {
        None
    }
}

pub fn apply_keep_unchecked(
    doc: &RhythmGrammarV2,
    keep_id: &str,
    range_us: (i64, i64),
    layers: &[KeepLayer],
    stage: KeepStage,
) -> RhythmGrammarV2 {
    let mut out = doc.clone();
    let (lo, hi) = range_us;
    let win = TimeWindow::new(lo, hi);
    let cur = render_unchecked(&out);
    let has_beats = layers.contains(&KeepLayer::Beats);
    let has_micro = layers.contains(&KeepLayer::Micro);

    let fb = if has_beats {
        let mut curves: Vec<FrozenCurveSegment> = Vec::new();
        let mut seen: HashSet<(String, Rational, Rational)> = HashSet::new();

        for ov in out.overlays.iter().rev() {
            if let Some(ref ov_fb) = ov.frozen_beats {
                for s in &ov_fb.curves {
                    let Some(((c_lo, c_hi), c_inc)) =
                        clip_curve_range(s.clip_range_us, s.end_inclusive, lo, hi)
                    else {
                        continue;
                    };
                    let s_t0 = s.at_us0.floor_half_up();
                    let s_t1 = s.at_us1.floor_half_up();
                    let in_span = s_t1 >= c_lo && if c_inc { s_t0 <= c_hi } else { s_t0 < c_hi };
                    if in_span && seen.insert((s.epoch_id.clone(), s.q_ref0, s.q_ref1)) {
                        let mut cs = s.clone();
                        cs.clip_range_us = (c_lo, c_hi);
                        cs.end_inclusive = c_inc;
                        curves.push(cs);
                    }
                }
            }
        }

        for el in &out.base_timeline {
            if let TimelineElement::PulseEpoch(ep) = el {
                let Some(((c_lo, c_hi), c_inc)) =
                    clip_curve_range(ep.range_us, ep.end_inclusive, lo, hi)
                else {
                    continue;
                };
                for s in compute_epoch_segments(ep) {
                    let s_t0 = s.at_us0.floor_half_up();
                    let s_t1 = s.at_us1.floor_half_up();
                    let in_span = s_t1 >= c_lo && if c_inc { s_t0 <= c_hi } else { s_t0 < c_hi };
                    if in_span && seen.insert((s.epoch_id.clone(), s.q_ref0, s.q_ref1)) {
                        let mut cs = s;
                        cs.clip_range_us = (c_lo, c_hi);
                        cs.end_inclusive = c_inc;
                        curves.push(cs);
                    }
                }
            }
        }

        let pre_beats: Vec<RenderedBeat> = cur
            .beats
            .iter()
            .filter(|b| win.contains(b.at_us))
            .map(|b| RenderedBeat {
                epoch_id: b.epoch_id.clone(),
                q: b.q,
                at_us: b.at_us,
                sample: b.sample,
                hold_us: b.hold_us,
                downbeat: b.downbeat,
                realization: if b.p_anchored >= 0.5 {
                    Realization::Anchored
                } else {
                    Realization::Virtual
                },
                p_anchored: b.p_anchored,
                dominant_channel: b.dominant_channel.clone(),
                is_standalone: b.is_standalone,
                displaced_by_q: if has_micro { b.displaced_by_q } else { None },
            })
            .collect();

        let breaks = merge_ranges(&intersect_windows_half_open(&cur.break_ranges_us, &[win]));
        Some(FrozenBeatsSlice {
            windows: vec![win],
            beats: pre_beats,
            breaks,
            curves,
        })
    } else {
        None
    };

    let fm = if has_micro {
        let mut clipped_badges = Vec::new();
        for b in &cur.l2_badges {
            for (b_lo, b_hi) in intersect_windows_half_open(&[b.range_us], &[win]) {
                let mut cb = b.clone();
                cb.range_us = (b_lo, b_hi);
                clipped_badges.push(cb);
            }
        }
        let events = cur
            .rhythm_events
            .into_iter()
            .filter(|e| win.contains(e.at_us))
            .collect();
        Some(FrozenMicroSlice {
            windows: vec![win],
            events,
            badges: clipped_badges,
        })
    } else {
        None
    };

    out.overlays.push(KeepOverlay {
        id: keep_id.to_string(),
        range_us: (lo, hi),
        stage,
        frozen_beats: fb,
        frozen_micro: fm,
    });
    out
}

/// Pure non-destructive closed-interval subtraction on Z (`F04`, `R04`, matches `spec/kernel.qnt:applyReopenKeepStrip`).
pub fn reopen_keep(
    doc: &RhythmGrammarV2,
    sub_range_us: (i64, i64),
    layers: &[KeepLayer],
) -> RhythmGrammarV2 {
    let mut out = doc.clone();
    let sub = TimeWindow::new(sub_range_us.0, sub_range_us.1);
    if sub.is_empty() {
        return out;
    }
    let has_beats = layers.contains(&KeepLayer::Beats);
    let has_micro = layers.contains(&KeepLayer::Micro);
    let mut nxt = Vec::with_capacity(out.overlays.len());

    for mut ov in out.overlays {
        if has_beats && let Some(mut fb) = ov.frozen_beats.take() {
            let nw: Vec<TimeWindow> = fb
                .windows
                .into_iter()
                .flat_map(|w| w.subtract(sub))
                .collect();
            if !nw.is_empty() {
                fb.windows = nw;
                ov.frozen_beats = Some(fb);
            }
        }
        if has_micro && let Some(mut fm) = ov.frozen_micro.take() {
            let nw: Vec<TimeWindow> = fm
                .windows
                .into_iter()
                .flat_map(|w| w.subtract(sub))
                .collect();
            if !nw.is_empty() {
                fm.windows = nw;
                ov.frozen_micro = Some(fm);
            }
        }
        if ov.frozen_beats.is_some() || ov.frozen_micro.is_some() {
            nxt.push(ov);
        }
    }
    out.overlays = nxt;

    if has_beats {
        let mut live_ep_ids: HashSet<String> = out
            .base_timeline
            .iter()
            .filter_map(|el| match el {
                TimelineElement::PulseEpoch(ep) => Some(ep.id.clone()),
                _ => None,
            })
            .collect();
        for ov in &out.overlays {
            if let Some(ref fb) = ov.frozen_beats {
                live_ep_ids.extend(fb.curves.iter().map(|s| s.epoch_id.clone()));
            }
        }
        out.base_l2
            .time_fields
            .retain(|tf| live_ep_ids.contains(&tf.epoch_id));
        out.base_l2
            .instances
            .retain(|i| live_ep_ids.contains(&i.epoch_id));
        out.base_l2
            .sparse_events
            .retain(|s| live_ep_ids.contains(&s.epoch_id));
        for s in &mut out.base_l2.sparse_events {
            if s.resolves_epoch_id
                .as_ref()
                .is_some_and(|re| !live_ep_ids.contains(re))
            {
                s.resolves_epoch_id = None;
            }
        }
    }
    out
}

fn prune_pchip_stencil(kfs: &[BeatKeyframe], lo: i64, hi: i64) -> Vec<BeatKeyframe> {
    let n = kfs.len();
    let ov: Vec<usize> = (0..n.saturating_sub(1))
        .filter(|&i| kfs[i + 1].at_us.floor_half_up() >= lo && kfs[i].at_us.floor_half_up() <= hi)
        .collect();
    if n <= 3 || ov.is_empty() {
        return kfs.to_vec();
    }
    let s = ov[0].saturating_sub(1);
    let e = (ov[ov.len() - 1] + 2).min(n - 1);
    let start_idx = if ov[ov.len() - 1] + 1 == n - 1 {
        s.min(n.saturating_sub(3))
    } else {
        s
    };
    let end_idx = if ov[0] == 0 { e.max((n - 1).min(2)) } else { e };
    kfs[start_idx..=end_idx].to_vec()
}

fn alloc_id(base: &str, suffix: &str, used: &mut HashSet<String>) -> String {
    let cand = format!("{base}_{suffix}");
    if used.insert(cand.clone()) {
        return cand;
    }
    let mut k = 2usize;
    loop {
        let next = format!("{base}_{suffix}{k}");
        if used.insert(next.clone()) {
            return next;
        }
        k += 1;
    }
}

pub fn splice_c5_patch_unchecked(
    doc: &RhythmGrammarV2,
    scope_us: (i64, i64),
    patch: C5Patch,
) -> RhythmGrammarV2 {
    let mut out = doc.clone();
    let (s_lo, s_hi) = scope_us;

    let mut used_tl_ids: HashSet<String> = out
        .base_timeline
        .iter()
        .map(|el| el.id().to_string())
        .chain(patch.timeline.iter().map(|el| el.id().to_string()))
        .collect();
    let mut overlay_ep_ids: HashSet<String> = HashSet::new();
    for ov in &out.overlays {
        used_tl_ids.insert(ov.id.clone());
        if let Some(ref fb) = ov.frozen_beats {
            for s in &fb.curves {
                used_tl_ids.insert(s.epoch_id.clone());
                overlay_ep_ids.insert(s.epoch_id.clone());
            }
            for b in &fb.beats {
                used_tl_ids.insert(b.epoch_id.clone());
                overlay_ep_ids.insert(b.epoch_id.clone());
            }
        }
        if let Some(ref fm) = ov.frozen_micro {
            for e in &fm.events {
                used_tl_ids.insert(e.epoch_id.clone());
                overlay_ep_ids.insert(e.epoch_id.clone());
            }
            for b in &fm.badges {
                used_tl_ids.insert(b.epoch_id.clone());
                overlay_ep_ids.insert(b.epoch_id.clone());
            }
        }
    }

    let mut used_l2_ids: HashSet<String> = out
        .base_l2
        .time_fields
        .iter()
        .map(|tf| tf.id.clone())
        .chain(out.base_l2.instances.iter().map(|i| i.id.clone()))
        .chain(out.base_l2.sparse_events.iter().map(|s| s.id.clone()))
        .collect();
    if let Some(ref pl2) = patch.l2 {
        used_l2_ids.extend(pl2.time_fields.iter().map(|tf| tf.id.clone()));
        used_l2_ids.extend(pl2.instances.iter().map(|i| i.id.clone()));
        used_l2_ids.extend(pl2.sparse_events.iter().map(|s| s.id.clone()));
    }

    let orig_sw_by_ep = build_swing_index(&out.base_l2.time_fields);
    let patch_ids: HashSet<String> = patch
        .timeline
        .iter()
        .map(|el| el.id().to_string())
        .collect();

    type EpochSplitEntry = (
        PulseEpoch,
        Vec<FrozenCurveSegment>,
        Option<String>,
        Option<String>,
    );
    type SplitQEntry = (Rational, Rational, Vec<(Rational, Rational)>);
    type SpanPiece = (Rational, Rational, Option<&'static str>);

    let mut new_tl: Vec<TimelineElement> = Vec::new();
    let mut epoch_splits: HashMap<String, EpochSplitEntry> = HashMap::new();
    let mut right_flank_ids: HashSet<String> = HashSet::new();

    for el in out.base_timeline.drain(..) {
        match el {
            TimelineElement::StandaloneBeat(sb) => {
                if !(s_lo <= sb.at_us && sb.at_us < s_hi) {
                    new_tl.push(TimelineElement::StandaloneBeat(sb));
                }
            }
            TimelineElement::BreakSpan(brk) => {
                if brk.range_us.1 <= s_lo || brk.range_us.0 >= s_hi {
                    new_tl.push(TimelineElement::BreakSpan(brk));
                } else {
                    if brk.range_us.0 < s_lo {
                        new_tl.push(TimelineElement::BreakSpan(BreakSpan {
                            id: alloc_id(&brk.id, "L", &mut used_tl_ids),
                            range_us: (brk.range_us.0, s_lo),
                        }));
                    }
                    if brk.range_us.1 > s_hi {
                        new_tl.push(TimelineElement::BreakSpan(BreakSpan {
                            id: alloc_id(&brk.id, "R", &mut used_tl_ids),
                            range_us: (s_hi, brk.range_us.1),
                        }));
                    }
                }
            }
            TimelineElement::PulseEpoch(ep) => {
                if ep.range_us.1 <= s_lo || ep.range_us.0 >= s_hi {
                    new_tl.push(TimelineElement::PulseEpoch(ep));
                } else {
                    let segs = compute_epoch_segments(&ep);
                    let has_left = ep.range_us.0 < s_lo;
                    let has_right = ep.range_us.1 > s_hi;
                    let mut left_id = None;
                    let mut right_id = None;

                    let ov_refs_ep = overlay_ep_ids.contains(&ep.id);
                    if has_left {
                        let lid = if !patch_ids.contains(&ep.id) && !ov_refs_ep {
                            ep.id.clone()
                        } else {
                            alloc_id(&ep.id, "L", &mut used_tl_ids)
                        };
                        new_tl.push(TimelineElement::PulseEpoch(PulseEpoch {
                            id: lid.clone(),
                            range_us: (ep.range_us.0, s_lo),
                            keyframes: prune_pchip_stencil(&ep.keyframes, ep.range_us.0, s_lo),
                            gauge: ep.gauge.clone(),
                            end_inclusive: false,
                            regime: ep.regime,
                            junction_from_prev: ep.junction_from_prev,
                        }));
                        left_id = Some(lid);
                    }
                    if has_right {
                        let rid = if has_left || patch_ids.contains(&ep.id) || ov_refs_ep {
                            alloc_id(&ep.id, "R", &mut used_tl_ids)
                        } else {
                            ep.id.clone()
                        };
                        right_flank_ids.insert(rid.clone());
                        new_tl.push(TimelineElement::PulseEpoch(PulseEpoch {
                            id: rid.clone(),
                            range_us: (s_hi, ep.range_us.1),
                            keyframes: prune_pchip_stencil(&ep.keyframes, s_hi, ep.range_us.1),
                            gauge: ep.gauge.clone(),
                            end_inclusive: ep.end_inclusive,
                            regime: ep.regime,
                            junction_from_prev: Junction::Continuous,
                        }));
                        right_id = Some(rid);
                    }
                    epoch_splits.insert(ep.id.clone(), (ep, segs, left_id, right_id));
                }
            }
        }
    }

    new_tl.extend(patch.timeline);
    new_tl.sort_by_key(TimelineElement::sort_start_us);

    // R02(b) & W7-F05: Set split right_id.junction_from_prev against winning beats owner at start_us - 1
    // (falling back to immediately preceding sorted base_timeline element when unkept).
    for idx in 0..new_tl.len() {
        let is_right_flank = matches!(
            &new_tl[idx],
            TimelineElement::PulseEpoch(ep) if right_flank_ids.contains(&ep.id)
        );
        if is_right_flank {
            let start_us = new_tl[idx].sort_start_us();
            let junc = if start_us <= 0 {
                Junction::SongStart
            } else if let Some(ov_idx) = owner_index(&out.overlays, KeepLayer::Beats, start_us - 1)
            {
                let probe_us = start_us - 1;
                if let Some(ref fb) = out.overlays[ov_idx].frozen_beats {
                    let in_break = fb
                        .breaks
                        .iter()
                        .any(|&(a, b)| a <= probe_us && probe_us < b);
                    let in_curve = !in_break
                        && fb.curves.iter().any(|s| {
                            s.clip_range_us.0 <= probe_us
                                && (probe_us < s.clip_range_us.1
                                    || (s.end_inclusive && probe_us == s.clip_range_us.1))
                        });
                    if in_curve {
                        Junction::Continuous
                    } else {
                        Junction::PostBreak
                    }
                } else {
                    Junction::PostBreak
                }
            } else if idx > 0
                && let TimelineElement::PulseEpoch(prev_ep) = &new_tl[idx - 1]
                && prev_ep.range_us.1 == start_us
            {
                Junction::Continuous
            } else {
                Junction::PostBreak
            };
            if let TimelineElement::PulseEpoch(ep) = &mut new_tl[idx] {
                ep.junction_from_prev = junc;
            }
        }
    }
    out.base_timeline = new_tl;

    let remap_target_epoch = |splits: &HashMap<String, EpochSplitEntry>,
                              res_eid: Option<&str>,
                              res_q: Option<Rational>|
     -> Option<String> {
        let re = res_eid?;
        let Some((el_t, segs_t, lid_t, rid_t)) = splits.get(re) else {
            return Some(re.to_string());
        };
        let Some(rq) = res_q else {
            return Some(re.to_string());
        };
        if el_t.gauge.scale.num() <= 0 {
            return Some(re.to_string());
        }
        let qr = (rq.to_frac128() - el_t.gauge.phase_offset.to_frac128())
            / el_t.gauge.scale.to_frac128();
        if let Some(t_r) = eval_epoch_segs_us(segs_t, qr) {
            if t_r < s_lo
                && let Some(lid) = lid_t
            {
                return Some(lid.clone());
            }
            if t_r >= s_hi
                && let Some(rid) = rid_t
            {
                return Some(rid.clone());
            }
        }
        Some(re.to_string())
    };

    // R01: Partition & remap out-of-scope overlay frozen_beats.{curves, beats} & frozen_micro.{events, badges}
    // onto left_id (< s_lo) and right_id (>= s_hi), while keeping [s_lo, s_hi) on eid.
    if !epoch_splits.is_empty() {
        for ov in &mut out.overlays {
            if let Some(ref mut fb) = ov.frozen_beats {
                for b in &mut fb.beats {
                    if !b.is_standalone
                        && let Some((_, _, lid, rid)) = epoch_splits.get(&b.epoch_id)
                    {
                        if b.at_us < s_lo {
                            if let Some(l) = lid {
                                b.epoch_id = l.clone();
                            }
                        } else if b.at_us >= s_hi
                            && let Some(r) = rid
                        {
                            b.epoch_id = r.clone();
                        }
                    }
                }
                let old_curves = std::mem::take(&mut fb.curves);
                for seg in old_curves {
                    let Some((_, _, lid, rid)) = epoch_splits.get(&seg.epoch_id) else {
                        fb.curves.push(seg);
                        continue;
                    };
                    let slices: [(Option<i64>, Option<i64>, &str); 3] = [
                        (
                            None,
                            Some(s_lo),
                            lid.as_deref().unwrap_or(seg.epoch_id.as_str()),
                        ),
                        (Some(s_lo), Some(s_hi), seg.epoch_id.as_str()),
                        (
                            Some(s_hi),
                            None,
                            rid.as_deref().unwrap_or(seg.epoch_id.as_str()),
                        ),
                    ];
                    let s_t0 = seg.at_us0.floor_half_up();
                    let s_t1 = seg.at_us1.floor_half_up();
                    for (lo_opt, hi_opt, target_eid) in slices {
                        if let Some(((c_lo, c_hi), c_inc)) = clip_curve_half_open_slice(
                            seg.clip_range_us,
                            seg.end_inclusive,
                            lo_opt,
                            hi_opt,
                        ) {
                            let in_span =
                                s_t1 >= c_lo && if c_inc { s_t0 <= c_hi } else { s_t0 < c_hi };
                            if in_span {
                                let mut ns = seg.clone();
                                ns.epoch_id = target_eid.to_string();
                                ns.clip_range_us = (c_lo, c_hi);
                                ns.end_inclusive = c_inc;
                                fb.curves.push(ns);
                            }
                        }
                    }
                }
            }
            if let Some(ref mut fm) = ov.frozen_micro {
                for e in &mut fm.events {
                    if let Some((_, _, lid, rid)) = epoch_splits.get(&e.epoch_id) {
                        if e.at_us < s_lo {
                            if let Some(l) = lid {
                                e.epoch_id = l.clone();
                            }
                        } else if e.at_us >= s_hi
                            && let Some(r) = rid
                        {
                            e.epoch_id = r.clone();
                        }
                    }
                    let eff_res = remap_target_epoch(
                        &epoch_splits,
                        e.resolves_epoch_id.as_deref(),
                        e.resolves_beat_q,
                    );
                    e.resolves_epoch_id = eff_res.filter(|re| re != &e.epoch_id);
                }
                let old_badges = std::mem::take(&mut fm.badges);
                for b in old_badges {
                    let Some((_, _, lid, rid)) = epoch_splits.get(&b.epoch_id) else {
                        fm.badges.push(b);
                        continue;
                    };
                    let (blo, bhi) = b.range_us;
                    let parts = [
                        (
                            blo,
                            bhi.min(s_lo),
                            lid.as_deref().unwrap_or(b.epoch_id.as_str()),
                        ),
                        (blo.max(s_lo), bhi.min(s_hi), b.epoch_id.as_str()),
                        (
                            blo.max(s_hi),
                            bhi,
                            rid.as_deref().unwrap_or(b.epoch_id.as_str()),
                        ),
                    ];
                    for (a, c, teid) in parts {
                        if a < c {
                            let mut nb = b.clone();
                            nb.epoch_id = teid.to_string();
                            nb.range_us = (a, c);
                            fm.badges.push(nb);
                        }
                    }
                }
            }
        }
    }

    // Active in-scope L2-protected windows per epochId (`F04`: `Keep(Beats)` for timeline-only C5;
    // `Keep(Beats) ∩ Keep(Micro)` when `patch.l2.is_some()` so unlocked micro L2 is replaced cleanly).
    let patch_replaces_l2 = patch.l2.is_some();
    let all_micro_wins: Vec<TimeWindow> = (0..out.overlays.len())
        .flat_map(|i| winning_windows(&out.overlays, i, KeepLayer::Micro))
        .collect();
    let mut l2_prot_by_ep: HashMap<String, Vec<TimeWindow>> = HashMap::new();
    for idx in 0..out.overlays.len() {
        let wins = winning_windows(&out.overlays, idx, KeepLayer::Beats);
        let eff_wins: Vec<TimeWindow> = if patch_replaces_l2 {
            wins.iter()
                .flat_map(|w| {
                    all_micro_wins.iter().filter_map(|mw| {
                        let (lo, hi) = (w.start_us.max(mw.start_us), w.end_us.min(mw.end_us));
                        (lo <= hi).then(|| TimeWindow::new(lo, hi))
                    })
                })
                .collect()
        } else {
            wins
        };
        if let Some(ref fb) = out.overlays[idx].frozen_beats
            && !eff_wins.is_empty()
        {
            for seg in &fb.curves {
                let c_hi = seg
                    .clip_range_us
                    .1
                    .saturating_sub(i64::from(!seg.end_inclusive));
                for w in &eff_wins {
                    let (lo_w, hi_w) = (w.start_us.max(seg.clip_range_us.0), w.end_us.min(c_hi));
                    if lo_w <= hi_w {
                        l2_prot_by_ep
                            .entry(seg.epoch_id.clone())
                            .or_default()
                            .push(TimeWindow::new(lo_w, hi_w));
                    }
                }
            }
        }
    }

    if patch_replaces_l2 {
        let live_ids: HashSet<&str> = out.base_timeline.iter().map(TimelineElement::id).collect();
        let mut frozen_only: HashMap<String, Vec<FrozenCurveSegment>> = HashMap::new();
        for seg in out
            .overlays
            .iter()
            .filter_map(|o| o.frozen_beats.as_ref())
            .flat_map(|fb| &fb.curves)
        {
            if !epoch_splits.contains_key(&seg.epoch_id)
                && !live_ids.contains(seg.epoch_id.as_str())
                && !patch_ids.contains(&seg.epoch_id)
                && seg.gauge.scale.num() > 0
                && seg.q_ref1 > seg.q_ref0
            {
                frozen_only
                    .entry(seg.epoch_id.clone())
                    .or_default()
                    .push(seg.clone());
            }
        }
        for (feid, mut fsegs) in frozen_only {
            fsegs.sort_by_key(|a| a.q_ref0);
            let min_lo = fsegs.iter().map(|s| s.clip_range_us.0).min().unwrap_or(0);
            let max_hi = fsegs
                .iter()
                .map(|s| s.clip_range_us.1.saturating_add(i64::from(s.end_inclusive)))
                .max()
                .unwrap_or(0);
            if max_hi > s_lo && min_lo < s_hi {
                let synth_ep = PulseEpoch {
                    id: feid.clone(),
                    range_us: (min_lo, max_hi),
                    keyframes: Vec::new(),
                    gauge: fsegs[0].gauge.clone(),
                    end_inclusive: false,
                    regime: Regime::Auto,
                    junction_from_prev: Junction::SongStart,
                };
                epoch_splits.insert(
                    feid.clone(),
                    (
                        synth_ep,
                        fsegs,
                        (min_lo < s_lo).then(|| feid.clone()),
                        (max_hi > s_hi).then_some(feid),
                    ),
                );
            }
        }
    }

    // Precompute q cut bounds and in-scope protected q ranges for each split PulseEpoch
    let mut split_q_info: HashMap<String, SplitQEntry> = HashMap::new();
    for (eid, (el, segs, _, _)) in &epoch_splits {
        let q_lo_ceil = time_to_q_bounds_on_segs(&el.gauge, segs, s_lo).1;
        let q_hi_floor = time_to_q_bounds_on_segs(&el.gauge, segs, s_hi).0;
        let mut prot_qr: Vec<(Rational, Rational)> = Vec::new();
        if let Some(pws) = l2_prot_by_ep.get(eid) {
            for pw in pws {
                let p_lo = pw.start_us.max(s_lo);
                let p_hi = pw.end_us.min(s_hi.saturating_sub(1));
                if p_lo <= p_hi {
                    let pq0 = time_to_q_bounds_on_segs(&el.gauge, segs, p_lo).0;
                    let mut pq1 =
                        time_to_q_bounds_on_segs(&el.gauge, segs, p_hi.saturating_add(1)).1;
                    if pq1 == time_to_q_bounds_on_segs(&el.gauge, segs, p_hi).0
                        && let Ok(bumped) =
                            Rational::from_frac_bounded(pq1.to_frac128() + Frac128::ONE)
                    {
                        pq1 = bumped;
                    }
                    if pq0 < pq1 {
                        prot_qr.push((pq0, pq1));
                    }
                }
            }
        }
        if !prot_qr.is_empty() {
            prot_qr.sort_unstable();
            let mut merged = vec![prot_qr[0]];
            for &(a, b) in &prot_qr[1..] {
                let last = merged.last_mut().expect("non-empty");
                if a <= last.1 {
                    last.1 = last.1.max(b);
                } else {
                    merged.push((a, b));
                }
            }
            prot_qr = merged;
        }
        split_q_info.insert(eid.clone(), (q_lo_ceil, q_hi_floor, prot_qr));
    }

    // Remap / clip observationMasks
    let mut new_obs = Vec::with_capacity(out.observation_masks.len());
    for obs in out.observation_masks.drain(..) {
        let Some((el, segs, lid, rid)) = epoch_splits.get(&obs.epoch_id) else {
            new_obs.push(obs);
            continue;
        };
        if el.gauge.scale.num() <= 0 {
            continue;
        }
        let qr = (Frac128::from_int(obs.q) - el.gauge.phase_offset.to_frac128())
            / el.gauge.scale.to_frac128();
        let Some(t_obs) = eval_epoch_segs_us(segs, qr) else {
            continue;
        };
        if t_obs < s_lo {
            if let Some(l) = lid {
                new_obs.push(BeatObservationMask {
                    epoch_id: l.clone(),
                    ..obs
                });
            }
        } else if t_obs >= s_hi
            && let Some(r) = rid
        {
            new_obs.push(BeatObservationMask {
                epoch_id: r.clone(),
                ..obs
            });
        }
    }
    out.observation_masks = new_obs;

    let mut split_l2_span = |eid: &str,
                             sid: &str,
                             qs: Rational,
                             qe: Rational|
     -> Vec<(String, String, Rational, Rational)> {
        let (_, _, lid, rid) = &epoch_splits[eid];
        let (q_lo_ceil, q_hi_floor, prot_qr) = &split_q_info[eid];
        let mut pieces: Vec<(String, Rational, Rational, Option<&'static str>)> = Vec::new();
        if let Some(l) = lid {
            let lo_q = qs;
            let hi_q = qe.min(*q_lo_ceil);
            if lo_q < hi_q {
                pieces.push((l.clone(), lo_q, hi_q, None));
            }
        }
        for &(pq0, pq1) in prot_qr {
            let lo_q = qs.max(pq0);
            let hi_q = qe.min(pq1);
            if lo_q < hi_q {
                pieces.push((eid.to_string(), lo_q, hi_q, Some("K")));
            }
        }
        if let Some(r) = rid {
            let lo_q = qs.max(*q_hi_floor);
            let hi_q = qe;
            if lo_q < hi_q {
                pieces.push((r.clone(), lo_q, hi_q, Some("R")));
            }
        }

        let total_pieces = pieces.len();
        let mut by_target: HashMap<String, Vec<SpanPiece>> = HashMap::new();
        let mut order: Vec<String> = Vec::new();
        for (teid, lo_q, hi_q, suf) in pieces {
            if !by_target.contains_key(&teid) {
                order.push(teid.clone());
            }
            by_target.entry(teid).or_default().push((lo_q, hi_q, suf));
        }

        let mut result = Vec::new();
        let mut first_used = false;
        for teid in order {
            let mut segs_t = by_target.remove(&teid).unwrap_or_default();
            segs_t.sort_by_key(|a| a.0);
            let mut merged = vec![segs_t[0]];
            for &(a, b, suf) in &segs_t[1..] {
                let last = merged.last_mut().expect("non-empty");
                if a <= last.1 {
                    last.1 = last.1.max(b);
                } else {
                    merged.push((a, b, suf));
                }
            }
            for (a, b, suf) in merged {
                let new_id = if !first_used && (suf.is_none() || total_pieces == 1) {
                    first_used = true;
                    sid.to_string()
                } else {
                    alloc_id(sid, suf.unwrap_or("S"), &mut used_l2_ids)
                };
                result.push((new_id, teid.clone(), a, b));
            }
        }
        result
    };

    let mut new_tfs = Vec::new();
    for tf in out.base_l2.time_fields.drain(..) {
        if !epoch_splits.contains_key(&tf.epoch_id) {
            new_tfs.push(tf);
        } else {
            for (nid, teid, a, b) in split_l2_span(&tf.epoch_id, &tf.id, tf.q_start, tf.q_end) {
                new_tfs.push(TimeFieldSpan {
                    id: nid,
                    epoch_id: teid,
                    q_start: a,
                    q_end: b,
                    q_origin: tf.q_origin,
                    divisions: tf.divisions.clone(),
                    swing: tf.swing,
                    span_tuplets: tf.span_tuplets.clone(),
                });
            }
        }
    }
    out.base_l2.time_fields = new_tfs;

    let mut new_insts = Vec::new();
    for inst in out.base_l2.instances.drain(..) {
        if !epoch_splits.contains_key(&inst.epoch_id) {
            new_insts.push(inst);
        } else {
            for (nid, teid, a, b) in
                split_l2_span(&inst.epoch_id, &inst.id, inst.q_start, inst.q_end)
            {
                new_insts.push(MotifInstance {
                    id: nid,
                    epoch_id: teid,
                    motif_id: inst.motif_id.clone(),
                    q_start: a,
                    q_end: b,
                    layer: inst.layer,
                    q_origin: inst.q_origin,
                    sound_id: inst.sound_id.clone(),
                    swing_policy: inst.swing_policy,
                });
            }
        }
    }
    out.base_l2.instances = new_insts;

    let mut new_sparse = Vec::new();
    for mut sev in out.base_l2.sparse_events.drain(..) {
        let Some((el, segs, lid, rid)) = epoch_splits.get(&sev.epoch_id) else {
            sev.resolves_epoch_id = remap_target_epoch(
                &epoch_splits,
                sev.resolves_epoch_id.as_deref(),
                sev.resolves_beat_q,
            );
            new_sparse.push(sev);
            continue;
        };
        if el.gauge.scale.num() <= 0 {
            continue;
        }
        let sw = effective_swing(&orig_sw_by_ep, &sev.epoch_id, sev.q, sev.swing_policy);
        let q_f = sev.q.to_frac128();
        let qf = Frac128::from_int(q_f.floor_i64());
        let qw = if !sev.q.is_integer() && sw.is_some() {
            qf + swing_warp_frac(q_f - qf, sw.as_ref())
        } else {
            q_f
        };
        let qr = (qw - el.gauge.phase_offset.to_frac128()) / el.gauge.scale.to_frac128();
        let Some(t0) = eval_epoch_segs_us(segs, qr) else {
            continue;
        };
        let t_sev = t0.saturating_add(sev.offset_us);
        let remapped_res = remap_target_epoch(
            &epoch_splits,
            Some(sev.resolves_epoch_id.as_deref().unwrap_or(&sev.epoch_id)),
            sev.resolves_beat_q,
        );
        if t_sev < s_lo {
            if let Some(l) = lid {
                sev.epoch_id = l.clone();
                sev.resolves_epoch_id = remapped_res.filter(|re| re != l);
                new_sparse.push(sev);
            }
        } else if t_sev >= s_hi {
            if let Some(r) = rid {
                sev.epoch_id = r.clone();
                sev.resolves_epoch_id = remapped_res.filter(|re| re != r);
                new_sparse.push(sev);
            }
        } else if l2_prot_by_ep
            .get(&sev.epoch_id)
            .is_some_and(|pws| pws.iter().any(|pw| pw.contains(t_sev)))
        {
            let cur_e = sev.epoch_id.clone();
            sev.resolves_epoch_id = remapped_res.filter(|re| re != &cur_e);
            new_sparse.push(sev);
        }
    }
    out.base_l2.sparse_events = new_sparse;

    if let Some(pl2) = patch.l2 {
        out.base_l2.sources.extend(pl2.sources);
        out.base_l2.motifs.extend(pl2.motifs);
        out.base_l2.time_fields.extend(pl2.time_fields);
        out.base_l2.instances.extend(pl2.instances);
        out.base_l2.sparse_events.extend(pl2.sparse_events);
    }
    out
}

/// R04 composable helper: materializes currently winning `KeepOverlay` slices on `sub_range_us`
/// into `Base` (`base_timeline`, `observation_masks`, `base_l2`) so a subsequent `reopen_keep`
/// starts editing from the verified state even if `Base` had previously diverged underneath `Keep`.
pub fn seed_base_from_keep(
    doc: &RhythmGrammarV2,
    sub_range_us: (i64, i64),
    layers: &[KeepLayer],
) -> RhythmGrammarV2 {
    let win = TimeWindow::new(sub_range_us.0, sub_range_us.1);
    if win.is_empty() || doc.overlays.is_empty() {
        return doc.clone();
    }
    let mut out = doc.clone();
    let has_beats = layers.contains(&KeepLayer::Beats);
    let has_micro = layers.contains(&KeepLayer::Micro);

    if has_beats {
        let beats_wins_by_ov: Vec<Vec<TimeWindow>> = (0..out.overlays.len())
            .map(|i| {
                winning_windows(&out.overlays, i, KeepLayer::Beats)
                    .into_iter()
                    .filter_map(|w| {
                        let lo = w.start_us.max(win.start_us);
                        let hi = w.end_us.min(win.end_us);
                        if lo <= hi {
                            Some(TimeWindow::new(lo, hi))
                        } else {
                            None
                        }
                    })
                    .collect()
            })
            .collect();

        let mut used_ids: HashSet<String> = out
            .base_timeline
            .iter()
            .map(|el| el.id().to_string())
            .collect();
        for ov in &out.overlays {
            used_ids.insert(ov.id.clone());
        }

        for (ov_idx, wins) in beats_wins_by_ov.iter().enumerate() {
            let Some(fb) = out.overlays[ov_idx].frozen_beats.clone() else {
                continue;
            };
            for &w in wins {
                let s_lo = w.start_us.max(0);
                let s_hi = w.end_us.saturating_add(1).min(out.duration_us);
                if s_lo >= s_hi {
                    continue;
                }
                let mut patch_tl: Vec<TimelineElement> = Vec::new();
                let mut seeded_masks: Vec<BeatObservationMask> = Vec::new();
                type SeededRunMapEntry = (String, String, Rational, Rational, (i64, i64));
                let mut seeded_ep_map: Vec<SeededRunMapEntry> = Vec::new();

                let brks = merge_ranges(&intersect_windows_half_open(&fb.breaks, &[w]));
                for &(b_lo, b_hi) in &brks {
                    let lo_c = b_lo.max(s_lo);
                    let hi_c = b_hi.min(s_hi);
                    if lo_c < hi_c {
                        let bid = alloc_id("brk_seed", "K", &mut used_ids);
                        patch_tl.push(TimelineElement::BreakSpan(BreakSpan {
                            id: bid,
                            range_us: (lo_c, hi_c),
                        }));
                    }
                }

                for b in &fb.beats {
                    if b.is_standalone && w.contains(b.at_us) {
                        let sid = if used_ids.insert(b.epoch_id.clone()) {
                            b.epoch_id.clone()
                        } else {
                            alloc_id(&b.epoch_id, "S", &mut used_ids)
                        };
                        patch_tl.push(TimelineElement::StandaloneBeat(StandaloneBeat {
                            id: sid,
                            at_us: b.at_us,
                            hold_us: b.hold_us,
                            downbeat: b.downbeat,
                        }));
                    }
                }

                let non_break_spans = subtract_windows_half_open(
                    &[(s_lo, s_hi)],
                    &brks
                        .iter()
                        .map(|&(a, b)| TimeWindow::new(a, b.saturating_sub(1)))
                        .collect::<Vec<_>>(),
                );
                for (nb_lo, nb_hi) in non_break_spans {
                    let mut segs: Vec<FrozenCurveSegment> = fb
                        .curves
                        .iter()
                        .filter(|s| {
                            let eff_lo = s.clip_range_us.0;
                            let eff_hi =
                                s.clip_range_us.1.saturating_add(i64::from(s.end_inclusive));
                            eff_lo.max(nb_lo) < eff_hi.min(nb_hi)
                        })
                        .cloned()
                        .collect();
                    if segs.is_empty() {
                        continue;
                    }
                    segs.sort_by(|a, b| {
                        a.clip_range_us
                            .0
                            .cmp(&b.clip_range_us.0)
                            .then_with(|| a.at_us0.cmp(&b.at_us0))
                            .then_with(|| a.q_ref0.cmp(&b.q_ref0))
                    });

                    let mut runs: Vec<Vec<FrozenCurveSegment>> = Vec::new();
                    for seg in segs {
                        if let Some(last_run) = runs.last_mut()
                            && last_run[0].epoch_id == seg.epoch_id
                        {
                            last_run.push(seg);
                        } else {
                            runs.push(vec![seg]);
                        }
                    }

                    for mut ep_segs_raw in runs {
                        let orig_eid = ep_segs_raw[0].epoch_id.clone();
                        let min_clip_lo = ep_segs_raw
                            .iter()
                            .map(|s| s.clip_range_us.0)
                            .min()
                            .unwrap_or(nb_lo);
                        let max_eff_hi = ep_segs_raw
                            .iter()
                            .map(|s| s.clip_range_us.1.saturating_add(i64::from(s.end_inclusive)))
                            .max()
                            .unwrap_or(nb_hi);
                        let run_lo = nb_lo.max(min_clip_lo);
                        let run_hi = nb_hi.min(max_eff_hi);
                        if run_lo >= run_hi {
                            continue;
                        }

                        ep_segs_raw.sort_by(|a, b| {
                            a.q_ref0
                                .cmp(&b.q_ref0)
                                .then_with(|| a.q_ref1.cmp(&b.q_ref1))
                        });
                        let mut ep_segs_owned: Vec<FrozenCurveSegment> =
                            Vec::with_capacity(ep_segs_raw.len());
                        for seg in ep_segs_raw {
                            if let Some(prev) = ep_segs_owned.last_mut()
                                && prev.q_ref0 == seg.q_ref0
                                && prev.q_ref1 == seg.q_ref1
                            {
                                prev.end_inclusive |= seg.end_inclusive;
                            } else {
                                ep_segs_owned.push(seg);
                            }
                        }

                        let new_eid = if used_ids.insert(orig_eid.clone()) {
                            orig_eid.clone()
                        } else {
                            alloc_id(&orig_eid, "seed", &mut used_ids)
                        };

                        let q_run_lo = time_to_q_bounds_on_segs(
                            &ep_segs_owned[0].gauge,
                            &ep_segs_owned,
                            run_lo,
                        )
                        .0;
                        let q_run_hi = time_to_q_bounds_on_segs(
                            &ep_segs_owned[0].gauge,
                            &ep_segs_owned,
                            run_hi,
                        )
                        .1;
                        let end_inc_run = run_hi == out.duration_us
                            && ep_segs_owned.last().is_some_and(|s| s.end_inclusive);
                        if new_eid != orig_eid {
                            seeded_ep_map.push((
                                orig_eid.clone(),
                                new_eid.clone(),
                                q_run_lo,
                                q_run_hi,
                                (run_lo, run_hi),
                            ));
                        }

                        let mut kfs: Vec<BeatKeyframe> =
                            Vec::with_capacity(ep_segs_owned.len() + 1);
                        let db_by_q: HashMap<i64, Option<bool>> = fb
                            .beats
                            .iter()
                            .filter(|b| {
                                !b.is_standalone && b.epoch_id == orig_eid && w.contains(b.at_us)
                            })
                            .map(|b| (b.q, b.downbeat))
                            .collect();
                        let lookup_kf_db =
                            |q_ref: Rational, gauge: &crate::types::EpochGauge| -> Option<bool> {
                                let q_act = q_ref.to_frac128() * gauge.scale.to_frac128()
                                    + gauge.phase_offset.to_frac128();
                                if q_act.den == 1
                                    && let Ok(qi) = i64::try_from(q_act.num)
                                {
                                    db_by_q.get(&qi).copied().flatten()
                                } else {
                                    None
                                }
                            };
                        for (si, seg) in ep_segs_owned.iter().enumerate() {
                            if si == 0 {
                                kfs.push(BeatKeyframe {
                                    q_ref: seg.q_ref0,
                                    at_us: seg.at_us0,
                                    hold_us: seg.hold_us0,
                                    interp_to_next: seg.interp,
                                    downbeat: lookup_kf_db(seg.q_ref0, &seg.gauge),
                                });
                            }
                            let next_interp = ep_segs_owned
                                .get(si + 1)
                                .map_or(InterpMode::Linear, |ns| ns.interp);
                            let next_hold = ep_segs_owned.get(si + 1).map_or(0, |ns| ns.hold_us0);
                            kfs.push(BeatKeyframe {
                                q_ref: seg.q_ref1,
                                at_us: seg.at_us1,
                                hold_us: next_hold,
                                interp_to_next: next_interp,
                                downbeat: lookup_kf_db(seg.q_ref1, &seg.gauge),
                            });
                        }
                        let junc = if run_lo == 0 {
                            Junction::SongStart
                        } else if brks.iter().any(|&(b_lo, b_hi)| {
                            b_lo.max(s_lo) < run_lo && b_hi.min(s_hi) == run_lo
                        }) {
                            Junction::PostBreak
                        } else {
                            Junction::Continuous
                        };
                        patch_tl.push(TimelineElement::PulseEpoch(PulseEpoch {
                            id: new_eid.clone(),
                            range_us: (run_lo, run_hi),
                            keyframes: kfs,
                            gauge: ep_segs_owned[0].gauge.clone(),
                            end_inclusive: end_inc_run,
                            regime: Regime::Auto,
                            junction_from_prev: junc,
                        }));

                        for b in &fb.beats {
                            let in_run = b.at_us >= run_lo
                                && if end_inc_run {
                                    b.at_us <= run_hi
                                } else {
                                    b.at_us < run_hi
                                };
                            if !b.is_standalone
                                && b.epoch_id == orig_eid
                                && in_run
                                && ((b.p_anchored - 1.0).abs() > 1e-9
                                    || b.dominant_channel != "transient_sharp")
                            {
                                seeded_masks.push(BeatObservationMask {
                                    epoch_id: new_eid.clone(),
                                    q: b.q,
                                    p_anchored: b.p_anchored,
                                    dominant_channel: b.dominant_channel.clone(),
                                });
                            }
                        }
                    }
                }

                out = splice_c5_patch_unchecked(
                    &out,
                    (s_lo, s_hi),
                    C5Patch {
                        timeline: patch_tl,
                        l2: None,
                    },
                );
                out.observation_masks.extend(seeded_masks);

                if !seeded_ep_map.is_empty() {
                    for tf in &mut out.base_l2.time_fields {
                        if let Some((_, ne, _, _, _)) =
                            seeded_ep_map.iter().find(|(oe, _, qlo, qhi, _)| {
                                *oe == tf.epoch_id && tf.q_start >= *qlo && tf.q_end <= *qhi
                            })
                        {
                            tf.epoch_id = ne.clone();
                        }
                    }
                    for inst in &mut out.base_l2.instances {
                        if let Some((_, ne, _, _, _)) =
                            seeded_ep_map.iter().find(|(oe, _, qlo, qhi, _)| {
                                *oe == inst.epoch_id && inst.q_start >= *qlo && inst.q_end <= *qhi
                            })
                        {
                            inst.epoch_id = ne.clone();
                        }
                    }
                    for sev in &mut out.base_l2.sparse_events {
                        if let Some((_, ne, _, _, _)) =
                            seeded_ep_map.iter().find(|(oe, _, qlo, qhi, _)| {
                                *oe == sev.epoch_id && sev.q >= *qlo && sev.q <= *qhi
                            })
                        {
                            sev.epoch_id = ne.clone();
                        }
                    }
                    for ov in &mut out.overlays {
                        if let Some(ref mut fm) = ov.frozen_micro {
                            for e in &mut fm.events {
                                if w.contains(e.at_us)
                                    && let Some((_, ne, _, _, _)) =
                                        seeded_ep_map.iter().find(|(oe, _, _, _, (rlo, rhi))| {
                                            *oe == e.epoch_id && *rlo <= e.at_us && e.at_us <= *rhi
                                        })
                                {
                                    e.epoch_id = ne.clone();
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if has_micro {
        let base_ep_curves: HashMap<String, (PulseEpoch, Vec<FrozenCurveSegment>)> = out
            .base_timeline
            .iter()
            .filter_map(|el| match el {
                TimelineElement::PulseEpoch(ep)
                    if ep.gauge.scale.num() > 0 && ep.keyframes.len() >= 2 =>
                {
                    let segs = compute_epoch_segments(ep);
                    Some((ep.id.clone(), (ep.clone(), segs)))
                }
                _ => None,
            })
            .collect();
        let sw_by_ep = build_swing_index(&out.base_l2.time_fields);
        let eval_base_grid_us = |eid: &str, q: Rational, policy: SwingPolicy| -> Option<i64> {
            let (ep, segs) = base_ep_curves.get(eid)?;
            let sw = effective_swing(&sw_by_ep, eid, q, policy);
            let q_f = q.to_frac128();
            let qf = Frac128::from_int(q_f.floor_i64());
            let qw = if !q.is_integer() && sw.is_some() {
                qf + swing_warp_frac(q_f - qf, sw.as_ref())
            } else {
                q_f
            };
            let qr = (qw - ep.gauge.phase_offset.to_frac128()) / ep.gauge.scale.to_frac128();
            eval_epoch_segs_us(segs, qr)
        };

        let mut win_micro_events = Vec::new();
        for (idx, ov) in out.overlays.iter().enumerate() {
            if let Some(ref fm) = ov.frozen_micro {
                for e in &fm.events {
                    if win.contains(e.at_us)
                        && owner_index(&out.overlays, KeepLayer::Micro, e.at_us) == Some(idx)
                        && base_ep_curves.contains_key(&e.epoch_id)
                        && e.kind == "rhythm"
                    {
                        win_micro_events.push(e.clone());
                    }
                }
            }
        }

        type MicroEventSig = (
            i64,
            VoiceLayer,
            Option<String>,
            crate::types::Salience,
            crate::types::Articulation,
            Option<Rational>,
            u64,
        );
        let ev_sig = |e: &crate::types::RenderedRhythmEvent| -> MicroEventSig {
            (
                e.at_us,
                e.layer,
                e.sound_id.clone(),
                e.salience,
                e.articulation,
                e.resolves_beat_q,
                e.weight.to_bits(),
            )
        };
        let win_event_keys: HashSet<MicroEventSig> = win_micro_events.iter().map(ev_sig).collect();
        let sources_snapshot = out.base_l2.sources.clone();

        // Remove stale diverged Base sparse events inside active Keep(micro) ∩ win that disagree with frozen state.
        out.base_l2.sparse_events.retain(|sev| {
            let Some(t0) = eval_base_grid_us(&sev.epoch_id, sev.q, sev.swing_policy) else {
                return true;
            };
            let t_us = t0.saturating_add(sev.offset_us);
            let in_seeded_micro = (win.contains(t0)
                && owner_index(&out.overlays, KeepLayer::Micro, t0).is_some())
                || (win.contains(t_us)
                    && owner_index(&out.overlays, KeepLayer::Micro, t_us).is_some());
            if !in_seeded_micro || sev.articulation == crate::types::Articulation::Mute {
                return true;
            }
            let sev_layer = sev
                .sound_id
                .as_deref()
                .and_then(|sid| sources_snapshot.get(sid))
                .map_or(sev.layer, |s| s.role_layer);
            let w_bits = sev
                .weight
                .unwrap_or_else(|| sev.salience.default_weight())
                .to_bits();
            win_event_keys.contains(&(
                t_us,
                sev_layer,
                sev.sound_id.clone(),
                sev.salience,
                sev.articulation,
                sev.resolves_beat_q,
                w_bits,
            ))
        });

        let mut used_sp_ids: HashSet<String> = out
            .base_l2
            .sparse_events
            .iter()
            .map(|s| s.id.clone())
            .collect();

        // Evaluate Base L2 without frozen_micro so events already covered identically by BaseL2 are not duplicated.
        let mut probe_doc = out.clone();
        for ov in &mut probe_doc.overlays {
            ov.frozen_micro = None;
        }
        let probe_rend = render_unchecked(&probe_doc);
        let covered_by_base: HashSet<MicroEventSig> = probe_rend
            .rhythm_events
            .iter()
            .filter(|e| e.kind == "rhythm")
            .map(ev_sig)
            .collect();

        for e in win_micro_events {
            if covered_by_base.contains(&ev_sig(&e)) {
                continue;
            }
            let Some(t_grid) = eval_base_grid_us(&e.epoch_id, e.q, e.swing_policy) else {
                continue;
            };
            let mut chosen_policy = e.swing_policy;
            let mut offset_us = e.at_us.saturating_sub(t_grid);
            if chosen_policy == SwingPolicy::Inherit
                && (offset_us.unsigned_abs() > (MAX_EVENT_OFFSET_US as u64)
                    || offset_us.unsigned_abs() >= 5_000)
                && let Some(t_straight) = eval_base_grid_us(&e.epoch_id, e.q, SwingPolicy::Straight)
            {
                let off_straight = e.at_us.saturating_sub(t_straight);
                if off_straight.unsigned_abs() < offset_us.unsigned_abs()
                    && off_straight.unsigned_abs() <= (MAX_EVENT_OFFSET_US as u64)
                {
                    chosen_policy = SwingPolicy::Straight;
                    offset_us = off_straight;
                }
            }
            if offset_us.unsigned_abs() > (MAX_EVENT_OFFSET_US as u64)
                && let Some((pol, off)) =
                    infer_dyadic_swing_override(e.q, e.at_us, offset_us, |q, p| {
                        eval_base_grid_us(&e.epoch_id, q, p)
                    })
            {
                chosen_policy = pol;
                offset_us = off;
            }
            let seeded_layer = if !out.base_l2.sources.is_empty() && e.sound_id.is_some() {
                VoiceLayer::Pulse
            } else {
                e.layer
            };
            let sid = alloc_id("sp_seed", "M", &mut used_sp_ids);
            out.base_l2.sparse_events.push(SparseRhythmEvent {
                id: sid,
                epoch_id: e.epoch_id,
                q: e.q,
                layer: seeded_layer,
                sound_id: e.sound_id,
                swing_policy: chosen_policy,
                salience: e.salience,
                articulation: e.articulation,
                resolves_beat_q: e.resolves_beat_q,
                resolves_epoch_id: e.resolves_epoch_id,
                weight: Some(e.weight),
                offset_us,
            });
        }
    }

    out
}

/// `P8` exact global time translation `T_delta` across Base, PCHIP, Overlays, PointLocks, and AltReadings.
pub fn shift_ir(doc: &RhythmGrammarV2, delta_us: i64) -> RhythmGrammarV2 {
    let mut out = doc.clone();
    let sr = out.sample_rate_hz;
    out.duration_us = out.duration_us.saturating_add(delta_us);

    for el in &mut out.base_timeline {
        match el {
            TimelineElement::StandaloneBeat(sb) => sb.at_us = sb.at_us.saturating_add(delta_us),
            TimelineElement::BreakSpan(brk) => {
                brk.range_us = (
                    brk.range_us.0.saturating_add(delta_us),
                    brk.range_us.1.saturating_add(delta_us),
                );
            }
            TimelineElement::PulseEpoch(ep) => {
                ep.range_us = (
                    ep.range_us.0.saturating_add(delta_us),
                    ep.range_us.1.saturating_add(delta_us),
                );
                for kf in &mut ep.keyframes {
                    kf.at_us = kf.at_us.shifted(delta_us);
                }
            }
        }
    }

    for src in out.base_l2.sources.values_mut() {
        for t in &mut src.anchor_exemplars_us {
            *t = t.saturating_add(delta_us);
        }
    }

    for ov in &mut out.overlays {
        ov.range_us = (
            ov.range_us.0.saturating_add(delta_us),
            ov.range_us.1.saturating_add(delta_us),
        );
        if let Some(ref mut fb) = ov.frozen_beats {
            fb.windows = fb.windows.iter().map(|w| w.shifted(delta_us)).collect();
            fb.beats = fb.beats.iter().map(|b| b.shifted(delta_us, sr)).collect();
            fb.breaks = fb
                .breaks
                .iter()
                .map(|&(a, b)| (a.saturating_add(delta_us), b.saturating_add(delta_us)))
                .collect();
            fb.curves = fb.curves.iter().map(|c| c.shifted(delta_us)).collect();
        }
        if let Some(ref mut fm) = ov.frozen_micro {
            fm.windows = fm.windows.iter().map(|w| w.shifted(delta_us)).collect();
            fm.events = fm.events.iter().map(|e| e.shifted(delta_us, sr)).collect();
            fm.badges = fm.badges.iter().map(|b| b.shifted(delta_us)).collect();
        }
    }

    out.point_locks = PointLocks {
        free_pins: out
            .point_locks
            .free_pins
            .iter()
            .map(|p| FreePinLock {
                beat_id: p.beat_id.clone(),
                at_us: p.at_us.saturating_add(delta_us),
            })
            .collect(),
        cue_snaps: out
            .point_locks
            .cue_snaps
            .iter()
            .map(|c| CueSnapLock {
                beat_id: c.beat_id.clone(),
                at_us: c.at_us.saturating_add(delta_us),
                role: c.role.clone(),
            })
            .collect(),
        unbeats: out
            .point_locks
            .unbeats
            .iter()
            .map(|u| UnbeatLock {
                unbeat_id: u.unbeat_id.clone(),
                at_us: u.at_us.saturating_add(delta_us),
                hard_radius_us: u.hard_radius_us,
            })
            .collect(),
        clamped_boundaries_us: out
            .point_locks
            .clamped_boundaries_us
            .iter()
            .map(|&t| t.saturating_add(delta_us))
            .collect(),
    };

    out.alt_readings = out
        .alt_readings
        .iter()
        .map(|a| AltReadingSummary {
            label: a.label.clone(),
            scope_us: (
                a.scope_us.0.saturating_add(delta_us),
                a.scope_us.1.saturating_add(delta_us),
            ),
            energy_delta: a.energy_delta,
            signature_key: a.signature_key.clone(),
        })
        .collect();

    out
}

fn infer_dyadic_swing_override(
    q: Rational,
    at_us: i64,
    best_off: i64,
    eval_us: impl Fn(Rational, SwingPolicy) -> Option<i64>,
) -> Option<(SwingPolicy, i64)> {
    let q_f = q.to_frac128();
    let q_i = q_f.floor_i64();
    let u = q_f - Frac128::from_int(q_i);
    if !is_pow2(u.den) || !(2..=i128::from(2 * MAX_L2_DIVISIONS)).contains(&u.den) {
        return None;
    }
    let (g, c) = ((u.den / 2) as i64, (u.num / 2) as i64);
    let t0 = eval_us(Rational::new(q_i * g + c, g).ok()?, SwingPolicy::Straight)?;
    let t1 = eval_us(
        Rational::new(q_i * g + c + 1, g).ok()?,
        SwingPolicy::Straight,
    )?;
    if t1 <= t0 {
        return None;
    }
    let r_raw = Frac128::new(i128::from(at_us - t0), i128::from(t1 - t0)).limit_denominator(100);
    let ratio = Rational::from_frac_bounded(r_raw).ok()?.clamp(
        Rational::new_raw(9, 20).expect("9/20"),
        Rational::new_raw(4, 5).expect("4/5"),
    );
    if ratio == Rational::new_raw(1, 2).expect("1/2") {
        return None;
    }
    let pol = SwingPolicy::Override(SwingSpec { grid_div: g, ratio });
    let off = at_us.saturating_sub(eval_us(q, pol)?);
    (off.unsigned_abs() < best_off.unsigned_abs()).then_some((pol, off))
}

/// Non-destructively merges or renames `from_id -> to_id` across `BaseL2` and `KeepOverlay.frozen_micro` (`F04`).
pub fn relabel_sound_id(
    doc: &RhythmGrammarV2,
    from_id: &str,
    to_id: &str,
) -> Result<RhythmGrammarV2, String> {
    if from_id.is_empty() || to_id.is_empty() {
        return Err("relabel_sound_id requires non-empty from_id and to_id".to_string());
    }
    if from_id == to_id {
        return Ok(doc.clone());
    }
    let mut out = doc.clone();
    if let Some(mut old_src) = out.base_l2.sources.remove(from_id) {
        if let Some(tgt) = out.base_l2.sources.get_mut(to_id) {
            tgt.anchor_exemplars_us.extend(old_src.anchor_exemplars_us);
            tgt.anchor_exemplars_us.sort_unstable();
            tgt.anchor_exemplars_us.dedup();
        } else {
            old_src.id = to_id.to_string();
            out.base_l2.sources.insert(to_id.to_string(), old_src);
        }
    }
    let tl = out.base_l2.sources.get(to_id).map(|s| s.role_layer);
    for inst in &mut out.base_l2.instances {
        if inst.sound_id.as_deref() == Some(from_id) {
            inst.sound_id = Some(to_id.to_string());
            if tl.is_some() {
                inst.layer = VoiceLayer::Pulse;
            }
        }
    }
    out.base_l2.instances.sort_by_key(|a| {
        (
            a.sound_id.as_deref() == Some(to_id),
            a.epoch_id.clone(),
            a.q_start,
            a.q_end,
            a.id.clone(),
        )
    });
    let mut coalesced: Vec<MotifInstance> = Vec::with_capacity(out.base_l2.instances.len());
    for inst in out.base_l2.instances.drain(..) {
        let lq = out
            .base_l2
            .motifs
            .get(&inst.motif_id)
            .map_or(Rational::ZERO, |m| m.length_q);
        if inst.sound_id.as_deref() == Some(to_id)
            && lq.num() > 0
            && let Some(p) = coalesced.iter_mut().rev().find(|p| {
                p.sound_id.as_deref() == Some(to_id)
                    && (&p.epoch_id, p.layer, &p.motif_id, p.swing_policy)
                        == (
                            &inst.epoch_id,
                            inst.layer,
                            &inst.motif_id,
                            inst.swing_policy,
                        )
                    && rat_rem_euclid(p.q_origin, lq) == rat_rem_euclid(inst.q_origin, lq)
                    && inst.q_start <= p.q_end
            })
        {
            p.q_end = p.q_end.max(inst.q_end);
        } else {
            coalesced.push(inst);
        }
    }
    out.base_l2.instances = coalesced;

    let rank = |s: &SparseRhythmEvent| {
        use crate::types::Articulation::{Mute, Rest};
        (
            !matches!(s.articulation, Mute | Rest),
            s.salience.priority(),
            s.weight
                .unwrap_or_else(|| s.salience.default_weight())
                .to_bits(),
        )
    };
    let mut seen_sp: HashMap<(String, VoiceLayer, Rational), usize> = HashMap::new();
    let mut dedup_sp: Vec<SparseRhythmEvent> = Vec::with_capacity(out.base_l2.sparse_events.len());
    for mut sev in out.base_l2.sparse_events.drain(..) {
        if sev.sound_id.as_deref() == Some(from_id) {
            sev.sound_id = Some(to_id.to_string());
            if tl.is_some() {
                sev.layer = VoiceLayer::Pulse;
            }
        }
        if sev.sound_id.as_deref() == Some(to_id)
            && let Some(&idx) = seen_sp.get(&(sev.epoch_id.clone(), sev.layer, sev.q))
        {
            if rank(&sev) > rank(&dedup_sp[idx]) {
                dedup_sp[idx] = sev;
            }
        } else {
            if sev.sound_id.as_deref() == Some(to_id) {
                seen_sp.insert((sev.epoch_id.clone(), sev.layer, sev.q), dedup_sp.len());
            }
            dedup_sp.push(sev);
        }
    }
    out.base_l2.sparse_events = dedup_sp;

    for fm in out
        .overlays
        .iter_mut()
        .filter_map(|ov| ov.frozen_micro.as_mut())
    {
        for e in fm
            .events
            .iter_mut()
            .filter(|e| e.sound_id.as_deref() == Some(from_id))
        {
            e.sound_id = Some(to_id.to_string());
            if let Some(l) = tl {
                e.layer = l;
            }
        }
        for b in fm
            .badges
            .iter_mut()
            .filter(|b| b.sound_id.as_deref() == Some(from_id))
        {
            b.sound_id = Some(to_id.to_string());
            if b.kind == BadgeKind::Motif && tl.is_some() {
                b.layer = tl;
            }
        }
    }
    Ok(out)
}
