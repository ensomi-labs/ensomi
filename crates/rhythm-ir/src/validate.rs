// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

//! Complete physical, structural, rational-bound, and `Keep`-boundary validator (`validate`),
//! invariant checker (`check_invariants`), rest-invariant canonical hash (`canonical_signature`),
//! and GT L2 quality linter (`lint_gt_l2`).

use crate::curve::{compute_epoch_segments, exact_hermite_deriv_bounds};
use crate::overlay::shift_ir;
use crate::rational::{ExactUs, Frac128, JS_MAX_SAFE_INT, MAX_EXACT_US_DEN, MAX_Q_DEN, Rational};
use crate::render::{intersect_windows_half_open, merge_ranges, render_unchecked};
use crate::sha256::sha256_hex16;
use crate::types::{
    Articulation, IR_V2_VERSION, InterpMode, InvariantReport, InvariantViolation,
    MAX_EVENT_OFFSET_US, MAX_L2_DIVISIONS, MAX_UNFOLDED_PERIOD_US, MIN_CROSS_KEEP_BEAT_SPACING_US,
    MIN_UNFOLDED_PERIOD_US, Realization, RenderedGrammarV2, RhythmGrammarV2, Salience, SwingPolicy,
    SwingSpec, TimelineElement, VoiceLayer,
};
use serde::Serialize;
use std::collections::HashSet;

#[inline]
fn check_bounded_q(r: Rational, label: impl FnOnce() -> String, errs: &mut Vec<String>) -> bool {
    let max_num = JS_MAX_SAFE_INT as u64;
    if r.den() < 1 || r.den() > MAX_Q_DEN || r.num().unsigned_abs() > max_num {
        let lbl = label();
        if r.den() < 1 || r.den() > MAX_Q_DEN {
            errs.push(format!(
                "{lbl} denominator {} exceeds bound {MAX_Q_DEN}",
                r.den()
            ));
        }
        if r.num().unsigned_abs() > max_num {
            errs.push(format!(
                "{lbl} numerator {} exceeds JS MAX_SAFE_INTEGER",
                r.num()
            ));
        }
        return false;
    }
    true
}

#[inline]
fn check_bounded_us(r: ExactUs, label: impl FnOnce() -> String, errs: &mut Vec<String>) -> bool {
    let max_num = JS_MAX_SAFE_INT as u64;
    if r.den() < 1 || r.den() > MAX_EXACT_US_DEN || r.num().unsigned_abs() > max_num {
        let lbl = label();
        if r.den() < 1 || r.den() > MAX_EXACT_US_DEN {
            errs.push(format!(
                "{lbl} denominator {} exceeds bound {MAX_EXACT_US_DEN}",
                r.den()
            ));
        }
        if r.num().unsigned_abs() > max_num {
            errs.push(format!(
                "{lbl} numerator {} exceeds JS MAX_SAFE_INTEGER",
                r.num()
            ));
        }
        return false;
    }
    true
}

pub fn validate(doc: &RhythmGrammarV2) -> Vec<String> {
    match validate_and_render(doc) {
        Ok(_) => Vec::new(),
        Err(errs) => errs,
    }
}

pub fn validate_and_render(doc: &RhythmGrammarV2) -> Result<RenderedGrammarV2, Vec<String>> {
    let mut errs = Vec::new();
    if doc.version != IR_V2_VERSION
        || doc.duration_us <= 0
        || doc.duration_us > JS_MAX_SAFE_INT
        || doc.sample_rate_hz <= 0
        || doc.sample_rate_hz > JS_MAX_SAFE_INT
    {
        errs.push("Invalid version, durationUs, or sampleRateHz".to_string());
        return Err(errs);
    }
    let dur = doc.duration_us;
    let mut seen_tl_ids: HashSet<String> = HashSet::new();
    let mut valid_ep_ids: HashSet<String> = HashSet::new();
    let mut prev_cursor = 0i64;
    let mut can_render = true;

    for (idx, el) in doc.base_timeline.iter().enumerate() {
        let id = el.id();
        if id.is_empty() {
            errs.push(format!("baseTimeline[{idx}] empty id"));
        } else if !seen_tl_ids.insert(id.to_string()) {
            errs.push(format!("Duplicate baseTimeline id '{id}'"));
        }

        match el {
            TimelineElement::BreakSpan(brk) => {
                let (lo, hi) = brk.range_us;
                if !(0 <= lo && lo < hi && hi <= dur) {
                    errs.push(format!(
                        "break_span '{}' invalid rangeUs [{lo}, {hi}]",
                        brk.id
                    ));
                }
                if lo < prev_cursor {
                    errs.push(format!(
                        "break_span '{}' [{lo}, {hi}] overlaps previous element ending at {prev_cursor}",
                        brk.id
                    ));
                }
                prev_cursor = prev_cursor.max(hi);
            }
            TimelineElement::StandaloneBeat(sb) => {
                if !(0 <= sb.at_us && sb.at_us <= dur) {
                    errs.push(format!(
                        "standalone_beat '{}' atUs={} out of [0, {dur}]",
                        sb.id, sb.at_us
                    ));
                }
                if sb.at_us < prev_cursor {
                    errs.push(format!(
                        "standalone_beat '{}' atUs={} overlaps previous element ending at {prev_cursor}",
                        sb.id, sb.at_us
                    ));
                }
                if sb.hold_us < 0 || i128::from(sb.at_us) + i128::from(sb.hold_us) > i128::from(dur)
                {
                    errs.push(format!(
                        "standalone_beat '{}' invalid holdUs={}",
                        sb.id, sb.hold_us
                    ));
                }
                prev_cursor = prev_cursor.max(sb.at_us);
            }
            TimelineElement::PulseEpoch(ep) => {
                valid_ep_ids.insert(ep.id.clone());
                let (lo, hi) = ep.range_us;
                if !(0 <= lo && lo < hi && hi <= dur) {
                    errs.push(format!(
                        "pulse_epoch '{}' invalid rangeUs [{lo}, {hi}]",
                        ep.id
                    ));
                    can_render = false;
                }
                if lo < prev_cursor {
                    errs.push(format!(
                        "pulse_epoch '{}' [{lo}, {hi}] overlaps previous element ending at {prev_cursor}",
                        ep.id
                    ));
                }
                prev_cursor = prev_cursor.max(hi);

                if !check_bounded_q(
                    ep.gauge.scale,
                    || format!("pulse_epoch '{}'.gauge.scale", ep.id),
                    &mut errs,
                ) {
                    can_render = false;
                }
                if !check_bounded_q(
                    ep.gauge.phase_offset,
                    || format!("pulse_epoch '{}'.gauge.phaseOffset", ep.id),
                    &mut errs,
                ) {
                    can_render = false;
                }
                if ep.gauge.scale.num() <= 0
                    || ep.gauge.phase_offset.num() < 0
                    || ep.gauge.phase_offset >= Rational::ONE
                {
                    errs.push(format!("Invalid gauge on PulseEpoch '{}'", ep.id));
                    can_render = false;
                }
                if let Some(ref m) = ep.gauge.meter
                    && (m.numerator < 1 || m.denominator < 1)
                {
                    errs.push(format!("Invalid meter on PulseEpoch '{}'", ep.id));
                }
                if ep.keyframes.len() < 2 {
                    errs.push(format!("pulse_epoch '{}' must have >= 2 keyframes", ep.id));
                    can_render = false;
                    continue;
                }
                let mut ep_monotone = true;
                for (k_idx, kf) in ep.keyframes.iter().enumerate() {
                    if !check_bounded_q(
                        kf.q_ref,
                        || format!("pulse_epoch '{}'.keyframes[{k_idx}].qRef", ep.id),
                        &mut errs,
                    ) {
                        can_render = false;
                    }
                    if !check_bounded_us(
                        kf.at_us,
                        || format!("pulse_epoch '{}'.keyframes[{k_idx}].atUs", ep.id),
                        &mut errs,
                    ) {
                        can_render = false;
                    }
                    if kf.hold_us < 0 || kf.hold_us > JS_MAX_SAFE_INT {
                        errs.push(format!(
                            "pulse_epoch '{}'.keyframes[{k_idx}] invalid holdUs",
                            ep.id
                        ));
                        can_render = false;
                    }
                }
                let s_float = if ep.gauge.scale.num() > 0 {
                    ep.gauge.scale.to_f64()
                } else {
                    1.0
                };
                for pair in ep.keyframes.windows(2) {
                    let ka = &pair[0];
                    let kb = &pair[1];
                    let anc_a = ka.at_us.to_frac128() + Frac128::from_int(ka.hold_us);
                    if kb.q_ref <= ka.q_ref || kb.at_us.to_frac128() <= anc_a {
                        errs.push(format!("Non-monotone keyframes in '{}'", ep.id));
                        ep_monotone = false;
                        can_render = false;
                        continue;
                    }
                    let dy = (kb.at_us.to_frac128() - anc_a).to_f64();
                    let dq = (kb.q_ref.to_frac128() - ka.q_ref.to_frac128()).to_f64();
                    let mean_p = (dy / dq) / s_float;
                    if !(mean_p >= (MIN_UNFOLDED_PERIOD_US - 10) as f64
                        && mean_p <= (MAX_UNFOLDED_PERIOD_US + 10) as f64)
                    {
                        errs.push(format!(
                            "pulse_epoch '{}' interval [{}, {}] mean active period {:.1} us outside [{MIN_UNFOLDED_PERIOD_US}, {MAX_UNFOLDED_PERIOD_US}]",
                            ep.id, ka.q_ref, kb.q_ref, mean_p
                        ));
                        can_render = false;
                    }
                }
                if ep_monotone
                    && ep
                        .keyframes
                        .iter()
                        .take(ep.keyframes.len() - 1)
                        .any(|kf| kf.interp_to_next == InterpMode::Pchip)
                {
                    for seg in compute_epoch_segments(ep) {
                        if seg.interp == InterpMode::Pchip {
                            let dy_p = (seg.at_us1.to_frac128()
                                - (seg.at_us0.to_frac128() + Frac128::from_int(seg.hold_us0)))
                            .to_f64();
                            let dq_p = (seg.q_ref1.to_frac128() - seg.q_ref0.to_frac128()).to_f64();
                            let (min_d, max_d) =
                                exact_hermite_deriv_bounds(dy_p, dq_p, seg.m0, seg.m1);
                            let min_eff = min_d / s_float;
                            let max_eff = max_d / s_float;
                            if min_eff < (MIN_UNFOLDED_PERIOD_US as f64 - 15.0)
                                || max_eff > (MAX_UNFOLDED_PERIOD_US as f64 + 15.0)
                            {
                                errs.push(format!(
                                    "pulse_epoch '{}' PCHIP instantaneous period [{min_eff:.1}, {max_eff:.1}] us outside [{MIN_UNFOLDED_PERIOD_US}, {MAX_UNFOLDED_PERIOD_US}]",
                                    ep.id
                                ));
                                can_render = false;
                            }
                        }
                    }
                }
            }
        }
    }

    let mut seen_ov_ids: HashSet<String> = HashSet::new();
    for (idx, ov) in doc.overlays.iter().enumerate() {
        if ov.id.is_empty() || !seen_ov_ids.insert(ov.id.clone()) {
            errs.push(format!("overlays[{idx}] duplicate or empty id '{}'", ov.id));
        }
        if !(0 <= ov.range_us.0 && ov.range_us.0 <= ov.range_us.1 && ov.range_us.1 <= dur) {
            errs.push(format!(
                "overlay '{}' rangeUs {:?} out of [0, {dur}]",
                ov.id, ov.range_us
            ));
        }
        if ov.frozen_beats.is_none() && ov.frozen_micro.is_none() {
            errs.push(format!(
                "overlay '{}' has neither frozenBeats nor frozenMicro",
                ov.id
            ));
        }
        if let Some(ref fb) = ov.frozen_beats {
            if fb.windows.is_empty() || fb.windows.iter().any(|w| w.is_empty()) {
                errs.push(format!("overlay '{}'.frozenBeats has empty windows", ov.id));
            }
            for (s_idx, seg) in fb.curves.iter().enumerate() {
                valid_ep_ids.insert(seg.epoch_id.clone());
                let mut seg_ok = true;
                if !check_bounded_q(
                    seg.gauge.scale,
                    || format!("overlay '{}'.curves[{s_idx}].gauge.scale", ov.id),
                    &mut errs,
                ) {
                    seg_ok = false;
                }
                if !check_bounded_q(
                    seg.gauge.phase_offset,
                    || format!("overlay '{}'.curves[{s_idx}].gauge.phaseOffset", ov.id),
                    &mut errs,
                ) {
                    seg_ok = false;
                }
                if seg.gauge.scale.num() <= 0
                    || seg.gauge.phase_offset.num() < 0
                    || seg.gauge.phase_offset >= Rational::ONE
                {
                    errs.push(format!(
                        "Invalid gauge on overlay '{}' FrozenCurveSegment[{}]",
                        ov.id, s_idx
                    ));
                    seg_ok = false;
                }
                if let Some(ref m) = seg.gauge.meter
                    && (m.numerator < 1 || m.denominator < 1)
                {
                    errs.push(format!(
                        "Invalid meter on overlay '{}' FrozenCurveSegment[{}]",
                        ov.id, s_idx
                    ));
                }
                if !check_bounded_q(
                    seg.q_ref0,
                    || format!("overlay '{}'.curve.qRef0", ov.id),
                    &mut errs,
                ) {
                    seg_ok = false;
                }
                if !check_bounded_q(
                    seg.q_ref1,
                    || format!("overlay '{}'.curve.qRef1", ov.id),
                    &mut errs,
                ) {
                    seg_ok = false;
                }
                if !check_bounded_us(
                    seg.at_us0,
                    || format!("overlay '{}'.curve.atUs0", ov.id),
                    &mut errs,
                ) {
                    seg_ok = false;
                }
                if !check_bounded_us(
                    seg.at_us1,
                    || format!("overlay '{}'.curve.atUs1", ov.id),
                    &mut errs,
                ) {
                    seg_ok = false;
                }
                if seg.hold_us0 < 0
                    || seg.hold_us0 > JS_MAX_SAFE_INT
                    || !seg.m0.is_finite()
                    || !seg.m1.is_finite()
                {
                    errs.push(format!(
                        "overlay '{}' FrozenCurveSegment[{s_idx}] invalid holdUs0 or non-finite slope",
                        ov.id
                    ));
                    seg_ok = false;
                }
                let (c_lo, c_hi) = seg.clip_range_us;
                let clip_valid = 0 <= c_lo
                    && c_hi <= dur
                    && if seg.end_inclusive {
                        c_lo <= c_hi
                    } else {
                        c_lo < c_hi
                    };
                if !clip_valid {
                    errs.push(format!(
                        "overlay '{}' FrozenCurveSegment[{s_idx}] invalid clipRangeUs [{c_lo}, {c_hi}]",
                        ov.id
                    ));
                    seg_ok = false;
                }
                if seg_ok {
                    let anc0 = seg.at_us0.to_frac128() + Frac128::from_int(seg.hold_us0);
                    if seg.q_ref1 <= seg.q_ref0 || seg.at_us1.to_frac128() <= anc0 {
                        errs.push(format!(
                            "Non-monotone FrozenCurveSegment[{s_idx}] in overlay '{}'",
                            ov.id
                        ));
                        can_render = false;
                    } else {
                        let s_float = seg.gauge.scale.to_f64();
                        let dy = (seg.at_us1.to_frac128() - anc0).to_f64();
                        let dq = (seg.q_ref1.to_frac128() - seg.q_ref0.to_frac128()).to_f64();
                        let mean_p = (dy / dq) / s_float;
                        if !(mean_p >= (MIN_UNFOLDED_PERIOD_US - 10) as f64
                            && mean_p <= (MAX_UNFOLDED_PERIOD_US + 10) as f64)
                        {
                            errs.push(format!(
                                "overlay '{}' FrozenCurveSegment[{s_idx}] mean active period {mean_p:.1} us outside [{MIN_UNFOLDED_PERIOD_US}, {MAX_UNFOLDED_PERIOD_US}]",
                                ov.id
                            ));
                            can_render = false;
                        }
                        if seg.interp == InterpMode::Pchip {
                            let (min_d, max_d) = exact_hermite_deriv_bounds(dy, dq, seg.m0, seg.m1);
                            let min_eff = min_d / s_float;
                            let max_eff = max_d / s_float;
                            if min_eff < (MIN_UNFOLDED_PERIOD_US as f64 - 15.0)
                                || max_eff > (MAX_UNFOLDED_PERIOD_US as f64 + 15.0)
                            {
                                errs.push(format!(
                                    "overlay '{}' FrozenCurveSegment[{s_idx}] PCHIP instantaneous period [{min_eff:.1}, {max_eff:.1}] us outside [{MIN_UNFOLDED_PERIOD_US}, {MAX_UNFOLDED_PERIOD_US}]",
                                    ov.id
                                ));
                                can_render = false;
                            }
                        }
                    }
                } else {
                    can_render = false;
                }
            }
        }
        if let Some(ref fm) = ov.frozen_micro
            && (fm.windows.is_empty() || fm.windows.iter().any(|w| w.is_empty()))
        {
            errs.push(format!("overlay '{}'.frozenMicro has empty windows", ov.id));
        }
    }

    let min_swing = Rational::new_raw(9, 20).expect("9/20 valid");
    let max_swing = Rational::new_raw(4, 5).expect("4/5 valid");
    let check_swing_spec = |sw: &SwingSpec, lbl: &str, errs: &mut Vec<String>| {
        check_bounded_q(sw.ratio, || format!("{lbl}.ratio"), errs);
        if sw.grid_div < 1
            || sw.grid_div > MAX_L2_DIVISIONS
            || sw.ratio < min_swing
            || sw.ratio > max_swing
        {
            errs.push(format!("{lbl} invalid swing {sw:?}"));
        }
    };

    let has_sources = !doc.base_l2.sources.is_empty();
    for (sid, src) in &doc.base_l2.sources {
        if sid.is_empty() || sid != &src.id {
            errs.push(format!("sources key '{sid}' empty or != id '{}'", src.id));
        }
        for &ex_us in &src.anchor_exemplars_us {
            if !(0 <= ex_us && ex_us <= dur) {
                errs.push(format!(
                    "source '{sid}' anchorExemplar {ex_us} out of [0, {dur}]"
                ));
            }
        }
    }
    let check_emitter_attr = |lbl: &str,
                              sid: Option<&str>,
                              layer: Option<VoiceLayer>,
                              pol: SwingPolicy,
                              errs: &mut Vec<String>| {
        if let Some(s) = sid {
            if let Some(src) = doc.base_l2.sources.get(s) {
                if let Some(l) = layer
                    && !l.is_pulse()
                    && l != src.role_layer
                {
                    errs.push(format!(
                        "{lbl} explicit layer {l:?} contradicts source '{s}' roleLayer {:?}",
                        src.role_layer
                    ));
                }
            } else {
                errs.push(format!("{lbl} references missing soundId '{s}'"));
            }
        } else if has_sources && layer.is_some_and(|l| !l.is_pulse()) {
            errs.push(format!(
                "unattributed {lbl} in source-attributed mode must use default pulse layer"
            ));
        }
        if let SwingPolicy::Override(ref sw) = pol {
            check_swing_spec(sw, &format!("{lbl}.swingPolicy"), errs);
        }
    };
    for ov in &doc.overlays {
        if let Some(ref fm) = ov.frozen_micro {
            for (i, ev) in fm.events.iter().enumerate() {
                check_emitter_attr(
                    &format!("overlay '{}'.frozenMicro.events[{i}]", ov.id),
                    ev.sound_id.as_deref(),
                    None,
                    ev.swing_policy,
                    &mut errs,
                );
            }
            for (i, b) in fm.badges.iter().enumerate() {
                check_emitter_attr(
                    &format!("overlay '{}'.frozenMicro.badges[{i}]", ov.id),
                    b.sound_id.as_deref(),
                    None,
                    SwingPolicy::Inherit,
                    &mut errs,
                );
            }
        }
    }

    let mut seen_tf_ids: HashSet<String> = HashSet::new();
    for (idx, tf) in doc.base_l2.time_fields.iter().enumerate() {
        if tf.id.is_empty() || !seen_tf_ids.insert(tf.id.clone()) {
            errs.push(format!(
                "timeFields[{idx}] duplicate or empty id '{}'",
                tf.id
            ));
        }
        if !valid_ep_ids.contains(&tf.epoch_id) {
            errs.push(format!(
                "timeField '{}' references missing epochId '{}'",
                tf.id, tf.epoch_id
            ));
        }
        check_bounded_q(
            tf.q_start,
            || format!("timeField '{}'.qStart", tf.id),
            &mut errs,
        );
        check_bounded_q(
            tf.q_end,
            || format!("timeField '{}'.qEnd", tf.id),
            &mut errs,
        );
        check_bounded_q(
            tf.q_origin,
            || format!("timeField '{}'.qOrigin", tf.id),
            &mut errs,
        );
        if tf.q_start >= tf.q_end {
            errs.push(format!("timeField '{}' requires qStart < qEnd", tf.id));
        }
        if has_sources && !tf.divisions.is_empty() {
            errs.push(format!(
                "timeField '{}' must have empty divisions in source-attributed mode (CNF-7)",
                tf.id
            ));
        }
        if tf
            .divisions
            .iter()
            .any(|&d| !(1..=MAX_L2_DIVISIONS).contains(&d))
        {
            errs.push(format!(
                "timeField '{}' invalid divisions {:?} (must be in 1..={MAX_L2_DIVISIONS})",
                tf.id, tf.divisions
            ));
            can_render = false;
        }
        if let Some(ref sw) = tf.swing {
            check_swing_spec(sw, &format!("timeField '{}'.swing", tf.id), &mut errs);
        }
        for st in &tf.span_tuplets {
            if has_sources && st.emit_ticks {
                errs.push(format!(
                    "timeField '{}' spanTuplet must have emitTicks=false in source-attributed mode (CNF-7)",
                    tf.id
                ));
            }
            check_bounded_q(
                st.span_beats,
                || format!("timeField '{}'.spanTuplet.spanBeats", tf.id),
                &mut errs,
            );
            if st.span_beats.num() <= 0 || !(2..=MAX_L2_DIVISIONS).contains(&st.count) {
                errs.push(format!(
                    "timeField '{}' invalid spanTuplet {st:?} (count must be in 2..={MAX_L2_DIVISIONS})",
                    tf.id
                ));
                can_render = false;
            }
        }
    }

    for (mid, md) in &doc.base_l2.motifs {
        if mid.is_empty() || mid != &md.id {
            errs.push(format!("motif key '{mid}' does not match id '{}'", md.id));
        }
        check_bounded_q(md.length_q, || format!("motif '{mid}'.lengthQ"), &mut errs);
        check_bounded_q(md.lead_in_q, || format!("motif '{mid}'.leadInQ"), &mut errs);
        if md.length_q.num() <= 0 || md.lead_in_q.num() > 0 {
            errs.push(format!(
                "motif '{mid}' invalid lengthQ={} or leadInQ={}",
                md.length_q, md.lead_in_q
            ));
            can_render = false;
        }
        for (e_idx, me) in md.events.iter().enumerate() {
            check_bounded_q(
                me.dq,
                || format!("motif '{mid}'.events[{e_idx}].dq"),
                &mut errs,
            );
            if let Some(rdq) = me.resolves_dq {
                check_bounded_q(
                    rdq,
                    || format!("motif '{mid}'.events[{e_idx}].resolvesDq"),
                    &mut errs,
                );
            }
            if me.articulation == Articulation::Mute {
                errs.push(format!(
                    "motif '{mid}'.events[{e_idx}] articulation 'mute' is valid on SparseRhythmEvent only"
                ));
            }
            if me.offset_us.unsigned_abs() > (MAX_EVENT_OFFSET_US as u64) {
                errs.push(format!(
                    "motif '{mid}'.events[{e_idx}].offsetUs={} exceeds +-{MAX_EVENT_OFFSET_US} us",
                    me.offset_us
                ));
            }
            if let Some(w) = me.weight
                && (!w.is_finite() || !(w > 0.0 && w <= 1.5))
            {
                errs.push(format!(
                    "motif '{mid}'.events[{e_idx}].weight={w} outside (0, 1.5]"
                ));
            }
        }
    }

    let mut seen_inst_ids: HashSet<String> = HashSet::new();
    for (idx, inst) in doc.base_l2.instances.iter().enumerate() {
        if inst.id.is_empty() || !seen_inst_ids.insert(inst.id.clone()) {
            errs.push(format!(
                "instances[{idx}] duplicate or empty id '{}'",
                inst.id
            ));
        }
        if !valid_ep_ids.contains(&inst.epoch_id) {
            errs.push(format!(
                "instance '{}' references missing epochId '{}'",
                inst.id, inst.epoch_id
            ));
        }
        if !doc.base_l2.motifs.contains_key(&inst.motif_id) {
            errs.push(format!(
                "instance '{}' references missing motifId '{}'",
                inst.id, inst.motif_id
            ));
        }
        if inst.q_start >= inst.q_end {
            errs.push(format!("instance '{}' invalid [qStart, qEnd)", inst.id));
        }
        check_bounded_q(
            inst.q_start,
            || format!("instance '{}'.qStart", inst.id),
            &mut errs,
        );
        check_bounded_q(
            inst.q_end,
            || format!("instance '{}'.qEnd", inst.id),
            &mut errs,
        );
        check_bounded_q(
            inst.q_origin,
            || format!("instance '{}'.qOrigin", inst.id),
            &mut errs,
        );
        check_emitter_attr(
            &format!("instance '{}'", inst.id),
            inst.sound_id.as_deref(),
            Some(inst.layer),
            inst.swing_policy,
            &mut errs,
        );
    }

    let mut seen_sp_ids: HashSet<String> = HashSet::new();
    for (idx, sev) in doc.base_l2.sparse_events.iter().enumerate() {
        if sev.id.is_empty() || !seen_sp_ids.insert(sev.id.clone()) {
            errs.push(format!(
                "sparseEvents[{idx}] duplicate or empty id '{}'",
                sev.id
            ));
        }
        if !valid_ep_ids.contains(&sev.epoch_id) {
            errs.push(format!(
                "sparseEvent '{}' references missing epochId '{}'",
                sev.id, sev.epoch_id
            ));
        }
        if let Some(ref re) = sev.resolves_epoch_id
            && !valid_ep_ids.contains(re)
        {
            errs.push(format!(
                "sparseEvent '{}' references missing resolvesEpochId '{re}'",
                sev.id
            ));
        }
        check_bounded_q(sev.q, || format!("sparseEvent '{}'.q", sev.id), &mut errs);
        if let Some(rbq) = sev.resolves_beat_q {
            check_bounded_q(
                rbq,
                || format!("sparseEvent '{}'.resolvesBeatQ", sev.id),
                &mut errs,
            );
        }
        if sev.offset_us.unsigned_abs() > (MAX_EVENT_OFFSET_US as u64) {
            errs.push(format!(
                "sparseEvent '{}'.offsetUs={} exceeds +-{MAX_EVENT_OFFSET_US} us",
                sev.id, sev.offset_us
            ));
        }
        if let Some(w) = sev.weight
            && (!w.is_finite() || !(w > 0.0 && w <= 1.5))
        {
            errs.push(format!(
                "sparseEvent '{}'.weight={w} outside (0, 1.5]",
                sev.id
            ));
        }
        check_emitter_attr(
            &format!("sparseEvent '{}'", sev.id),
            sev.sound_id.as_deref(),
            Some(sev.layer),
            sev.swing_policy,
            &mut errs,
        );
    }

    for fp in &doc.point_locks.free_pins {
        if !(0 <= fp.at_us && fp.at_us <= dur) {
            errs.push(format!(
                "FreePin '{}' atUs={} out of [0, {dur}]",
                fp.beat_id, fp.at_us
            ));
        }
    }
    for cs in &doc.point_locks.cue_snaps {
        if !(0 <= cs.at_us && cs.at_us <= dur) {
            errs.push(format!(
                "CueSnap '{}' atUs={} out of [0, {dur}]",
                cs.beat_id, cs.at_us
            ));
        }
    }
    for ub in &doc.point_locks.unbeats {
        if !(0 <= ub.at_us && ub.at_us <= dur)
            || ub.hard_radius_us < 0
            || ub.hard_radius_us > JS_MAX_SAFE_INT
        {
            errs.push(format!(
                "Unbeat '{}' invalid atUs={} or hardRadiusUs={}",
                ub.unbeat_id, ub.at_us, ub.hard_radius_us
            ));
        }
    }

    if !can_render {
        return Err(errs);
    }

    let rend = render_unchecked(doc);
    for b in &rend.beats {
        if !(0 <= b.at_us && b.at_us <= dur) {
            errs.push(format!(
                "Rendered beat at {} us outside [0, {dur}]",
                b.at_us
            ));
        }
    }
    for ev in &rend.rhythm_events {
        if !(0 <= ev.at_us && ev.at_us <= dur) {
            errs.push(format!(
                "Rendered event '{}' at {} us outside [0, {dur}]",
                ev.source_id, ev.at_us
            ));
        }
    }

    for pair in rend.beats.windows(2) {
        let a = &pair[0];
        let b = &pair[1];
        let gap = i128::from(b.at_us) - i128::from(a.at_us) - i128::from(a.hold_us);
        if b.at_us <= a.at_us || gap <= 0 {
            errs.push(format!(
                "Non-positive beat spacing {}..{}",
                a.at_us, b.at_us
            ));
        } else if gap < i128::from(MIN_CROSS_KEEP_BEAT_SPACING_US) {
            errs.push(format!(
                "Beat spacing {gap} us between {} and {} below minimum {MIN_CROSS_KEEP_BEAT_SPACING_US} us",
                a.at_us, b.at_us
            ));
        }
        if !a.is_standalone
            && !b.is_standalone
            && a.epoch_id == b.epoch_id
            && a.q.checked_add(1) == Some(b.q)
            && !(i128::from(MIN_UNFOLDED_PERIOD_US - 15)..=i128::from(MAX_UNFOLDED_PERIOD_US + 15))
                .contains(&gap)
        {
            errs.push(format!(
                "pulse_epoch '{}' per-beat active period {gap} us outside [{MIN_UNFOLDED_PERIOD_US}, {MAX_UNFOLDED_PERIOD_US}]",
                a.epoch_id
            ));
        }
    }

    let beat_times: HashSet<i64> = rend.beats.iter().map(|b| b.at_us).collect();
    for fp in &doc.point_locks.free_pins {
        if !beat_times.contains(&fp.at_us) {
            errs.push(format!("Missing pin {}", fp.beat_id));
        }
    }
    for cs in &doc.point_locks.cue_snaps {
        if !beat_times.contains(&cs.at_us) {
            errs.push(format!("Missing pin {}", cs.beat_id));
        }
    }
    for ub in &doc.point_locks.unbeats {
        if ub.hard_radius_us > 0 {
            for b in &rend.beats {
                if (i128::from(b.at_us) - i128::from(ub.at_us)).abs()
                    < i128::from(ub.hard_radius_us)
                {
                    errs.push(format!("Unbeat {} violated", ub.unbeat_id));
                }
            }
        }
    }

    if errs.is_empty() { Ok(rend) } else { Err(errs) }
}

pub fn check_invariants(
    before: &RhythmGrammarV2,
    after: &RhythmGrammarV2,
    check_shift_us: Option<i64>,
) -> InvariantReport {
    let mut violations = Vec::new();
    let ar = match validate_and_render(after) {
        Ok(r) => r,
        Err(val_errs) => {
            violations.push(InvariantViolation {
                kind: "validation_errors".to_string(),
                keep_id: None,
                errors: val_errs,
            });
            render_unchecked(after)
        }
    };
    let br = render_unchecked(before);

    for ov in &before.overlays {
        if let Some(ref fb) = ov.frozen_beats {
            let wins = &fb.windows;
            let b_before: Vec<_> = br
                .beats
                .iter()
                .filter(|b| wins.iter().any(|w| w.contains(b.at_us)))
                .map(|b| (b.at_us, b.hold_us, b.downbeat))
                .collect();
            let b_after: Vec<_> = ar
                .beats
                .iter()
                .filter(|b| wins.iter().any(|w| w.contains(b.at_us)))
                .map(|b| (b.at_us, b.hold_us, b.downbeat))
                .collect();
            if b_before != b_after {
                violations.push(InvariantViolation {
                    kind: "keep_beats_violation".to_string(),
                    keep_id: Some(ov.id.clone()),
                    errors: Vec::new(),
                });
            }
            let brk_before = merge_ranges(&intersect_windows_half_open(&br.break_ranges_us, wins));
            let brk_after = merge_ranges(&intersect_windows_half_open(&ar.break_ranges_us, wins));
            if brk_before != brk_after {
                violations.push(InvariantViolation {
                    kind: "keep_breaks_violation".to_string(),
                    keep_id: Some(ov.id.clone()),
                    errors: Vec::new(),
                });
            }
        }
        if let Some(ref fm) = ov.frozen_micro {
            let wins = &fm.windows;
            let m_before: Vec<_> = br
                .rhythm_events
                .iter()
                .filter(|e| wins.iter().any(|w| w.contains(e.at_us)))
                .map(|e| {
                    (
                        e.at_us,
                        e.layer,
                        e.sound_id.as_deref(),
                        &e.kind,
                        e.salience,
                        e.articulation,
                        e.weight.to_bits(),
                    )
                })
                .collect();
            let m_after: Vec<_> = ar
                .rhythm_events
                .iter()
                .filter(|e| wins.iter().any(|w| w.contains(e.at_us)))
                .map(|e| {
                    (
                        e.at_us,
                        e.layer,
                        e.sound_id.as_deref(),
                        &e.kind,
                        e.salience,
                        e.articulation,
                        e.weight.to_bits(),
                    )
                })
                .collect();
            if m_before != m_after {
                violations.push(InvariantViolation {
                    kind: "keep_micro_violation".to_string(),
                    keep_id: Some(ov.id.clone()),
                    errors: Vec::new(),
                });
            }
        }
    }

    if let Some(delta) = check_shift_us {
        let sr = render_unchecked(&shift_ir(after, delta));
        let beats_shifted: Vec<_> = sr
            .beats
            .iter()
            .map(|b| {
                (
                    b.at_us.saturating_sub(delta),
                    b.hold_us,
                    b.downbeat,
                    b.realization,
                )
            })
            .collect();
        let beats_orig: Vec<_> = ar
            .beats
            .iter()
            .map(|b| (b.at_us, b.hold_us, b.downbeat, b.realization))
            .collect();
        if beats_shifted != beats_orig {
            violations.push(InvariantViolation {
                kind: "p8_shift_beat_drift".to_string(),
                keep_id: None,
                errors: Vec::new(),
            });
        }
        let brk_shifted: Vec<_> = sr
            .break_ranges_us
            .iter()
            .map(|&(a, b)| (a.saturating_sub(delta), b.saturating_sub(delta)))
            .collect();
        if brk_shifted != ar.break_ranges_us {
            violations.push(InvariantViolation {
                kind: "p8_shift_break_drift".to_string(),
                keep_id: None,
                errors: Vec::new(),
            });
        }
        let ev_shifted: Vec<_> = sr
            .rhythm_events
            .iter()
            .map(|e| {
                (
                    e.at_us.saturating_sub(delta),
                    &e.kind,
                    e.layer,
                    e.sound_id.as_deref(),
                    e.salience,
                    e.articulation,
                )
            })
            .collect();
        let ev_orig: Vec<_> = ar
            .rhythm_events
            .iter()
            .map(|e| {
                (
                    e.at_us,
                    &e.kind,
                    e.layer,
                    e.sound_id.as_deref(),
                    e.salience,
                    e.articulation,
                )
            })
            .collect();
        if ev_shifted != ev_orig {
            violations.push(InvariantViolation {
                kind: "p8_shift_micro_drift".to_string(),
                keep_id: None,
                errors: Vec::new(),
            });
        }
    }

    InvariantReport {
        ok: violations.is_empty(),
        violations,
    }
}

/// Rest-invariant 16-hex SHA-256 canonical signature (`F09` / `F11` / `P13`).
/// Strictly preserves the exact v2 5-tuple payload whenever `sources` is empty and no event
/// carries `sound_id`, switching to the 6-tuple attributed payload only when sound attribution exists.
pub fn canonical_signature(doc: &RhythmGrammarV2, scope_us: Option<(i64, i64)>) -> String {
    #[derive(Serialize)]
    struct Payload<E> {
        b: Vec<(i64, Option<bool>, Realization)>,
        e: Vec<E>,
    }

    let r = render_unchecked(doc);
    let (lo, hi) = scope_us.unwrap_or((0, doc.duration_us));
    let b: Vec<_> = r
        .beats
        .iter()
        .filter(|x| lo <= x.at_us && x.at_us <= hi)
        .map(|x| (x.at_us, x.downbeat, x.realization))
        .collect();
    let active_evs: Vec<_> = r
        .rhythm_events
        .iter()
        .filter(|x| {
            lo <= x.at_us
                && x.at_us <= hi
                && !matches!(x.articulation, Articulation::Rest | Articulation::Mute)
        })
        .collect();
    let has_sound_id = !doc.base_l2.sources.is_empty()
        || doc.base_l2.instances.iter().any(|i| i.sound_id.is_some())
        || doc
            .base_l2
            .sparse_events
            .iter()
            .any(|s| s.sound_id.is_some())
        || r.rhythm_events.iter().any(|x| x.sound_id.is_some());

    let json_bytes = if has_sound_id {
        let e = active_evs
            .iter()
            .map(|x| {
                (
                    x.at_us,
                    x.layer,
                    x.sound_id.as_deref(),
                    x.kind.as_str(),
                    x.salience,
                    x.articulation,
                )
            })
            .collect();
        serde_json::to_vec(&Payload { b, e }).expect("payload serializes")
    } else {
        let e = active_evs
            .iter()
            .map(|x| {
                (
                    x.at_us,
                    x.layer,
                    x.kind.as_str(),
                    x.salience,
                    x.articulation,
                )
            })
            .collect();
        serde_json::to_vec(&Payload { b, e }).expect("payload serializes")
    };
    sha256_hex16(&json_bytes)
}

/// L2 GT quality linter: flags `> 80%` integer-beat accent over-stamping & unpromoted virtual-downbeat pickups.
pub fn lint_gt_l2(doc: &RhythmGrammarV2) -> Vec<String> {
    let mut warnings = Vec::new();
    let rend = render_unchecked(doc);

    let accents: Vec<_> = rend
        .rhythm_events
        .iter()
        .filter(|e| {
            e.kind == "rhythm"
                && e.salience == Salience::Accent
                && matches!(e.articulation, Articulation::Hit | Articulation::Anticipate)
        })
        .collect();
    if !accents.is_empty() {
        let on_beat = accents.iter().filter(|e| e.q.is_integer()).count();
        let ratio = (on_beat as f64) / (accents.len() as f64);
        if ratio > 0.80 {
            warnings.push(format!(
                "On-beat accent over-stamping: {on_beat}/{} ({:.1}%) 'accent' hits land on integer beats (q mod 1 == 0) > 80% threshold; re-audition L2 for syncopated accents and virtual downbeats.",
                accents.len(),
                ratio * 100.0
            ));
        }
    }

    let virt_dbs: HashSet<(&str, i64)> = rend
        .beats
        .iter()
        .filter(|b| b.downbeat == Some(true) && b.realization == Realization::Virtual)
        .map(|b| (b.epoch_id.as_str(), b.q))
        .collect();
    if !virt_dbs.is_empty() {
        let half = Frac128::new(1, 2);
        let unpromoted_count = rend
            .rhythm_events
            .iter()
            .filter(|e| {
                if !(e.kind == "rhythm"
                    && e.salience == Salience::Ghost
                    && e.articulation == Articulation::Hit
                    && !e.q.is_integer())
                {
                    return false;
                }
                let q_ceil = e.q.ceil_i64();
                if !virt_dbs.contains(&(e.epoch_id.as_str(), q_ceil)) {
                    return false;
                }
                let dist = Frac128::from_int(q_ceil) - e.q.to_frac128();
                dist > Frac128::ZERO && dist <= half
            })
            .count();
        if unpromoted_count > 0 {
            warnings.push(format!(
                "Pre-beat ghost pickup(s) before virtual downbeat ({unpromoted_count} events): queue for L2 re-audition / promote to articulation='anticipate'."
            ));
        }
    }

    warnings
}
