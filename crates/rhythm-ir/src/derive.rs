// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

//! Pure deterministic derived groove & variation views (`D1 = A`, `D2 = A`) and Canonical Normal
//! Form validator (`validate_cnf`) backed by a single overlay-aware, epoch-clamped L2 projection.

use crate::curve::{
    active_swing, build_swing_index, effective_swing, is_pow2, time_to_q_bounds_on_segs,
};
use crate::rational::{Frac128, MAX_Q_DEN, Rational, frac_rem_euclid, gcd_u128, rat_rem_euclid};
use crate::render::{
    EffectiveTimeline, build_effective_timeline, clamped_motif_cycles, eval_q_with_beat_overlays,
    owner_index, render_unchecked,
};
use crate::sha256::sha256_hex16;
use crate::types::{
    Articulation, BadgeKind, CompositeGroove, CompositeGrooveMember, EpochGauge, KeepLayer,
    MotifDef, MotifInstance, MotifVariationNode, RhythmGrammarDoc, Salience, SparseCycleVariation,
    SparseRhythmEvent, SwingPolicy, VariationEdge, VariationGraph, VoiceLayer,
};
use crate::validate::validate;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

type StructSlot = (Salience, Articulation, Option<Rational>);
type StructMap = BTreeMap<Rational, StructSlot>;
type StreamKey = (String, String);
type SliceRow = (MotifInstance, VoiceLayer);
type ReuseEntry = (BTreeMap<String, i64>, i64, i64, (usize, Rational));
type SpIndex = HashMap<StreamKey, BTreeMap<Rational, Vec<(String, Articulation, StructSlot)>>>;
type CycTurnMap = BTreeMap<i64, (Rational, Rational, Vec<(Rational, String)>)>;
type RealizedSig = (Salience, Articulation, Option<Rational>, SwingPolicy);
type RealizedRow<'a> = (RealizedSig, u64, i64, bool, Option<&'a str>, bool);
type BarStatMap<'a> =
    BTreeMap<(String, Rational, StructMap), (usize, bool, HashMap<Option<&'a str>, usize>)>;

macro_rules! cnf_err {
    ($errs:expr, $($arg:tt)*) => { $errs.push(format!($($arg)*)) };
}

fn lcm_frac(a: Frac128, b: Frac128) -> Frac128 {
    if a.num <= 0 || b.num <= 0 {
        return Frac128::ONE;
    }
    let (ga, gb) = (a.num.unsigned_abs(), b.num.unsigned_abs());
    Frac128::new(
        (ga / gcd_u128(ga, gb)).saturating_mul(gb) as i128,
        gcd_u128(a.den as u128, b.den as u128) as i128,
    )
}

fn gauge_bar_q(g: &EpochGauge) -> Rational {
    g.meter.map_or(Rational::from_int(4), |m| {
        Rational::from_int(m.numerator.max(1))
    })
}

fn sound_key(sid: Option<&str>, layer: VoiceLayer) -> String {
    sid.map_or_else(
        || format!("__unattributed_{}__", layer.as_str()),
        str::to_string,
    )
}

fn doc_sound_key(doc: &RhythmGrammarDoc, layer: VoiceLayer, sid: Option<&str>) -> String {
    sound_key(sid, doc.base_l2.resolve_layer(layer, sid))
}

fn rel_dq(res_q: Option<Rational>, q: Rational) -> Option<Rational> {
    res_q.and_then(|r| Rational::from_frac_bounded(r.to_frac128() - q.to_frac128()).ok())
}

fn motif_struct_slots(md: &MotifDef) -> StructMap {
    let mut map = BTreeMap::new();
    if md.length_q.num() > 0 {
        for me in &md.events {
            if me.articulation != Articulation::Rest || me.dq.is_integer() {
                map.insert(
                    rat_rem_euclid(me.dq, md.length_q),
                    (me.salience, me.articulation, rel_dq(me.resolves_dq, me.dq)),
                );
            }
        }
    }
    map
}

fn expand_slots_to(slots: &StructMap, from_len: Rational, to_len: Rational) -> Option<StructMap> {
    if from_len == to_len {
        return Some(slots.clone());
    }
    let mult = to_len.to_frac128() / from_len.to_frac128();
    if mult.den != 1 || !(1..=8).contains(&mult.num) {
        return None;
    }
    let mut out = StructMap::new();
    for m in 0..mult.num {
        let shift = from_len.to_frac128() * Frac128::from_int(m as i64);
        for (&dq, &sig) in slots {
            out.insert(
                Rational::from_frac_bounded(dq.to_frac128() + shift).ok()?,
                sig,
            );
        }
    }
    Some(out)
}

fn struct_diff(from: &StructMap, to: &StructMap) -> (Vec<Rational>, Vec<Rational>, Vec<Rational>) {
    let (mut added, mut removed, mut modified) = (Vec::new(), Vec::new(), Vec::new());
    for dq in from
        .keys()
        .chain(to.keys())
        .copied()
        .collect::<BTreeSet<_>>()
    {
        match (
            from.get(&dq).filter(|s| s.1 != Articulation::Rest),
            to.get(&dq).filter(|s| s.1 != Articulation::Rest),
        ) {
            (None, Some(_)) => added.push(dq),
            (Some(_), None) => removed.push(dq),
            (Some(sa), Some(sb)) if sa != sb => modified.push(dq),
            _ if dq.is_integer() && from.get(&dq) != to.get(&dq) => modified.push(dq),
            _ => {}
        }
    }
    (added, removed, modified)
}

fn is_aperiodic_slots(length_q: Rational, slots: &StructMap) -> bool {
    let m = slots.len();
    if m < 2 || length_q.num() <= 0 {
        return true;
    }
    let len_f = length_q.to_frac128();
    !(2..=m).filter(|k| m.is_multiple_of(*k)).any(|k| {
        let step = len_f / Frac128::from_int(k as i64);
        step.den <= i128::from(MAX_Q_DEN)
            && slots.iter().all(|(&dq, sig)| {
                Rational::from_frac_bounded(frac_rem_euclid(dq.to_frac128() + step, len_f))
                    .ok()
                    .and_then(|ndq| slots.get(&ndq))
                    == Some(sig)
            })
    })
}

fn bad_swing_pol(
    doc: &RhythmGrammarDoc,
    sw_by_ep: &HashMap<String, Vec<(usize, crate::types::TimeFieldSpan)>>,
    eid: &str,
    qa: Rational,
    qb: Rational,
    pol: SwingPolicy,
) -> Option<&'static str> {
    let half_q = Rational::new_raw(1, 2).expect("1/2");
    match pol {
        SwingPolicy::Inherit => None,
        SwingPolicy::Override(sw) if sw.ratio == half_q => Some("Override(50%)"),
        SwingPolicy::Straight | SwingPolicy::Override(_) => {
            let mut pts = vec![qa];
            for tf in doc.base_l2.time_fields.iter().filter(|t| t.epoch_id == eid) {
                pts.extend(
                    [tf.q_start, tf.q_end]
                        .into_iter()
                        .filter(|&b| qa < b && b < qb),
                );
            }
            if matches!(pol, SwingPolicy::Straight)
                && pts
                    .iter()
                    .all(|&q| active_swing(sw_by_ep, eid, q).is_none_or(|s| s.ratio == half_q))
            {
                Some("redundant Straight")
            } else if let SwingPolicy::Override(sw) = pol
                && pts
                    .iter()
                    .all(|&q| active_swing(sw_by_ep, eid, q) == Some(sw))
            {
                Some("Override matches active swing")
            } else {
                None
            }
        }
    }
}

struct ActiveL2View<'a> {
    tl: EffectiveTimeline<'a>,
    epoch_order: Vec<String>,
    epoch_ord: HashMap<String, usize>,
    slices: Vec<SliceRow>,
    sp_index: SpIndex,
}

impl<'a> ActiveL2View<'a> {
    fn build(doc: &'a RhythmGrammarDoc) -> Self {
        let tl = build_effective_timeline(doc);
        let mut ep_rows: Vec<_> = tl
            .eff_map
            .iter()
            .map(|(k, v)| (v.range_us, k.clone()))
            .collect();
        ep_rows.sort();
        let epoch_order: Vec<String> = ep_rows.into_iter().map(|(_, k)| k).collect();
        let epoch_ord = epoch_order
            .iter()
            .enumerate()
            .map(|(i, k)| (k.clone(), i))
            .collect();
        let (mut slices, mut sp_index) = (Vec::new(), SpIndex::new());
        let mut add_sp = |sk: StreamKey, q: Rational, id: &str, sig: StructSlot| {
            sp_index.entry(sk).or_default().entry(q).or_default().push((
                id.to_string(),
                sig.1,
                sig,
            ));
        };

        let rend = render_unchecked(doc);
        let cuts: BTreeSet<i64> = tl
            .all_beats_wins
            .iter()
            .chain(&tl.all_micro_wins)
            .filter(|w| !w.is_empty())
            .flat_map(|w| [w.start_us, w.end_us.saturating_add(1)])
            .collect();
        for b in rend.l2_badges.iter().filter(|b| b.kind == BadgeKind::Motif) {
            let Some(mid) = b.tags.iter().find_map(|t| t.strip_prefix("Motif:")) else {
                continue;
            };
            let (Some(md), Some(eff)) = (doc.base_l2.motifs.get(mid), tl.eff_map.get(&b.epoch_id))
            else {
                continue;
            };
            if md.length_q.num() <= 0 {
                continue;
            }
            let orig = doc.base_l2.instances.iter().find(|i| {
                (&i.id, &i.epoch_id, i.motif_id.as_str(), &i.sound_id)
                    == (&b.source_id, &b.epoch_id, mid, &b.sound_id)
            });
            let hi_cap = eff.range_us.1.saturating_add(i64::from(eff.end_inclusive));
            let qa = if b.range_us.0 <= eff.range_us.0 {
                eff.q_min
            } else if let Some(oi) = orig.filter(|_| !cuts.contains(&b.range_us.0)) {
                oi.q_start
            } else {
                time_to_q_bounds_on_segs(&eff.gauge, &eff.segs, b.range_us.0).0
            };
            let qb = if b.range_us.1 >= hi_cap {
                eff.q_max
            } else if let Some(oi) = orig.filter(|_| !cuts.contains(&b.range_us.1)) {
                oi.q_end
            } else {
                time_to_q_bounds_on_segs(&eff.gauge, &eff.segs, b.range_us.1).1
            };
            let (q_lo, q_hi) = orig.map_or((eff.q_min, eff.q_max), |i| {
                (i.q_start.max(eff.q_min), i.q_end.min(eff.q_max))
            });
            let (qa, qb) = (qa.max(q_lo), qb.min(q_hi));
            if qa < qb {
                let pol = orig
                    .map(|i| i.swing_policy)
                    .or_else(|| {
                        rend.rhythm_events
                            .iter()
                            .find(|e| e.source_id == b.source_id)
                            .map(|e| e.swing_policy)
                    })
                    .unwrap_or(SwingPolicy::Inherit);
                let layer = b.layer.unwrap_or_else(|| {
                    doc.base_l2
                        .resolve_layer(VoiceLayer::Pulse, b.sound_id.as_deref())
                });
                slices.push((
                    MotifInstance {
                        id: b.source_id.clone(),
                        epoch_id: b.epoch_id.clone(),
                        motif_id: mid.to_string(),
                        sound_id: b.sound_id.clone(),
                        layer,
                        q_start: qa,
                        q_end: qb,
                        q_origin: orig.map_or(qa, |oi| oi.q_origin),
                        swing_policy: pol,
                    },
                    layer,
                ));
            }
        }
        for e in rend
            .rhythm_events
            .iter()
            .filter(|e| e.kind == "rhythm" && e.motif_id.is_none())
        {
            let sk = (
                e.epoch_id.clone(),
                sound_key(e.sound_id.as_deref(), e.layer),
            );
            add_sp(
                sk,
                e.q,
                &e.source_id,
                (e.salience, e.articulation, rel_dq(e.resolves_beat_q, e.q)),
            );
        }
        let sw_idx = build_swing_index(&doc.base_l2.time_fields);
        for s in doc
            .base_l2
            .sparse_events
            .iter()
            .filter(|s| s.articulation == Articulation::Mute)
        {
            let sw = effective_swing(&sw_idx, &s.epoch_id, s.q, s.swing_policy);
            if let Some(t0) = eval_q_with_beat_overlays(
                &s.epoch_id,
                s.q,
                tl.ep_map.get(&s.epoch_id).copied(),
                tl.segs_map.get(&s.epoch_id).map_or(&[], Vec::as_slice),
                &doc.overlays,
                sw.as_ref(),
                tl.dwell_map.get(&s.epoch_id).map_or(&[], Vec::as_slice),
                s.q.is_integer(),
            ) && owner_index(&doc.overlays, KeepLayer::Micro, t0).is_none()
            {
                let sk = (
                    s.epoch_id.clone(),
                    doc_sound_key(doc, s.layer, s.sound_id.as_deref()),
                );
                add_sp(
                    sk,
                    s.q,
                    &s.id,
                    (s.salience, s.articulation, rel_dq(s.resolves_beat_q, s.q)),
                );
            }
        }
        Self {
            tl,
            epoch_order,
            epoch_ord,
            slices,
            sp_index,
        }
    }

    fn ep_idx(&self, eid: &str) -> usize {
        self.epoch_ord.get(eid).copied().unwrap_or(usize::MAX)
    }
}

fn compute_motif_reuse(
    doc: &RhythmGrammarDoc,
    view: &ActiveL2View<'_>,
) -> BTreeMap<String, ReuseEntry> {
    let mut spans: BTreeMap<String, BTreeMap<String, Frac128>> = doc
        .base_l2
        .motifs
        .keys()
        .map(|k| (k.clone(), BTreeMap::new()))
        .collect();
    let mut first_pos: HashMap<String, (usize, Rational)> = HashMap::new();
    for (s, layer) in &view.slices {
        if let Some(md) = doc.base_l2.motifs.get(&s.motif_id)
            && s.q_end > s.q_start
            && md.length_q.num() > 0
        {
            let pos = (view.ep_idx(&s.epoch_id), s.q_start);
            first_pos
                .entry(s.motif_id.clone())
                .and_modify(|c| *c = (*c).min(pos))
                .or_insert(pos);
            let cyc = (s.q_end.to_frac128() - s.q_start.to_frac128()) / md.length_q.to_frac128();
            let e = spans
                .entry(s.motif_id.clone())
                .or_default()
                .entry(sound_key(s.sound_id.as_deref(), *layer))
                .or_insert(Frac128::ZERO);
            *e = *e + cyc;
        }
    }
    spans
        .into_iter()
        .map(|(mid, by_s)| {
            let (mut counts, mut total, mut max_s) = (BTreeMap::new(), 0i64, 0i64);
            for (sk, sp) in by_s {
                let c = sp.num.div_euclid(sp.den).clamp(0, i128::from(i64::MAX)) as i64;
                if c > 0 {
                    (total, max_s) = (total.saturating_add(c), max_s.max(c));
                    counts.insert(sk, c);
                }
            }
            let ord = first_pos
                .get(&mid)
                .copied()
                .unwrap_or((usize::MAX, Rational::ZERO));
            (mid, (counts, total, max_s, ord))
        })
        .collect()
}

/// `D1 = A`: Pure derived query returning deterministic phase-locked co-occurring sound-class
/// grooves across active epochs (overlay-aware across `Keep(Beats)` and `Keep(Micro)`).
pub fn derive_composite_grooves(doc: &RhythmGrammarDoc) -> Vec<CompositeGroove> {
    let view = ActiveL2View::build(doc);
    let mut out = Vec::new();
    for eid in &view.epoch_order {
        let Some(eff) = view.tl.eff_map.get(eid) else {
            continue;
        };
        let two_bar_f = gauge_bar_q(&eff.gauge).to_frac128() * Frac128::from_int(2);
        let mut buckets: BTreeMap<Rational, Vec<&SliceRow>> = BTreeMap::new();
        for sl in view.slices.iter().filter(|(s, _)| &s.epoch_id == eid) {
            if let Some(md) = doc.base_l2.motifs.get(&sl.0.motif_id) {
                let key = if (two_bar_f / md.length_q.to_frac128()).den == 1 {
                    Rational::ZERO
                } else {
                    md.length_q
                };
                buckets.entry(key).or_default().push(sl);
            }
        }
        for insts in buckets.into_values().filter(|v| v.len() >= 2) {
            let cuts: Vec<Rational> = insts
                .iter()
                .flat_map(|(i, _)| [i.q_start, i.q_end])
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect();
            let mut spans: Vec<(Rational, Rational, Vec<&SliceRow>)> = Vec::new();
            for win in cuts.windows(2) {
                let (qa, qb) = (win[0], win[1]);
                let mut active: Vec<_> = insts
                    .iter()
                    .copied()
                    .filter(|(i, _)| i.q_start <= qa && qb <= i.q_end)
                    .collect();
                active.sort_by_key(|(a, l)| (a.sound_id.as_deref(), *l, &a.motif_id, &a.id));
                if active
                    .iter()
                    .map(|(i, l)| (i.sound_id.as_deref(), *l))
                    .collect::<BTreeSet<_>>()
                    .len()
                    < 2
                {
                    continue;
                }
                if let Some(last) = spans.last_mut()
                    && last.1 == qa
                    && last.2.len() == active.len()
                    && last.2.iter().zip(&active).all(|(x, y)| x.0.id == y.0.id)
                {
                    last.1 = qb;
                } else {
                    spans.push((qa, qb, active));
                }
            }
            for (qa, qb, active) in spans {
                let (mut lcm_f, mut members, mut sig_items) =
                    (Frac128::ZERO, Vec::new(), Vec::new());
                for (s, layer) in active {
                    let md = &doc.base_l2.motifs[&s.motif_id];
                    lcm_f = if lcm_f.num == 0 {
                        md.length_q.to_frac128()
                    } else {
                        lcm_frac(lcm_f, md.length_q.to_frac128())
                    };
                    let phase_q = rat_rem_euclid(
                        Rational::from_frac_bounded(s.q_origin.to_frac128() - qa.to_frac128())
                            .unwrap_or(Rational::ZERO),
                        md.length_q,
                    );
                    sig_items.push((
                        s.sound_id.as_deref(),
                        *layer,
                        s.motif_id.as_str(),
                        phase_q,
                        s.swing_policy,
                    ));
                    members.push(CompositeGrooveMember {
                        instance_id: s.id.clone(),
                        sound_id: s.sound_id.clone(),
                        layer: *layer,
                        motif_id: s.motif_id.clone(),
                        length_q: md.length_q,
                        phase_offset_q: phase_q,
                        swing_policy: s.swing_policy,
                    });
                }
                let cycle_length_q =
                    Rational::from_frac_bounded(lcm_f).unwrap_or(Rational::from_int(4));
                let sig = serde_json::to_vec(&(cycle_length_q, &sig_items)).expect("serializes");
                out.push(CompositeGroove {
                    groove_id: format!("g_{}", &sha256_hex16(&sig)[..12]),
                    epoch_id: eid.clone(),
                    q_start: qa,
                    q_end: qb,
                    cycle_length_q,
                    members,
                });
            }
        }
    }
    out.sort_by_key(|a| {
        (
            view.ep_idx(&a.epoch_id),
            a.epoch_id.clone(),
            a.q_start,
            a.q_end,
            a.groove_id.clone(),
        )
    });
    out
}

/// `D2 = A`: Pure derived query computing DAW variation relationships (`1 <= Δ_struct <= 3`)
/// across flat recurring `MotifDef`s and 1-shot `SparseRhythmEvent` turnaround cycles.
pub fn derive_variation_graph(doc: &RhythmGrammarDoc) -> VariationGraph {
    let view = ActiveL2View::build(doc);
    let reuse_map = compute_motif_reuse(doc, &view);
    let slots_by_m: BTreeMap<String, StructMap> = doc
        .base_l2
        .motifs
        .iter()
        .map(|(k, md)| (k.clone(), motif_struct_slots(md)))
        .collect();
    let motifs = doc
        .base_l2
        .motifs
        .iter()
        .map(|(mid, md)| {
            let (per_s, total, max_s, _) = reuse_map[mid].clone();
            MotifVariationNode {
                motif_id: mid.clone(),
                length_q: md.length_q,
                structural_event_count: slots_by_m[mid]
                    .values()
                    .filter(|s| s.1 != Articulation::Rest)
                    .count(),
                total_cycles: total,
                max_per_sound_cycles: max_s,
                per_sound_cycles: per_s,
            }
        })
        .collect();

    let mids: Vec<&String> = doc.base_l2.motifs.keys().collect();
    let mut edges = Vec::new();
    for i in 0..mids.len() {
        for j in (i + 1)..mids.len() {
            let (ma, mb) = (&doc.base_l2.motifs[mids[i]], &doc.base_l2.motifs[mids[j]]);
            let common_len = ma.length_q.max(mb.length_q);
            let (Some(sa), Some(sb)) = (
                expand_slots_to(&slots_by_m[&ma.id], ma.length_q, common_len),
                expand_slots_to(&slots_by_m[&mb.id], mb.length_q, common_len),
            ) else {
                continue;
            };
            let ((ps_a, tot_a, max_a, ord_a), (ps_b, tot_b, max_b, ord_b)) =
                (&reuse_map[&ma.id], &reuse_map[&mb.id]);
            let ((from_id, ps_from, s_from), (to_id, ps_to, s_to)) =
                if (-*tot_a, -*max_a, *ord_a, ma.id.as_str())
                    <= (-*tot_b, -*max_b, *ord_b, mb.id.as_str())
                {
                    ((&ma.id, ps_a, &sa), (&mb.id, ps_b, &sb))
                } else {
                    ((&mb.id, ps_b, &sb), (&ma.id, ps_a, &sa))
                };
            let (added_dqs, removed_dqs, modified_dqs) = struct_diff(s_from, s_to);
            let delta_struct = added_dqs.len() + removed_dqs.len() + modified_dqs.len();
            if (1..=3).contains(&delta_struct) {
                edges.push(VariationEdge {
                    from_motif_id: from_id.clone(),
                    to_motif_id: to_id.clone(),
                    length_q: common_len,
                    delta_struct,
                    added_dqs,
                    removed_dqs,
                    modified_dqs,
                    shared_sounds: ps_from
                        .keys()
                        .filter(|s| ps_to.contains_key(*s) && !s.starts_with("__unattributed_"))
                        .cloned()
                        .collect(),
                });
            }
        }
    }
    edges.sort_by_key(|a| {
        (
            a.delta_struct,
            a.from_motif_id.clone(),
            a.to_motif_id.clone(),
        )
    });

    let mut sparse_turnarounds = Vec::new();
    for (s, layer) in view.slices.iter().filter(|_| !view.sp_index.is_empty()) {
        let Some(md) = doc.base_l2.motifs.get(&s.motif_id) else {
            continue;
        };
        let Some(sp_tree) = view
            .sp_index
            .get(&(s.epoch_id.clone(), sound_key(s.sound_id.as_deref(), *layer)))
        else {
            continue;
        };
        if md.length_q.num() <= 0 || s.q_end <= s.q_start {
            continue;
        }
        let (len_f, qo_f, m_slots) = (
            md.length_q.to_frac128(),
            s.q_origin.to_frac128(),
            &slots_by_m[&s.motif_id],
        );
        let mut by_cyc: CycTurnMap = BTreeMap::new();
        for (&q, sevs) in sp_tree.range(s.q_start..s.q_end) {
            let cyc = ((q.to_frac128() - qo_f) / len_f).floor_i64();
            let orig_f = qo_f + len_f * Frac128::from_int(cyc);
            let (Ok(c_qs), Ok(c_qe)) = (
                Rational::from_frac_bounded(orig_f),
                Rational::from_frac_bounded(orig_f + len_f),
            ) else {
                continue;
            };
            if c_qs < s.q_start || c_qe > s.q_end {
                continue;
            }
            let dq = rat_rem_euclid(
                Rational::from_frac_bounded(q.to_frac128() - orig_f).unwrap_or(Rational::ZERO),
                md.length_q,
            );
            let base = m_slots.get(&dq).filter(|b| b.1 != Articulation::Rest);
            for (sid, art, sig) in sevs {
                let differs = if matches!(art, Articulation::Mute | Articulation::Rest) {
                    base.is_some()
                } else {
                    base != Some(sig)
                };
                if differs {
                    by_cyc
                        .entry(cyc)
                        .or_insert_with(|| (c_qs, c_qe, Vec::new()))
                        .2
                        .push((q, sid.clone()));
                }
            }
        }
        for (_, (c_qs, c_qe, mut items)) in by_cyc {
            items.sort();
            if (1..=3).contains(&items.len()) {
                sparse_turnarounds.push(SparseCycleVariation {
                    instance_id: s.id.clone(),
                    epoch_id: s.epoch_id.clone(),
                    sound_id: s.sound_id.clone(),
                    motif_id: s.motif_id.clone(),
                    cycle_q_start: c_qs,
                    cycle_q_end: c_qe,
                    delta_struct: items.len(),
                    sparse_event_ids: items.into_iter().map(|(_, id)| id).collect(),
                });
            }
        }
    }
    sparse_turnarounds.sort_by_key(|a| {
        (
            view.ep_idx(&a.epoch_id),
            a.epoch_id.clone(),
            a.cycle_q_start,
            a.cycle_q_end,
            a.sound_id.clone(),
            a.motif_id.clone(),
            a.instance_id.clone(),
        )
    });
    VariationGraph {
        motifs,
        edges,
        sparse_turnarounds,
    }
}

/// Validates Canonical Normal Form (`CNF-1'`–`CNF-8'`) structural uniqueness invariants (`F01`–`F08`).
///
/// Enforces 1-to-1 `MotifDef` body deduplication, non-orphanage, and lower-median `offset_us`
/// centering (`CNF-4'`) modulo alpha-renaming of caller-chosen `motif_id` / emitter IDs, full
/// sub-bar & multi-bar aperiodicity (`CNF-3.1`), `D2 = A` `reuse >= 2` bar promotion (`CNF-5.2`),
/// `CNF-6c` non-redundant `SwingPolicy` across both `MotifInstance`s and `SparseRhythmEvent`s,
/// and epoch-clamped `max_s >= 2` per-source reuse (`CNF-5.3`).
pub fn validate_cnf(doc: &RhythmGrammarDoc) -> Vec<String> {
    let mut errs = validate(doc);
    if !errs.is_empty() {
        return errs;
    }
    let view = ActiveL2View::build(doc);
    let slots_by_m: BTreeMap<String, StructMap> = doc
        .base_l2
        .motifs
        .iter()
        .map(|(k, md)| (k.clone(), motif_struct_slots(md)))
        .collect();
    let reuse_map = compute_motif_reuse(doc, &view);

    let (mut seen_bodies, mut needs_neg) = (HashMap::new(), BTreeSet::new());
    for (mid, md) in &doc.base_l2.motifs {
        let (_, total, max_s, _) = &reuse_map[mid];
        if *total == 0 {
            cnf_err!(errs, "CNF-4: orphan motif '{mid}'");
        } else if *max_s < 2 {
            cnf_err!(
                errs,
                "CNF-5.3 F08: motif '{mid}' max_per_sound_cycles={max_s} < 2"
            );
        }
        let mut seen_dqs = BTreeSet::new();
        for e in &md.events {
            if !seen_dqs.insert(e.dq) {
                cnf_err!(errs, "CNF-1.2: duplicate dq={} in motif '{mid}'", e.dq);
            }
            if e.dq < md.lead_in_q || e.dq >= md.length_q {
                cnf_err!(errs, "CNF-3: motif '{mid}' event dq={} out of bounds", e.dq);
            }
            if e.dq.num() < 0
                && (e.dq < md.lead_in_q
                    || e.articulation != Articulation::Anticipate
                    || e.resolves_dq != Some(Rational::ZERO))
            {
                cnf_err!(
                    errs,
                    "CNF-3.3 F03: motif '{mid}' invalid negative dq={}",
                    e.dq
                );
            }
        }
        if md.lead_in_q.num() < 0 || md.events.iter().any(|e| e.dq.num() < 0) {
            needs_neg.insert(mid.as_str());
        }
        let mut norm_evs = md.events.clone();
        norm_evs.sort_by_key(|a| (a.dq, a.articulation));
        let body = serde_json::to_vec(&(md.length_q, md.lead_in_q, norm_evs)).unwrap_or_default();
        if let Some(prev) = seen_bodies.insert(body, mid.as_str()) {
            cnf_err!(errs, "CNF-4: duplicate motif body '{mid}' == '{prev}'");
        }
        if !is_aperiodic_slots(md.length_q, &slots_by_m[mid]) {
            cnf_err!(
                errs,
                "CNF-3.1: motif '{mid}' (lengthQ={}) is periodic",
                md.length_q
            );
        }
    }

    let sw_by_ep = build_swing_index(&doc.base_l2.time_fields);
    let two_thirds = Rational::new_raw(2, 3).expect("2/3");
    let mut stream_2_3_cells: HashMap<(StreamKey, i64, i64), Vec<Frac128>> = HashMap::new();
    let mut record_2_3 = |sk: StreamKey, q: Rational, pol: SwingPolicy, errs: &mut Vec<String>| {
        if let Some(sw) = effective_swing(&sw_by_ep, &sk.0, q, pol)
            && sw.ratio == two_thirds
        {
            let qg = q.to_frac128() * Frac128::from_int(sw.grid_div);
            if is_pow2(qg.den) && qg.den > 2 {
                cnf_err!(errs, "CNF-6a F02: sub-cell binary q={q} under ratio=2/3");
            }
            let c = qg.floor_i64();
            stream_2_3_cells
                .entry((sk, sw.grid_div, c))
                .or_default()
                .push(qg - Frac128::from_int(c));
        }
    };

    let mut sparse_by_stream: BTreeMap<StreamKey, BTreeMap<Rational, &SparseRhythmEvent>> =
        BTreeMap::new();
    for sev in &doc.base_l2.sparse_events {
        if let Some(why) = bad_swing_pol(
            doc,
            &sw_by_ep,
            &sev.epoch_id,
            sev.q,
            sev.q,
            sev.swing_policy,
        ) {
            cnf_err!(errs, "CNF-6c F05: {why} on sparseEvent '{}'", sev.id);
        }
        let sk = (
            sev.epoch_id.clone(),
            doc_sound_key(doc, sev.layer, sev.sound_id.as_deref()),
        );
        if sparse_by_stream
            .entry(sk.clone())
            .or_default()
            .insert(sev.q, sev)
            .is_some()
        {
            cnf_err!(
                errs,
                "CNF-1.2: duplicate sparseEvents at ({}, {}, q={})",
                sk.0,
                sk.1,
                sev.q
            );
        }
        if !matches!(sev.articulation, Articulation::Mute | Articulation::Rest) {
            record_2_3(sk, sev.q, sev.swing_policy, &mut errs);
        }
    }

    let w_bits_of = |s: Salience, w: Option<f64>| w.unwrap_or_else(|| s.default_weight()).to_bits();
    let mut insts_by_stream: BTreeMap<StreamKey, Vec<&MotifInstance>> = BTreeMap::new();
    let mut stream_evs: BTreeMap<StreamKey, BTreeMap<Rational, RealizedRow<'_>>> = BTreeMap::new();
    let mut slot_offsets: HashMap<(&str, usize), Vec<i64>> = HashMap::new();
    let (mut two_bar_halves, mut seen_2bar, mut realized_neg) =
        (Vec::new(), BTreeSet::new(), HashSet::new());

    for inst in &doc.base_l2.instances {
        let eff_opt = view.tl.eff_map.get(&inst.epoch_id);
        let (qa, qb) = eff_opt.map_or((inst.q_start, inst.q_end), |e| {
            (inst.q_start.max(e.q_min), inst.q_end.min(e.q_max))
        });
        if let Some(why) = bad_swing_pol(doc, &sw_by_ep, &inst.epoch_id, qa, qb, inst.swing_policy)
        {
            cnf_err!(errs, "CNF-6c F05: {why} on '{}'", inst.id);
        }
        let sk = (
            inst.epoch_id.clone(),
            doc_sound_key(doc, inst.layer, inst.sound_id.as_deref()),
        );
        insts_by_stream.entry(sk.clone()).or_default().push(inst);

        let (Some(md), Some(eff)) = (doc.base_l2.motifs.get(&inst.motif_id), eff_opt) else {
            continue;
        };
        let (len_f, qs_f, qe_f) = (
            md.length_q.to_frac128(),
            inst.q_start.to_frac128(),
            inst.q_end.to_frac128(),
        );
        let bq = gauge_bar_q(&eff.gauge);
        let two_bq_f = bq.to_frac128() * Frac128::from_int(2);
        if len_f > two_bq_f {
            cnf_err!(
                errs,
                "CNF-3.3 F01: motif '{}' lengthQ={} > 2*barQ ({bq})",
                md.id,
                md.length_q
            );
        } else if len_f == two_bq_f && seen_2bar.insert((md.id.as_str(), bq)) {
            let (mut h0, mut h1) = (StructMap::new(), StructMap::new());
            for (&dq, &sig) in &slots_by_m[&md.id] {
                if dq < bq {
                    h0.insert(dq, sig);
                } else if let Ok(sh) =
                    Rational::from_frac_bounded(dq.to_frac128() - bq.to_frac128())
                {
                    h1.insert(sh, sig);
                }
            }
            let (ad, rm, mo) = struct_diff(&h0, &h1);
            if ad.len() + rm.len() + mo.len() <= 2 {
                cnf_err!(
                    errs,
                    "CNF-3.3 F01: 2-bar motif '{}' halves within delta_struct <= 2",
                    md.id
                );
            }
            two_bar_halves.push((md.id.as_str(), bq, h0, h1));
        }

        let (prev_ref, is_2bar) = (view.tl.prev_cont_map.get(&inst.epoch_id), len_f == two_bq_f);
        for (orig_f, evs) in clamped_motif_cycles(inst, md, eff, prev_ref, &view.tl.eff_map, false)
        {
            let (mut attacks, mut muted_or_mod, mut cyc_qs) = (0usize, 0usize, BTreeSet::new());
            for (e_idx, me, emit_eid, emit_q, _, res_q) in evs {
                if me.dq.num() < 0 && orig_f + me.dq.to_frac128() < qs_f {
                    realized_neg.insert(md.id.as_str());
                }
                let emit_sk = (emit_eid.to_string(), sk.1.clone());
                let cross_ep = emit_eid != inst.epoch_id;
                let sig = (me.salience, me.articulation, res_q, inst.swing_policy);
                let cov = (!cross_ep && is_2bar).then_some(md.id.as_str());
                stream_evs.entry(emit_sk.clone()).or_default().insert(
                    emit_q,
                    (
                        sig,
                        w_bits_of(me.salience, me.weight),
                        me.offset_us,
                        cross_ep,
                        cov,
                        false,
                    ),
                );
                if me.articulation != Articulation::Rest {
                    attacks += 1;
                    if !cross_ep {
                        cyc_qs.insert(emit_q);
                    }
                    if let Some(&sev) = sparse_by_stream.get(&emit_sk).and_then(|m| m.get(&emit_q))
                    {
                        if matches!(sev.articulation, Articulation::Mute | Articulation::Rest)
                            || (sev.salience, sev.articulation, sev.resolves_beat_q)
                                != (me.salience, me.articulation, res_q)
                        {
                            muted_or_mod += 1;
                        } else if sev.swing_policy == inst.swing_policy {
                            slot_offsets
                                .entry((md.id.as_str(), e_idx))
                                .or_default()
                                .push(sev.offset_us);
                        }
                    } else {
                        slot_offsets
                            .entry((md.id.as_str(), e_idx))
                            .or_default()
                            .push(me.offset_us);
                        record_2_3(emit_sk, emit_q, inst.swing_policy, &mut errs);
                    }
                }
            }
            if qs_f <= orig_f
                && orig_f + len_f <= qe_f
                && eff.q_min.to_frac128() <= orig_f
                && orig_f + len_f <= eff.q_max.to_frac128()
                && let (Ok(c_qs), Ok(c_qe)) = (
                    Rational::from_frac_bounded(orig_f),
                    Rational::from_frac_bounded(orig_f + len_f),
                )
            {
                let added = sparse_by_stream.get(&sk).map_or(0, |m| {
                    m.range(c_qs..c_qe)
                        .filter(|&(q, s)| {
                            !cyc_qs.contains(q)
                                && !matches!(
                                    s.articulation,
                                    Articulation::Mute | Articulation::Rest
                                )
                        })
                        .count()
                });
                if muted_or_mod + added > 2 {
                    cnf_err!(
                        errs,
                        "CNF-5.2 F08: instance '{}' cycle q={c_qs} delta_struct > 2",
                        inst.id
                    );
                }
                if attacks > 0
                    && attacks.saturating_sub(muted_or_mod) < 1usize.max(attacks.div_ceil(2))
                {
                    cnf_err!(
                        errs,
                        "CNF-5.2 F08: instance '{}' cycle q={c_qs} over-muted",
                        inst.id
                    );
                }
            }
        }
    }

    for mid in needs_neg.into_iter().filter(|m| !realized_neg.contains(m)) {
        cnf_err!(
            errs,
            "CNF-3.3 F03: motif '{mid}' negative leadInQ has zero realized pickups"
        );
    }
    for ((eid, sk), mut list) in insts_by_stream {
        list.sort_by_key(|a| (a.q_start, a.q_end));
        for p in list.windows(2) {
            if p[0].q_end > p[1].q_start {
                cnf_err!(
                    errs,
                    "CNF-1.2: overlapping instances '{}' and '{}' on ({eid}, {sk})",
                    p[0].id,
                    p[1].id
                );
            } else if (p[0].q_end, &p[0].motif_id, p[0].swing_policy)
                == (p[1].q_start, &p[1].motif_id, p[1].swing_policy)
            {
                let lq = doc.base_l2.motifs[&p[0].motif_id].length_q;
                if rat_rem_euclid(p[0].q_origin, lq) == rat_rem_euclid(p[1].q_origin, lq) {
                    cnf_err!(
                        errs,
                        "CNF-2.2: uncoalesced instances '{}' and '{}'",
                        p[0].id,
                        p[1].id
                    );
                }
            }
        }
    }
    for (mid, md) in &doc.base_l2.motifs {
        for (e_idx, me) in md.events.iter().enumerate() {
            if me.articulation != Articulation::Rest
                && let Some(offs) = slot_offsets.get_mut(&(mid.as_str(), e_idx))
                && !offs.is_empty()
            {
                offs.sort_unstable();
                let med = offs[(offs.len() - 1) / 2];
                if me.offset_us != med {
                    cnf_err!(
                        errs,
                        "CNF-4.2 F08: motif '{mid}' dq={} offsetUs != median {med}",
                        me.dq
                    );
                }
            }
        }
    }

    for (sk, sp_map) in &sparse_by_stream {
        let ev_map = stream_evs.entry(sk.clone()).or_default();
        for (&q, sev) in sp_map {
            let sev_sig = (
                sev.salience,
                sev.articulation,
                sev.resolves_beat_q,
                sev.swing_policy,
            );
            let sev_wb = w_bits_of(sev.salience, sev.weight);
            let mut is_struct = true;
            match ev_map.get(&q) {
                None if sev.articulation == Articulation::Mute => {
                    cnf_err!(
                        errs,
                        "CNF-5.1: no-op Mute sparseEvent '{}' at q={q}",
                        sev.id
                    );
                    is_struct = false;
                }
                Some(m) if (sev_sig, sev_wb, sev.offset_us) == (m.0, m.1, m.2) => {
                    cnf_err!(errs, "CNF-5.1: no-op sparseEvent '{}' at q={q}", sev.id);
                    is_struct = false;
                }
                Some(m)
                    if !matches!(sev.articulation, Articulation::Mute | Articulation::Rest)
                        && sev_sig == m.0
                        && sev.resolves_epoch_id.is_none() =>
                {
                    is_struct = false;
                }
                _ => {}
            }
            let cov = ev_map
                .get(&q)
                .and_then(|p| (!is_struct).then_some(p.4).flatten());
            ev_map.insert(
                q,
                (
                    sev_sig,
                    sev_wb,
                    sev.offset_us,
                    sev.resolves_epoch_id.is_some(),
                    cov,
                    is_struct,
                ),
            );
        }
    }

    let mut bar_stats: BarStatMap<'_> = BTreeMap::new();
    for (sk, ev_map) in &stream_evs {
        let Some(eff) = view.tl.eff_map.get(&sk.0) else {
            continue;
        };
        let bq = gauge_bar_q(&eff.gauge);
        let (bf, mod_f) = (
            bq.to_frac128(),
            Frac128::from_int(eff.gauge.downbeat_mod_q.unwrap_or(0)),
        );
        let bars: BTreeSet<i64> = ev_map
            .keys()
            .map(|q| ((q.to_frac128() - mod_f) / bf).floor_i64())
            .collect();
        for k in bars {
            let (cs_f, ce_f) = (
                mod_f + bf * Frac128::from_int(k),
                mod_f + bf * Frac128::from_int(k + 1),
            );
            if cs_f < eff.q_min.to_frac128() || ce_f > eff.q_max.to_frac128() {
                continue;
            }
            let (Ok(cs), Ok(ce)) = (
                Rational::from_frac_bounded(cs_f),
                Rational::from_frac_bounded(ce_f),
            ) else {
                continue;
            };
            let raw: Vec<_> = ev_map.range(cs..ce).collect();
            let has_sp = raw.iter().any(|(_, e)| e.5);
            let bar_evs: Vec<_> = raw
                .into_iter()
                .filter(|(_, e)| e.0.1 != Articulation::Mute)
                .collect();
            if bar_evs.is_empty()
                || bar_evs
                    .iter()
                    .any(|(_, e)| e.3 || e.0.3 != bar_evs[0].1.0.3)
            {
                continue;
            }
            let mut bar_slots = StructMap::new();
            for &(&q, ev) in &bar_evs {
                let (sal, art, res_q, _) = ev.0;
                if art != Articulation::Rest || q.is_integer() {
                    let dq = Rational::from_frac_bounded(q.to_frac128() - cs_f)
                        .unwrap_or(Rational::ZERO);
                    bar_slots.insert(dq, (sal, art, rel_dq(res_q, q)));
                }
            }
            if bar_slots.is_empty() {
                continue;
            }
            let cov_2b = (!has_sp
                && bar_evs[0].1.4.is_some()
                && bar_evs.iter().all(|(_, e)| e.4 == bar_evs[0].1.4))
            .then_some(bar_evs[0].1.4)
            .flatten();
            let entry = bar_stats.entry((sk.1.clone(), bq, bar_slots)).or_default();
            entry.0 += 1;
            entry.1 |= has_sp;
            *entry.2.entry(cov_2b).or_insert(0) += 1;
        }
    }
    for ((sk_name, _, _), (cnt, any_sp, _)) in &bar_stats {
        if *cnt >= 2 && *any_sp {
            cnf_err!(
                errs,
                "CNF-5.2 F01: recurring bar (reuse={cnt} >= 2) on '{sk_name}' must be a MotifDef"
            );
        }
    }
    for (mid, bq, h0, h1) in two_bar_halves {
        let recurs = doc.base_l2.motifs.values().any(|o| {
            o.id != mid && o.length_q == bq && (slots_by_m[&o.id] == h0 || slots_by_m[&o.id] == h1)
        }) || bar_stats.iter().any(|((_, sbq, slots), (cnt, _, by_2b))| {
            *sbq == bq
                && (slots == &h0 || slots == &h1)
                && cnt.saturating_sub(by_2b.get(&Some(mid)).copied().unwrap_or(0)) >= 2
        });
        if recurs {
            cnf_err!(
                errs,
                "CNF-3.3 F01: 2-bar motif '{mid}' has recurring 1-bar half"
            );
        }
    }

    let (rem_2_3, rem_1_2) = (Frac128::new(2, 3), Frac128::new(1, 2));
    for (((eid, sk), g, cell), rems) in stream_2_3_cells {
        let has_partner = rems.iter().any(|r| r.den % 3 == 0 && *r != rem_2_3);
        if !has_partner && rems.contains(&rem_2_3) {
            cnf_err!(
                errs,
                "CNF-6a F02: bare 2/3 in ({eid}, {sk}, g={g}, cell={cell})"
            );
        }
        if has_partner && rems.contains(&rem_1_2) {
            cnf_err!(
                errs,
                "CNF-6a F02: mixed 1/2 and 1/3 in ({eid}, {sk}, g={g}, cell={cell})"
            );
        }
    }
    errs
}
