// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

//! Monotone Fritsch-Carlson PCHIP evaluation (strictly FMA-free for cross-target `0 µs` parity),
//! analytical Hermite derivative bounds, power-of-2 binary swing warp, and time-to-q bounding.

use crate::rational::{Frac128, MAX_Q_DEN, Rational, floor_half_up_f64};
use crate::types::{
    EpochGauge, FrozenCurveSegment, InterpMode, PulseEpoch, SwingPolicy, SwingSpec, TimeFieldSpan,
};
use std::collections::HashMap;

fn edge_pchip_slope(h0: f64, h1: f64, d0: f64, d1: f64) -> f64 {
    let denom = h0 + h1;
    if denom == 0.0 {
        return 0.0;
    }
    let d = ((2.0 * h0 + h1) * d0 - h0 * d1) / denom;
    if d * d0 <= 0.0 {
        0.0
    } else if d.abs() > (3.0 * d0).abs() {
        3.0 * d0
    } else {
        d
    }
}

/// Fritsch-Carlson monotone piecewise cubic Hermite slopes (standard IEEE-754 `+ - * /`, no FMA).
pub fn pchip_slopes(xs: &[f64], ys: &[f64]) -> Vec<f64> {
    let n = xs.len();
    if n < 2 {
        return vec![0.0; n];
    }
    let h: Vec<f64> = (0..n - 1).map(|i| xs[i + 1] - xs[i]).collect();
    if h.iter().any(|&hi| hi <= 0.0 || !hi.is_finite()) {
        return vec![0.0; n];
    }
    let delta: Vec<f64> = (0..n - 1).map(|i| (ys[i + 1] - ys[i]) / h[i]).collect();
    if n == 2 {
        return vec![delta[0], delta[0]];
    }
    let mut m = vec![0.0; n];
    for i in 1..n - 1 {
        if delta[i - 1] * delta[i] > 0.0 {
            let w1 = 2.0 * h[i] + h[i - 1];
            let w2 = h[i] + 2.0 * h[i - 1];
            m[i] = (w1 + w2) / (w1 / delta[i - 1] + w2 / delta[i]);
        }
    }
    m[0] = edge_pchip_slope(h[0], h[1], delta[0], delta[1]);
    m[n - 1] = edge_pchip_slope(h[n - 2], h[n - 3], delta[n - 2], delta[n - 3]);
    m
}

fn eval_hermite_deriv(alpha: f64, dy: f64, dq: f64, m0: f64, m1: f64) -> f64 {
    let a2 = alpha * alpha;
    ((-6.0 * a2 + 6.0 * alpha) * dy) / dq
        + (3.0 * a2 - 4.0 * alpha + 1.0) * m0
        + (3.0 * a2 - 2.0 * alpha) * m1
}

/// Exact analytical `(min, max)` of cubic Hermite derivative `H'(u)` on `u in [0, 1]`.
pub fn exact_hermite_deriv_bounds(dy: f64, dq: f64, m0: f64, m1: f64) -> (f64, f64) {
    let delta = dy / dq;
    let mut min_v = m0.min(m1);
    let mut max_v = m0.max(m1);
    let a = 3.0 * (m0 + m1 - 2.0 * delta);
    if a.abs() > 1e-12 * delta.abs().max(1.0) {
        let u_star = (2.0 * m0 + m1 - 3.0 * delta) / a;
        if u_star > 0.0 && u_star < 1.0 {
            let val = eval_hermite_deriv(u_star, dy, dq, m0, m1);
            min_v = min_v.min(val);
            max_v = max_v.max(val);
        }
    }
    (min_v, max_v)
}

pub fn compute_epoch_segments(ep: &PulseEpoch) -> Vec<FrozenCurveSegment> {
    let kfs = &ep.keyframes;
    let n = kfs.len();
    if n < 2 {
        return Vec::new();
    }
    let mut pchip_params: HashMap<usize, (f64, f64)> = HashMap::new();
    let mut i = 0;
    while i < n - 1 {
        if kfs[i].interp_to_next != InterpMode::Pchip {
            i += 1;
            continue;
        }
        let mut run = vec![i];
        let mut j = i;
        while j < n - 1 && kfs[j].interp_to_next == InterpMode::Pchip {
            run.push(j + 1);
            if j + 1 >= n - 1
                || kfs[j + 1].hold_us > 0
                || kfs[j + 1].interp_to_next != InterpMode::Pchip
            {
                break;
            }
            j += 1;
        }
        let xs: Vec<f64> = run.iter().map(|&idx| kfs[idx].q_ref.to_f64()).collect();
        let mut ys = Vec::with_capacity(run.len());
        ys.push(0.0);
        for pos in 0..run.len() - 1 {
            let ka = &kfs[run[pos]];
            let kb = &kfs[run[pos + 1]];
            let seg_dy = (kb.at_us.to_frac128()
                - (ka.at_us.to_frac128() + Frac128::from_int(ka.hold_us)))
            .to_f64();
            let prev = *ys.last().unwrap_or(&0.0);
            ys.push(prev + seg_dy);
        }
        let slopes = pchip_slopes(&xs, &ys);
        for pos in 0..run.len() - 1 {
            let k_idx = run[pos];
            let ka = &kfs[k_idx];
            let kb = &kfs[k_idx + 1];
            let dy = (kb.at_us.to_frac128()
                - (ka.at_us.to_frac128() + Frac128::from_int(ka.hold_us)))
            .to_f64();
            let dq = (kb.q_ref.to_frac128() - ka.q_ref.to_frac128()).to_f64();
            let sec = if dq > 0.0 { dy / dq } else { 0.0 };
            let mut m0 = slopes[pos].max(0.0).min(3.0 * sec);
            let mut m1 = slopes[pos + 1].max(0.0).min(3.0 * sec);
            if m0 == 0.0 {
                m0 = 0.0;
            }
            if m1 == 0.0 {
                m1 = 0.0;
            }
            pchip_params.insert(k_idx, (m0, m1));
        }
        i = *run.last().unwrap_or(&(i + 1));
    }

    (0..n - 1)
        .map(|k| {
            let (m0, m1) = pchip_params.get(&k).copied().unwrap_or((0.0, 0.0));
            FrozenCurveSegment {
                epoch_id: ep.id.clone(),
                gauge: ep.gauge.clone(),
                q_ref0: kfs[k].q_ref,
                q_ref1: kfs[k + 1].q_ref,
                at_us0: kfs[k].at_us,
                at_us1: kfs[k + 1].at_us,
                hold_us0: kfs[k].hold_us,
                interp: kfs[k].interp_to_next,
                m0,
                m1,
                clip_range_us: ep.range_us,
                end_inclusive: ep.end_inclusive,
            }
        })
        .collect()
}

/// Shift-invariant curve evaluation (`P8`): exact `Frac128` for linear, non-FMA `f64` for PCHIP.
pub fn eval_segment_us(seg: &FrozenCurveSegment, q_ref: Frac128) -> i64 {
    let q0 = seg.q_ref0.to_frac128();
    let q1 = seg.q_ref1.to_frac128();
    if q_ref <= q0 || q1 <= q0 {
        return seg.at_us0.floor_half_up();
    }
    if q_ref >= q1 {
        return seg.at_us1.floor_half_up();
    }
    let anc = seg.at_us0.to_frac128() + Frac128::from_int(seg.hold_us0);
    if seg.interp == InterpMode::Linear {
        let ratio = (q_ref - q0) / (q1 - q0);
        return (anc + ratio * (seg.at_us1.to_frac128() - anc)).floor_half_up();
    }
    let a_int = anc.floor_half_up();
    let a_frac = (anc - Frac128::from_int(a_int)).to_f64();
    let dy = (seg.at_us1.to_frac128() - anc).to_f64();
    let dq = (q1 - q0).to_f64();
    let a = (q_ref - q0).to_f64() / dq;
    let a2 = a * a;
    let a3 = a2 * a;
    let h_off =
        (-2.0 * a3 + 3.0 * a2) * dy + (a3 - 2.0 * a2 + a) * dq * seg.m0 + (a3 - a2) * dq * seg.m1;
    a_int + floor_half_up_f64(a_frac + h_off)
}

pub fn eval_epoch_segs_us(segs: &[FrozenCurveSegment], q_ref: Frac128) -> Option<i64> {
    let idx = segs.partition_point(|s| s.q_ref1.to_frac128() < q_ref);
    if let Some(s) = segs.get(idx)
        && s.q_ref0.to_frac128() <= q_ref
    {
        return Some(eval_segment_us(s, q_ref));
    }
    None
}

pub(crate) const fn is_pow2(d: i128) -> bool {
    d > 0 && (d & (d - 1)) == 0
}

/// Binary swing warp gated strictly to power-of-2 cell denominators (`F06` / `P09`).
pub fn swing_warp_frac(u: Frac128, swing: Option<&SwingSpec>) -> Frac128 {
    let Some(sw) = swing else {
        return u;
    };
    let half = Frac128::new(1, 2);
    let r = sw.ratio.to_frac128();
    if r == half || sw.grid_div < 1 {
        return u;
    }
    let g = Frac128::from_int(sw.grid_div);
    let gu = u * g;
    if !is_pow2(gu.den) {
        return u;
    }
    let cell_i = gu.floor_i64().max(0).min(sw.grid_div - 1);
    let cell = Frac128::from_int(cell_i);
    let v = (gu - cell).max(Frac128::ZERO).min(Frac128::ONE);
    let two = Frac128::from_int(2);
    let phi = if two * v <= Frac128::ONE {
        two * r * v
    } else {
        r + (Frac128::ONE - r) * (two * v - Frac128::ONE)
    };
    (cell + phi) / g
}

pub fn build_swing_index(
    time_fields: &[TimeFieldSpan],
) -> HashMap<String, Vec<(usize, TimeFieldSpan)>> {
    let mut sw_by_ep: HashMap<String, Vec<(usize, TimeFieldSpan)>> = HashMap::new();
    for (idx, tf) in time_fields.iter().enumerate() {
        if tf.swing.is_some() {
            sw_by_ep
                .entry(tf.epoch_id.clone())
                .or_default()
                .push((idx, tf.clone()));
        }
    }
    sw_by_ep
}

/// Narrowest-wins `TimeFieldSpan.swing` precedence (`F05` / `P08`), tie-breaking by latest index.
pub fn active_swing(
    sw_by_ep: &HashMap<String, Vec<(usize, TimeFieldSpan)>>,
    eid: &str,
    q: Rational,
) -> Option<SwingSpec> {
    let spans = sw_by_ep.get(eid)?;
    let mut best: Option<(Frac128, usize, SwingSpec)> = None;
    for (tf_idx, tf) in spans {
        if tf.q_start <= q && q < tf.q_end {
            let Some(sw) = tf.swing else {
                continue;
            };
            let width = tf.q_end.to_frac128() - tf.q_start.to_frac128();
            let replace = match best {
                None => true,
                Some((bw, bi, _)) => width < bw || (width == bw && *tf_idx > bi),
            };
            if replace {
                best = Some((width, *tf_idx, sw));
            }
        }
    }
    best.map(|(_, _, sw)| sw)
}

/// Resolves per-stream / per-event `SwingPolicy` against narrowest enclosing `TimeFieldSpan.swing`.
pub fn effective_swing(
    sw_by_ep: &HashMap<String, Vec<(usize, TimeFieldSpan)>>,
    eid: &str,
    q: Rational,
    policy: SwingPolicy,
) -> Option<SwingSpec> {
    match policy {
        SwingPolicy::Inherit => active_swing(sw_by_ep, eid, q),
        SwingPolicy::Straight => None,
        SwingPolicy::Override(spec) => Some(spec),
    }
}

/// Tight bounded rational `(q_floor, q_ceil)` bracketing `t_target` on `segs` with `gauge`.
pub fn time_to_q_bounds_on_segs(
    gauge: &EpochGauge,
    segs: &[FrozenCurveSegment],
    t_target: i64,
) -> (Rational, Rational) {
    if segs.is_empty() || gauge.scale.num() <= 0 {
        return (Rational::ZERO, Rational::ZERO);
    }
    let s_g = gauge.scale.to_frac128();
    let phi = gauge.phase_offset.to_frac128();
    let q_min_f = segs[0].q_ref0.to_frac128() * s_g + phi;
    let q_max_f = segs[segs.len() - 1].q_ref1.to_frac128() * s_g + phi;
    let q_min = Rational::from_frac_bounded(q_min_f).unwrap_or(Rational::ZERO);
    let q_max = Rational::from_frac_bounded(q_max_f).unwrap_or(Rational::ZERO);

    if t_target <= segs[0].at_us0.floor_half_up() {
        return (q_min, q_min);
    }
    if t_target >= segs[segs.len() - 1].at_us1.floor_half_up() {
        return (q_max, q_max);
    }

    let idx = segs.partition_point(|s| s.at_us1.floor_half_up() < t_target);
    if let Some(seg) = segs.get(idx) {
        let t0 = seg.at_us0.floor_half_up();
        let t1 = seg.at_us1.floor_half_up();
        if t0 <= t_target && t_target <= t1 {
            let q_lo_s =
                Rational::from_frac_bounded(seg.q_ref0.to_frac128() * s_g + phi).unwrap_or(q_min);
            let q_hi_s =
                Rational::from_frac_bounded(seg.q_ref1.to_frac128() * s_g + phi).unwrap_or(q_max);
            if t_target == t0 {
                return (q_lo_s, q_lo_s);
            }
            if t_target == t1 {
                return (q_hi_s, q_hi_s);
            }
            if seg.interp == InterpMode::Linear {
                let anc = seg.at_us0.to_frac128() + Frac128::from_int(seg.hold_us0);
                let dt_seg = seg.at_us1.to_frac128() - anc;
                let qr = if t_target <= anc.floor_half_up() || dt_seg <= Frac128::ZERO {
                    seg.q_ref0.to_frac128()
                } else {
                    seg.q_ref0.to_frac128()
                        + (Frac128::from_int(t_target) - anc) / dt_seg
                            * (seg.q_ref1.to_frac128() - seg.q_ref0.to_frac128())
                };
                let q_ex_f = qr * s_g + phi;
                if q_ex_f.den <= i128::from(MAX_Q_DEN)
                    && eval_segment_us(seg, qr) == t_target
                    && let Ok(q_ex) = Rational::from_frac_bounded(q_ex_f)
                {
                    return (q_ex, q_ex);
                }
            }
            let lo_i = q_min_f.floor_i64().max(q_lo_s.floor_i64());
            let hi_i = q_max_f.ceil_i64().min(q_hi_s.ceil_i64());
            let mut qf = q_lo_s;
            let mut qc = q_hi_s;
            let int_lo = lo_i.max(q_min.ceil_i64()).max(q_lo_s.ceil_i64());
            let int_hi = hi_i.min(q_max.floor_i64()).min(q_hi_s.floor_i64());
            if int_lo <= int_hi {
                if int_hi.saturating_sub(int_lo) <= 512 {
                    for qi in int_lo..=int_hi {
                        let q_cand = Rational::from_int(qi);
                        let qr = (q_cand.to_frac128() - phi) / s_g;
                        if let Some(tc) = eval_epoch_segs_us(segs, qr) {
                            if tc <= t_target && q_cand >= qf {
                                qf = q_cand;
                            }
                            if tc >= t_target && q_cand <= qc {
                                qc = q_cand;
                            }
                        }
                    }
                } else {
                    let (mut l, mut r) = (int_lo, int_hi);
                    while l <= r {
                        let mid = l + (r - l) / 2;
                        let qr = (Frac128::from_int(mid) - phi) / s_g;
                        if let Some(tc) = eval_epoch_segs_us(segs, qr) {
                            if tc <= t_target {
                                qf = Rational::from_int(mid).max(qf);
                                let Some(nl) = mid.checked_add(1) else {
                                    break;
                                };
                                l = nl;
                            } else {
                                let Some(nr) = mid.checked_sub(1) else {
                                    break;
                                };
                                r = nr;
                            }
                        } else {
                            break;
                        }
                    }
                    let (mut l, mut r) = (int_lo, int_hi);
                    while l <= r {
                        let mid = l + (r - l) / 2;
                        let qr = (Frac128::from_int(mid) - phi) / s_g;
                        if let Some(tc) = eval_epoch_segs_us(segs, qr) {
                            if tc >= t_target {
                                qc = Rational::from_int(mid).min(qc);
                                let Some(nr) = mid.checked_sub(1) else {
                                    break;
                                };
                                r = nr;
                            } else {
                                let Some(nl) = mid.checked_add(1) else {
                                    break;
                                };
                                l = nl;
                            }
                        } else {
                            break;
                        }
                    }
                }
            }
            return (qf.min(qc), qf.max(qc));
        }
    }
    (q_min, q_max)
}

/// R02(b): Compute active `(q_active_min, q_active_max)` of `ep` from `ep.range_us` rather than
/// exterior PCHIP stencil keyframes `keyframes[0/-1].q_ref`.
pub fn active_epoch_q_bounds(ep: &PulseEpoch, segs: &[FrozenCurveSegment]) -> (Rational, Rational) {
    let q_min = time_to_q_bounds_on_segs(&ep.gauge, segs, ep.range_us.0).1;
    let q_max = time_to_q_bounds_on_segs(&ep.gauge, segs, ep.range_us.1).1;
    (q_min, q_max)
}
