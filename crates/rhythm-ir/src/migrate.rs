// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

//! Lossless `rhythm-grammar-ir.v1 -> rhythm-grammar-ir.v2` converter (`migrate_v1_to_v2`).

use crate::rational::{DEFAULT_SR, ExactUs, Frac128, MAX_Q_DEN, Rational};
use crate::types::{
    Articulation, BaseL2, BeatKeyframe, BeatObservationMask, BreakSpan, EpochGauge, IR_V2_VERSION,
    InterpMode, Junction, MeterSpec, MotifDef, MotifEvent, MotifInstance, PointLocks, PulseEpoch,
    Regime, RhythmGrammarV2, Salience, SpanTupletSpec, StandaloneBeat, SwingPolicy, SwingSpec,
    TimeFieldSpan, TimelineElement, VoiceLayer,
};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};

fn parse_i64(v: &Value, ctx: &str) -> Result<i64, String> {
    if let Some(n) = v.as_i64() {
        return Ok(n);
    }
    if let Some(f) = v.as_f64()
        && f.is_finite()
        && f.fract() == 0.0
        && f >= (i64::MIN as f64)
        && f < (i64::MAX as f64)
    {
        return Ok(f as i64);
    }
    Err(format!("Expected integer at {ctx}, got {v}"))
}

fn parse_q_frac(v: &Value, ctx: &str) -> Result<Rational, String> {
    if let Some(n) = v.as_i64() {
        return Ok(Rational::from_int(n));
    }
    if let Some(f) = v.as_f64() {
        return Rational::from_f64_bounded(f);
    }
    if let Some(obj) = v.as_object() {
        let num = parse_i64(
            obj.get("num")
                .ok_or_else(|| format!("Missing num at {ctx}"))?,
            ctx,
        )?;
        let den = parse_i64(
            obj.get("den")
                .ok_or_else(|| format!("Missing den at {ctx}"))?,
            ctx,
        )?;
        return Rational::new(num, den);
    }
    if let Some(arr) = v.as_array()
        && arr.len() == 2
    {
        let num = parse_i64(&arr[0], ctx)?;
        let den = parse_i64(&arr[1], ctx)?;
        return Rational::new(num, den);
    }
    Err(format!("Cannot parse Rational at {ctx}: {v}"))
}

fn parse_kf_exact_us(kf: &Value) -> Result<ExactUs, String> {
    let at_us = parse_i64(
        kf.get("atUs")
            .ok_or_else(|| "Missing kf.atUs".to_string())?,
        "kf.atUs",
    )?;
    let sub_off = kf.get("subUsOffset").and_then(Value::as_f64).unwrap_or(0.0);
    let sub_exact = ExactUs::from_f64_bounded(sub_off)?;
    ExactUs::from_frac_bounded(Frac128::from_int(at_us) + sub_exact.to_frac128())
}

fn parse_regime(s: Option<&str>) -> Regime {
    match s {
        Some("free") => Regime::Free,
        _ => Regime::Auto,
    }
}

fn parse_junction(s: Option<&str>) -> Junction {
    match s {
        Some("continuous") => Junction::Continuous,
        Some("phase_reset") => Junction::PhaseReset,
        Some("post_break") => Junction::PostBreak,
        Some("metric_shift") => Junction::MetricShift,
        _ => Junction::SongStart,
    }
}

pub fn migrate_v1_value_to_v2(v1: &Value, factor_motifs: bool) -> Result<RhythmGrammarV2, String> {
    let duration_us = parse_i64(
        v1.get("durationUs")
            .ok_or_else(|| "Missing durationUs".to_string())?,
        "durationUs",
    )?;
    let sample_rate_hz = v1
        .get("sampleRateHz")
        .map(|v| parse_i64(v, "sampleRateHz"))
        .transpose()?
        .unwrap_or(DEFAULT_SR);

    let empty_map = serde_json::Map::new();
    let gauges = v1
        .get("l0Gauges")
        .and_then(Value::as_object)
        .unwrap_or(&empty_map);
    let empty_vec = Vec::new();
    let tl_v1 = v1
        .get("l1Timeline")
        .and_then(Value::as_array)
        .unwrap_or(&empty_vec);
    let obs_v1 = v1
        .get("l3ObservationMasks")
        .and_then(Value::as_array)
        .unwrap_or(&empty_vec);

    let mut obs_map: HashMap<(String, i64), f64> = HashMap::new();
    let mut observation_masks: Vec<BeatObservationMask> = Vec::with_capacity(obs_v1.len());
    for m in obs_v1 {
        let eid = m
            .get("epochId")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing mask.epochId".to_string())?
            .to_string();
        let q = parse_i64(
            m.get("q").ok_or_else(|| "Missing mask.q".to_string())?,
            "mask.q",
        )?;
        let pa = m.get("pAnchored").and_then(Value::as_f64).unwrap_or(1.0);
        let dom = m
            .get("dominantChannel")
            .and_then(Value::as_str)
            .unwrap_or("transient_sharp")
            .to_string();
        obs_map.insert((eid.clone(), q), pa);
        observation_masks.push(BeatObservationMask {
            epoch_id: eid,
            q,
            p_anchored: pa,
            dominant_channel: dom,
        });
    }

    let mut base_tl: Vec<TimelineElement> = Vec::with_capacity(tl_v1.len());
    for (idx, el) in tl_v1.iter().enumerate() {
        let kind = el
            .get("kind")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("Missing l1Timeline[{idx}].kind"))?;
        let id = el
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("Missing l1Timeline[{idx}].id"))?
            .to_string();

        match kind {
            "break_span" => {
                let rng = el
                    .get("rangeUs")
                    .and_then(Value::as_array)
                    .ok_or_else(|| format!("Missing break_span '{id}'.rangeUs"))?;
                if rng.len() != 2 {
                    return Err(format!(
                        "break_span '{id}'.rangeUs must have length 2, got {}",
                        rng.len()
                    ));
                }
                let lo = parse_i64(&rng[0], "rangeUs[0]")?;
                let hi = parse_i64(&rng[1], "rangeUs[1]")?;
                base_tl.push(TimelineElement::BreakSpan(BreakSpan {
                    id,
                    range_us: (lo, hi),
                }));
            }
            "standalone_beat" => {
                let at_us = parse_i64(
                    el.get("atUs")
                        .ok_or_else(|| format!("Missing standalone_beat '{id}'.atUs"))?,
                    "atUs",
                )?;
                let hold_us = el
                    .get("holdUs")
                    .map(|v| parse_i64(v, "holdUs"))
                    .transpose()?
                    .unwrap_or(0);
                let downbeat = el.get("downbeat").and_then(Value::as_bool);
                base_tl.push(TimelineElement::StandaloneBeat(StandaloneBeat {
                    id,
                    at_us,
                    hold_us,
                    downbeat,
                }));
            }
            "pulse_epoch" => {
                let gr = gauges.get(&id);
                let s_num = gr
                    .and_then(|g| g.get("scaleNum"))
                    .map(|v| parse_i64(v, "scaleNum"))
                    .transpose()?
                    .unwrap_or(1);
                let s_den = gr
                    .and_then(|g| g.get("scaleDen"))
                    .map(|v| parse_i64(v, "scaleDen"))
                    .transpose()?
                    .unwrap_or(1);
                let scale = Rational::new(s_num, s_den)?;
                if scale.num() <= 0 {
                    return Err(format!("pulse_epoch '{id}' scale must be > 0, got {scale}"));
                }
                let phi = match gr.and_then(|g| g.get("phaseOffset")) {
                    Some(pv) if !pv.is_null() => parse_q_frac(pv, "phaseOffset")?,
                    _ => Rational::ZERO,
                };
                let meter = match gr.and_then(|g| g.get("meter")) {
                    Some(mv) if !mv.is_null() => Some(MeterSpec {
                        numerator: parse_i64(
                            mv.get("numerator")
                                .ok_or_else(|| "Missing meter.numerator".to_string())?,
                            "meter.numerator",
                        )?,
                        denominator: parse_i64(
                            mv.get("denominator")
                                .ok_or_else(|| "Missing meter.denominator".to_string())?,
                            "meter.denominator",
                        )?,
                    }),
                    _ => None,
                };
                let downbeat_mod_q = match gr.and_then(|g| g.get("downbeatModQ")) {
                    Some(dv) if !dv.is_null() => Some(parse_i64(dv, "downbeatModQ")?),
                    _ => None,
                };
                let gauge = EpochGauge {
                    scale,
                    phase_offset: phi,
                    meter,
                    downbeat_mod_q,
                };

                let rng = el
                    .get("rangeUs")
                    .and_then(Value::as_array)
                    .ok_or_else(|| format!("Missing pulse_epoch '{id}'.rangeUs"))?;
                if rng.len() != 2 {
                    return Err(format!(
                        "pulse_epoch '{id}'.rangeUs must have length 2, got {}",
                        rng.len()
                    ));
                }
                let r_lo = parse_i64(&rng[0], "rangeUs[0]")?;
                let r_hi = parse_i64(&rng[1], "rangeUs[1]")?;

                let nxt = tl_v1.get(idx + 1);
                let next_cont = nxt.is_some_and(|n| {
                    n.get("kind").and_then(Value::as_str) == Some("pulse_epoch")
                        && n.get("junctionFromPrev").and_then(Value::as_str) == Some("continuous")
                        && n.get("rangeUs")
                            .and_then(Value::as_array)
                            .and_then(|a| a.first())
                            .and_then(Value::as_i64)
                            == Some(r_hi)
                });

                let kfs_raw = el
                    .get("keyframes")
                    .and_then(Value::as_array)
                    .ok_or_else(|| format!("Missing pulse_epoch '{id}'.keyframes"))?;
                let mut kfs: Vec<BeatKeyframe> = Vec::with_capacity(kfs_raw.len() + 1);
                for k in kfs_raw {
                    let q_ref = Rational::from_int(parse_i64(
                        k.get("qRef").ok_or_else(|| "Missing kf.qRef".to_string())?,
                        "kf.qRef",
                    )?);
                    let at_us = parse_kf_exact_us(k)?;
                    let hold_us = k
                        .get("holdUs")
                        .map(|v| parse_i64(v, "holdUs"))
                        .transpose()?
                        .unwrap_or(0);
                    let interp_to_next =
                        if k.get("interpToNext").and_then(Value::as_str) == Some("pchip") {
                            InterpMode::Pchip
                        } else {
                            InterpMode::Linear
                        };
                    let downbeat = k.get("downbeat").and_then(Value::as_bool);
                    kfs.push(BeatKeyframe {
                        q_ref,
                        at_us,
                        hold_us,
                        interp_to_next,
                        downbeat,
                    });
                }

                if kfs.is_empty() {
                    return Err(format!("pulse_epoch '{id}' has 0 keyframes"));
                }

                let mut end_inc = false;
                let last_idx = kfs.len() - 1;
                if kfs[last_idx].at_us.floor_half_up() < r_hi {
                    let ta =
                        kfs[last_idx].at_us.to_frac128() + Frac128::from_int(kfs[last_idx].hold_us);
                    let nx_t = if next_cont {
                        nxt.and_then(|n| n.get("keyframes"))
                            .and_then(Value::as_array)
                            .and_then(|a| a.first())
                            .map(parse_kf_exact_us)
                            .transpose()?
                    } else {
                        None
                    };

                    let s_f = scale.to_frac128();
                    let phi_f = phi.to_frac128();
                    if kfs.len() == 2
                        && kfs[0].interp_to_next == InterpMode::Linear
                        && kfs[last_idx].hold_us == 0
                    {
                        let anc0 = kfs[0].at_us.to_frac128() + Frac128::from_int(kfs[0].hold_us);
                        let dt_k = kfs[last_idx].at_us.to_frac128() - anc0;
                        let dq_k = kfs[last_idx].q_ref.to_frac128() - kfs[0].q_ref.to_frac128();
                        if dt_k <= Frac128::ZERO || dq_k <= Frac128::ZERO {
                            return Err(format!("pulse_epoch '{id}' has non-monotone keyframes"));
                        }
                        let pr = dt_k / dq_k;
                        let dqa_est = (((Frac128::from_int(r_hi) - ta) * s_f / pr).to_f64().ceil()
                            as i64)
                            .max(1);
                        let last_q_floor =
                            (kfs[last_idx].q_ref.to_frac128() * s_f + phi_f).floor_i64();
                        let qer_f = (Frac128::from_int(last_q_floor + dqa_est) - phi_f) / s_f;
                        let qer = Rational::from_frac_bounded(qer_f)?;
                        let end_us = ExactUs::from_frac_bounded(
                            anc0 + (qer.to_frac128() - kfs[0].q_ref.to_frac128()) * pr,
                        )?;
                        let k0 = kfs[0].clone();
                        kfs = vec![
                            k0,
                            BeatKeyframe {
                                q_ref: qer,
                                at_us: end_us,
                                hold_us: 0,
                                interp_to_next: InterpMode::Linear,
                                downbeat: None,
                            },
                        ];
                    } else {
                        let pt = match el.get("tailBeatSpanUs") {
                            Some(tv) if !tv.is_null() => {
                                let tbs = parse_i64(tv, "tailBeatSpanUs")?;
                                if tbs < 1 {
                                    return Err(format!(
                                        "pulse_epoch '{id}'.tailBeatSpanUs must be >= 1, got {tbs}"
                                    ));
                                }
                                Frac128::from_int(tbs)
                            }
                            _ => Frac128::from_int(500_000),
                        };
                        let n_tail = (((Frac128::from_int(r_hi) - ta) * s_f / pt)
                            .to_f64()
                            .round_ties_even() as i64)
                            .max(1);
                        let dqr_f = Frac128::from_int(n_tail) / s_f;
                        kfs[last_idx].interp_to_next = InterpMode::Linear;
                        let new_q_ref =
                            Rational::from_frac_bounded(kfs[last_idx].q_ref.to_frac128() + dqr_f)?;
                        let target_t = match nx_t {
                            Some(nt) if nt.to_frac128() > ta => nt.to_frac128(),
                            _ => Frac128::from_int(r_hi).max(ta + dqr_f * pt),
                        };
                        let end_us = ExactUs::from_frac_bounded(target_t)?;
                        kfs.push(BeatKeyframe {
                            q_ref: new_q_ref,
                            at_us: end_us,
                            hold_us: 0,
                            interp_to_next: InterpMode::Linear,
                            downbeat: None,
                        });
                    }
                } else {
                    end_inc = !next_cont;
                }

                base_tl.push(TimelineElement::PulseEpoch(PulseEpoch {
                    id,
                    range_us: (r_lo, r_hi),
                    keyframes: kfs,
                    gauge,
                    end_inclusive: end_inc,
                    regime: parse_regime(el.get("regime").and_then(Value::as_str)),
                    junction_from_prev: parse_junction(
                        el.get("junctionFromPrev").and_then(Value::as_str),
                    ),
                }));
            }
            other => return Err(format!("Unknown v1 l1Timeline kind '{other}'")),
        }
    }

    let half_q = Rational::new_raw(1, 2).expect("1/2 valid");
    let mut sw_tfs: Vec<TimeFieldSpan> = Vec::new();
    let mut oth_tfs: Vec<TimeFieldSpan> = Vec::new();
    let mut motifs: BTreeMap<String, MotifDef> = BTreeMap::new();
    let mut sig_map: HashMap<String, String> = HashMap::new();
    let mut insts: Vec<MotifInstance> = Vec::new();

    let ms_v1 = v1
        .get("l2MicroSpans")
        .and_then(Value::as_array)
        .unwrap_or(&empty_vec);
    for ms in ms_v1 {
        let ms_id = ms
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing l2MicroSpan.id".to_string())?;
        let eid = ms
            .get("epochId")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("Missing l2MicroSpan '{ms_id}'.epochId"))?
            .to_string();
        let qs = parse_q_frac(
            ms.get("qStart")
                .ok_or_else(|| format!("Missing '{ms_id}'.qStart"))?,
            "qStart",
        )?;
        let qe = parse_q_frac(
            ms.get("qEnd")
                .ok_or_else(|| format!("Missing '{ms_id}'.qEnd"))?,
            "qEnd",
        )?;
        let grp = ms.get("grouping").filter(|v| !v.is_null());
        let swr = ms.get("swing").filter(|v| !v.is_null());

        let sw = if let Some(sv) = swr {
            let ratio_f = sv.get("ratio").and_then(Value::as_f64).unwrap_or(0.5);
            if (ratio_f - 0.5).abs() > 1e-4 {
                let grid_div = sv
                    .get("gridDiv")
                    .map(|v| parse_i64(v, "gridDiv"))
                    .transpose()?
                    .unwrap_or(1);
                Some(SwingSpec {
                    grid_div,
                    ratio: Rational::from_f64_bounded(ratio_f)?,
                })
            } else {
                None
            }
        } else {
            None
        };

        let mut tups: Vec<SpanTupletSpec> = Vec::new();
        if let Some(t_arr) = ms.get("spanTuplets").and_then(Value::as_array) {
            for t in t_arr {
                tups.push(SpanTupletSpec {
                    span_beats: parse_q_frac(
                        t.get("spanBeats")
                            .ok_or_else(|| "Missing spanTuplet.spanBeats".to_string())?,
                        "spanBeats",
                    )?,
                    count: parse_i64(
                        t.get("count")
                            .ok_or_else(|| "Missing spanTuplet.count".to_string())?,
                        "count",
                    )?,
                    emit_ticks: true,
                });
            }
        }

        let emit_sub = grp.is_none()
            || grp
                .and_then(|g| g.get("emitSubdivisions"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
        let divs: Vec<i64> = if emit_sub {
            ms.get("divisions")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| parse_i64(v, "division").ok())
                        .filter(|&d| d > 1)
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        if let Some(sw_spec) = sw {
            let merged = if let Some(last) = sw_tfs.last_mut() {
                if last.epoch_id == eid && last.swing == Some(sw_spec) && last.q_end >= qs {
                    last.q_end = last.q_end.max(qe);
                    true
                } else {
                    false
                }
            } else {
                false
            };
            if !merged {
                sw_tfs.push(TimeFieldSpan {
                    id: format!("tf_sw_{ms_id}"),
                    epoch_id: eid.clone(),
                    q_start: qs,
                    q_end: qe,
                    q_origin: qs,
                    divisions: Vec::new(),
                    swing: Some(sw_spec),
                    span_tuplets: Vec::new(),
                });
            }
        }

        if !divs.is_empty() || !tups.is_empty() {
            let has_binary_sub = divs.iter().any(|&d| d % 2 == 0);
            let overlaps_sw = sw_tfs
                .iter()
                .any(|x| x.epoch_id == eid && x.q_start < qe && x.q_end > qs);
            let fsw = if sw.is_none() && has_binary_sub && overlaps_sw {
                Some(SwingSpec {
                    grid_div: 1,
                    ratio: half_q,
                })
            } else {
                None
            };

            let merged = if let Some(last) = oth_tfs.last_mut() {
                if last.epoch_id == eid
                    && last.q_end == qs
                    && last.divisions == divs
                    && last.swing == fsw
                    && last.span_tuplets.is_empty()
                    && tups.is_empty()
                {
                    last.q_end = qe;
                    true
                } else {
                    false
                }
            } else {
                false
            };
            if !merged {
                oth_tfs.push(TimeFieldSpan {
                    id: format!("tf_{ms_id}"),
                    epoch_id: eid.clone(),
                    q_start: qs,
                    q_end: qe,
                    q_origin: qs,
                    divisions: divs,
                    swing: fsw,
                    span_tuplets: tups,
                });
            }
        }

        if let Some(g) = grp
            && let Some(steps_arr) = g.get("steps").and_then(Value::as_array)
            && !steps_arr.is_empty()
        {
            let bd = parse_i64(
                g.get("baseDivision")
                    .ok_or_else(|| "Missing grouping.baseDivision".to_string())?,
                "baseDivision",
            )?;
            if !(1..=i64::from(MAX_Q_DEN)).contains(&bd) {
                return Err(format!(
                    "Invalid l2MicroSpan '{ms_id}' grouping.baseDivision={bd}"
                ));
            }
            let steps: Vec<i64> = steps_arr
                .iter()
                .map(|x| parse_i64(x, "step"))
                .collect::<Result<_, _>>()?;
            if steps.iter().any(|&st| st < 1) {
                return Err(format!(
                    "Invalid l2MicroSpan '{ms_id}' grouping.steps {steps:?}: all steps must be >= 1"
                ));
            }
            if qe <= qs {
                return Err(format!(
                    "Invalid l2MicroSpan '{ms_id}': qStart ({qs}) must be < qEnd ({qe})"
                ));
            }
            let mask = g.get("activeStepMask").and_then(Value::as_array);
            let roles = g.get("stepRoles").and_then(Value::as_array);
            let wts = g.get("stepWeights").and_then(Value::as_array);

            let mut evs: Vec<MotifEvent> = Vec::new();
            let mut cc = 0i64;
            let mut si = 0usize;
            let qs_f = qs.to_frac128();
            let qe_f = qe.to_frac128();

            loop {
                let dq_f = Frac128::new(i128::from(cc), i128::from(bd));
                if qs_f + dq_f >= qe_f {
                    break;
                }
                let dq = Rational::from_frac_bounded(dq_f)?;
                let is_active = match mask {
                    None => true,
                    Some(m) if !m.is_empty() => m[si % m.len()].as_bool().unwrap_or(true),
                    Some(_) => true,
                };
                if is_active {
                    let sal = match roles.and_then(|r| {
                        if r.is_empty() {
                            None
                        } else {
                            r[si % r.len()].as_str()
                        }
                    }) {
                        Some("heavy") => Salience::Accent,
                        Some("pickup") => Salience::Ghost,
                        _ => Salience::Normal,
                    };
                    let weight = wts.and_then(|w| {
                        if w.is_empty() {
                            None
                        } else {
                            w[si % w.len()].as_f64()
                        }
                    });
                    evs.push(MotifEvent {
                        dq,
                        salience: sal,
                        articulation: Articulation::Hit,
                        resolves_dq: None,
                        weight,
                        offset_us: 0,
                    });
                } else {
                    let q_abs = Rational::from_frac_bounded(qs_f + dq_f)?;
                    let p_anc = if q_abs.is_integer() {
                        obs_map
                            .get(&(eid.clone(), q_abs.num()))
                            .copied()
                            .unwrap_or(1.0)
                    } else {
                        1.0
                    };
                    if !q_abs.is_integer() || p_anc < 0.5 {
                        evs.push(MotifEvent {
                            dq,
                            salience: Salience::Normal,
                            articulation: Articulation::Rest,
                            resolves_dq: None,
                            weight: None,
                            offset_us: 0,
                        });
                    }
                }
                cc = cc.checked_add(steps[si % steps.len()]).ok_or_else(|| {
                    format!("l2MicroSpan '{ms_id}' grouping step accumulator overflow")
                })?;
                si += 1;
                if si > 250_000 {
                    return Err(format!(
                        "l2MicroSpan '{ms_id}' grouping exceeds 250000 step limit"
                    ));
                }
            }

            let len_q = Rational::from_frac_bounded(qe_f - qs_f)?;
            let sig = format!(
                "{}:{}",
                serde_json::to_string(&len_q).unwrap_or_default(),
                serde_json::to_string(&evs).unwrap_or_default()
            );
            let mid = if factor_motifs {
                if let Some(existing) = sig_map.get(&sig) {
                    existing.clone()
                } else {
                    let m = format!("m_{:03}", motifs.len());
                    motifs.insert(
                        m.clone(),
                        MotifDef {
                            id: m.clone(),
                            length_q: len_q,
                            events: evs,
                            lead_in_q: Rational::ZERO,
                        },
                    );
                    sig_map.insert(sig, m.clone());
                    m
                }
            } else {
                let m = format!("m_{:03}", motifs.len());
                motifs.insert(
                    m.clone(),
                    MotifDef {
                        id: m.clone(),
                        length_q: len_q,
                        events: evs,
                        lead_in_q: Rational::ZERO,
                    },
                );
                m
            };

            let merged = if factor_motifs {
                if let Some(last) = insts.last_mut() {
                    if last.epoch_id == eid && last.motif_id == mid && last.q_end == qs {
                        last.q_end = qe;
                        true
                    } else {
                        false
                    }
                } else {
                    false
                }
            } else {
                false
            };
            if !merged {
                insts.push(MotifInstance {
                    id: format!("mi_{ms_id}"),
                    epoch_id: eid,
                    motif_id: mid,
                    q_start: qs,
                    q_end: qe,
                    layer: VoiceLayer::Pulse,
                    q_origin: qs,
                    sound_id: None,
                    swing_policy: SwingPolicy::Inherit,
                });
            }
        }
    }

    let mut time_fields = sw_tfs;
    time_fields.extend(oth_tfs);

    Ok(RhythmGrammarV2 {
        version: IR_V2_VERSION.to_string(),
        duration_us,
        sample_rate_hz,
        base_timeline: base_tl,
        base_l2: BaseL2 {
            sources: BTreeMap::new(),
            time_fields,
            motifs,
            instances: insts,
            sparse_events: Vec::new(),
        },
        overlays: Vec::new(),
        point_locks: PointLocks::default(),
        observation_masks,
        alt_readings: Vec::new(),
    })
}

pub fn migrate_v1_to_v2(v1_json: &str, factor_motifs: bool) -> Result<RhythmGrammarV2, String> {
    let val: Value = serde_json::from_str(v1_json).map_err(|e| format!("Invalid v1 JSON: {e}"))?;
    migrate_v1_value_to_v2(&val, factor_motifs)
}
