// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

//! Pure deterministic derived groove & variation views (`D1 = A`, `D2 = A`), Canonical Normal Form
//! validator (`validate_cnf`), and deterministic L2 canonicalizer (`canonicalize_l2`) closing
//! Track C Tier-I findings `F01`–`F08`.

use crate::curve::{
    active_epoch_q_bounds, active_swing, build_swing_index, compute_epoch_segments,
    effective_swing, swing_warp_frac,
};
use crate::rational::{Frac128, MAX_Q_DEN, Rational, gcd_u128};
use crate::sha256::sha256_hex16;
use crate::types::{
    Articulation, CompositeGroove, CompositeGrooveMember, Junction, MotifDef, MotifEvent,
    MotifInstance, MotifVariationNode, PulseEpoch, RhythmGrammarDoc, Salience,
    SparseCycleVariation, SparseRhythmEvent, SwingPolicy, TimelineElement, VariationEdge,
    VariationGraph, VoiceLayer,
};
use crate::validate::validate;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

type StructSlot = (Salience, Articulation, Option<Rational>);
type StructMap = BTreeMap<Rational, StructSlot>;
type EpochRow<'a> = (&'a PulseEpoch, Rational, Rational, Rational, bool);

fn frac_rem_euclid(a: Frac128, m: Frac128) -> Frac128 {
    a - m * Frac128::from_int((a / m).floor_i64())
}

fn rat_rem_euclid(a: Rational, m: Rational) -> Rational {
    Rational::from_frac_bounded(frac_rem_euclid(a.to_frac128(), m.to_frac128()))
        .unwrap_or(Rational::ZERO)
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

const fn is_pow2_i128(d: i128) -> bool {
    d > 0 && (d & (d - 1)) == 0
}

fn epoch_bar_q(ep: &PulseEpoch) -> Rational {
    ep.gauge.meter.map_or(Rational::from_int(4), |m| {
        Rational::from_int(m.numerator.max(1))
    })
}

fn epoch_table(doc: &RhythmGrammarDoc) -> (Vec<String>, HashMap<String, EpochRow<'_>>) {
    let (mut order, mut map, mut prev_end) = (Vec::new(), HashMap::new(), None);
    for el in &doc.base_timeline {
        if let TimelineElement::PulseEpoch(ep) = el {
            let (q_min, q_max) = active_epoch_q_bounds(ep, &compute_epoch_segments(ep));
            let cont =
                ep.junction_from_prev == Junction::Continuous && prev_end == Some(ep.range_us.0);
            order.push(ep.id.clone());
            map.insert(ep.id.clone(), (ep, q_min, q_max, epoch_bar_q(ep), cont));
            prev_end = Some(ep.range_us.1);
        } else {
            prev_end = None;
        }
    }
    (order, map)
}

fn resolve_doc_layer(
    doc: &RhythmGrammarDoc,
    explicit: VoiceLayer,
    sid: Option<&str>,
) -> VoiceLayer {
    sid.and_then(|s| doc.base_l2.sources.get(s))
        .map_or(explicit, |src| src.role_layer)
}

fn sound_bucket_key(sid: Option<&str>, layer: VoiceLayer) -> String {
    sid.map_or_else(
        || format!("__unattributed_{}__", layer.as_str()),
        str::to_string,
    )
}

fn motif_struct_slots(md: &MotifDef) -> StructMap {
    let mut map = BTreeMap::new();
    if md.length_q.num() > 0 {
        for me in &md.events {
            if me.articulation != Articulation::Rest || me.dq.is_integer() {
                let rel = me.resolves_dq.and_then(|r| {
                    Rational::from_frac_bounded(r.to_frac128() - me.dq.to_frac128()).ok()
                });
                map.insert(
                    rat_rem_euclid(me.dq, md.length_q),
                    (me.salience, me.articulation, rel),
                );
            }
        }
    }
    map
}

fn combine_2bar_slots(b0: &StructMap, b1: &StructMap, bf: Frac128) -> StructMap {
    let mut out = b0.clone();
    for (&dq, &sig) in b1 {
        if let Ok(dq2) = Rational::from_frac_bounded(dq.to_frac128() + bf) {
            out.insert(dq2, sig);
        }
    }
    out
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

fn delta_struct_count(a: &StructMap, b: &StructMap) -> usize {
    let (ad, rm, md) = struct_diff(a, b);
    ad.len() + rm.len() + md.len()
}

fn is_aperiodic_slots(length_q: Rational, bar_q: Option<Rational>, slots: &StructMap) -> bool {
    if slots.is_empty() || length_q.num() <= 0 {
        return true;
    }
    let len_f = length_q.to_frac128();
    let min_step = match bar_q {
        Some(bq) if (bq.to_frac128() / len_f).den == 1 || (len_f / bq.to_frac128()).den == 1 => {
            bq.to_frac128()
        }
        _ => Frac128::ONE.min(len_f),
    };
    for k in 2..=32i64 {
        let step_f = len_f / Frac128::from_int(k);
        if step_f >= min_step && step_f.den <= i128::from(MAX_Q_DEN) {
            let shifted: StructMap = slots
                .iter()
                .filter_map(|(&dq, &sig)| {
                    Some((
                        Rational::from_frac_bounded(frac_rem_euclid(
                            dq.to_frac128() + step_f,
                            len_f,
                        ))
                        .ok()?,
                        sig,
                    ))
                })
                .collect();
            if shifted.len() == slots.len() && &shifted == slots {
                return false;
            }
        }
    }
    true
}

fn compute_motif_reuse(
    doc: &RhythmGrammarDoc,
) -> BTreeMap<String, (BTreeMap<String, i64>, i64, i64, usize)> {
    let mut span_by_m_s: BTreeMap<String, BTreeMap<String, Frac128>> = doc
        .base_l2
        .motifs
        .keys()
        .map(|k| (k.clone(), BTreeMap::new()))
        .collect();
    let mut first_ord: HashMap<String, usize> = HashMap::new();
    for (idx, inst) in doc.base_l2.instances.iter().enumerate() {
        if let Some(md) = doc.base_l2.motifs.get(&inst.motif_id)
            && inst.q_end > inst.q_start
            && md.length_q.num() > 0
        {
            first_ord.entry(inst.motif_id.clone()).or_insert(idx);
            let sk = sound_bucket_key(
                inst.sound_id.as_deref(),
                resolve_doc_layer(doc, inst.layer, inst.sound_id.as_deref()),
            );
            let cyc =
                (inst.q_end.to_frac128() - inst.q_start.to_frac128()) / md.length_q.to_frac128();
            let e = span_by_m_s
                .entry(inst.motif_id.clone())
                .or_default()
                .entry(sk)
                .or_insert(Frac128::ZERO);
            *e = *e + cyc;
        }
    }
    span_by_m_s
        .into_iter()
        .map(|(mid, by_s)| {
            let (mut counts, mut total, mut max_s) = (BTreeMap::new(), 0i64, 0i64);
            for (sk, sp) in by_s {
                let c = sp.floor_i64();
                if c > 0 {
                    total += c;
                    max_s = max_s.max(c);
                    counts.insert(sk, c);
                }
            }
            (
                mid.clone(),
                (
                    counts,
                    total,
                    max_s,
                    first_ord.get(&mid).copied().unwrap_or(usize::MAX),
                ),
            )
        })
        .collect()
}

fn same_realized_ev(
    a: (
        Salience,
        Articulation,
        Option<Rational>,
        Option<f64>,
        i64,
        SwingPolicy,
    ),
    b: (
        Salience,
        Articulation,
        Option<Rational>,
        Option<f64>,
        i64,
        SwingPolicy,
    ),
) -> bool {
    (
        a.0,
        a.1,
        a.2,
        a.3.unwrap_or_else(|| a.0.default_weight()).to_bits(),
        a.4,
        a.5,
    ) == (
        b.0,
        b.1,
        b.2,
        b.3.unwrap_or_else(|| b.0.default_weight()).to_bits(),
        b.4,
        b.5,
    )
}

/// `D1 = A`: Pure derived query returning deterministic phase-locked co-occurring sound-class
/// grooves across each `PulseEpoch` without mutating the persisted `C = 1` AST.
pub fn derive_composite_grooves(doc: &RhythmGrammarDoc) -> Vec<CompositeGroove> {
    let mut out = Vec::new();
    for el in &doc.base_timeline {
        let TimelineElement::PulseEpoch(ep) = el else {
            continue;
        };
        let two_bar_f = epoch_bar_q(ep).to_frac128() * Frac128::from_int(2);
        let mut buckets: BTreeMap<Rational, Vec<&MotifInstance>> = BTreeMap::new();
        for inst in &doc.base_l2.instances {
            if let Some(md) = doc.base_l2.motifs.get(&inst.motif_id)
                && inst.epoch_id == ep.id
                && inst.q_start < inst.q_end
                && md.length_q.num() > 0
            {
                let key = if (two_bar_f / md.length_q.to_frac128()).den == 1 {
                    Rational::ZERO
                } else {
                    md.length_q
                };
                buckets.entry(key).or_default().push(inst);
            }
        }
        for insts in buckets.into_values().filter(|v| v.len() >= 2) {
            let cuts: Vec<Rational> = insts
                .iter()
                .flat_map(|i| [i.q_start, i.q_end])
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect();
            let mut spans: Vec<(Rational, Rational, Vec<&MotifInstance>)> = Vec::new();
            for win in cuts.windows(2) {
                let (qa, qb) = (win[0], win[1]);
                let mut active: Vec<&MotifInstance> = insts
                    .iter()
                    .copied()
                    .filter(|i| i.q_start <= qa && qb <= i.q_end)
                    .collect();
                active.sort_by(|a, b| {
                    (
                        a.sound_id.as_deref(),
                        resolve_doc_layer(doc, a.layer, a.sound_id.as_deref()),
                        &a.motif_id,
                        &a.id,
                    )
                        .cmp(&(
                            b.sound_id.as_deref(),
                            resolve_doc_layer(doc, b.layer, b.sound_id.as_deref()),
                            &b.motif_id,
                            &b.id,
                        ))
                });
                let n_streams = active
                    .iter()
                    .map(|i| {
                        (
                            i.sound_id.as_deref(),
                            resolve_doc_layer(doc, i.layer, i.sound_id.as_deref()),
                        )
                    })
                    .collect::<BTreeSet<_>>()
                    .len();
                if n_streams < 2 {
                    continue;
                }
                if let Some(last) = spans.last_mut()
                    && last.1 == qa
                    && last.2.len() == active.len()
                    && last.2.iter().zip(&active).all(|(x, y)| x.id == y.id)
                {
                    last.1 = qb;
                } else {
                    spans.push((qa, qb, active));
                }
            }
            for (qa, qb, active) in spans {
                let (mut lcm_f, mut members, mut sig_items) =
                    (Frac128::ZERO, Vec::new(), Vec::new());
                for inst in active {
                    let md = &doc.base_l2.motifs[&inst.motif_id];
                    lcm_f = if lcm_f.num == 0 {
                        md.length_q.to_frac128()
                    } else {
                        lcm_frac(lcm_f, md.length_q.to_frac128())
                    };
                    let layer = resolve_doc_layer(doc, inst.layer, inst.sound_id.as_deref());
                    let phase_q = rat_rem_euclid(
                        Rational::from_frac_bounded(inst.q_origin.to_frac128() - qa.to_frac128())
                            .unwrap_or(Rational::ZERO),
                        md.length_q,
                    );
                    sig_items.push((
                        inst.sound_id.as_deref(),
                        layer,
                        inst.motif_id.as_str(),
                        phase_q,
                        inst.swing_policy,
                    ));
                    members.push(CompositeGrooveMember {
                        instance_id: inst.id.clone(),
                        sound_id: inst.sound_id.clone(),
                        layer,
                        motif_id: inst.motif_id.clone(),
                        length_q: md.length_q,
                        phase_offset_q: phase_q,
                        swing_policy: inst.swing_policy,
                    });
                }
                let cycle_length_q =
                    Rational::from_frac_bounded(lcm_f).unwrap_or(Rational::from_int(4));
                let sig_bytes =
                    serde_json::to_vec(&(cycle_length_q, &sig_items)).expect("serializes");
                out.push(CompositeGroove {
                    groove_id: format!("g_{}", &sha256_hex16(&sig_bytes)[..12]),
                    epoch_id: ep.id.clone(),
                    q_start: qa,
                    q_end: qb,
                    cycle_length_q,
                    members,
                });
            }
        }
    }
    out.sort_by(|a, b| {
        (&a.epoch_id, a.q_start, a.q_end, &a.groove_id).cmp(&(
            &b.epoch_id,
            b.q_start,
            b.q_end,
            &b.groove_id,
        ))
    });
    out
}

/// `D2 = A`: Pure derived query computing DAW variation relationships (`1 <= Δ_struct <= 3`)
/// across flat recurring `MotifDef`s and 1-shot `SparseRhythmEvent` turnaround cycles.
pub fn derive_variation_graph(doc: &RhythmGrammarDoc) -> VariationGraph {
    let reuse_map = compute_motif_reuse(doc);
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
    edges.sort_by(|a, b| {
        (a.delta_struct, &a.from_motif_id, &a.to_motif_id).cmp(&(
            b.delta_struct,
            &b.from_motif_id,
            &b.to_motif_id,
        ))
    });

    let mut sparse_turnarounds = Vec::new();
    for inst in &doc.base_l2.instances {
        let Some(md) = doc.base_l2.motifs.get(&inst.motif_id) else {
            continue;
        };
        if md.length_q.num() <= 0 || inst.q_end <= inst.q_start {
            continue;
        }
        let inst_layer = resolve_doc_layer(doc, inst.layer, inst.sound_id.as_deref());
        let (len_f, qo_f, m_slots) = (
            md.length_q.to_frac128(),
            inst.q_origin.to_frac128(),
            &slots_by_m[&inst.motif_id],
        );
        for cyc in ((inst.q_start.to_frac128() - qo_f) / len_f).ceil_i64()
            ..((inst.q_end.to_frac128() - qo_f) / len_f).floor_i64()
        {
            let orig_f = qo_f + len_f * Frac128::from_int(cyc);
            let (Ok(c_qs), Ok(c_qe)) = (
                Rational::from_frac_bounded(orig_f),
                Rational::from_frac_bounded(orig_f + len_f),
            ) else {
                continue;
            };
            let sp_ids: Vec<String> = doc
                .base_l2
                .sparse_events
                .iter()
                .filter(|sev| {
                    sev.epoch_id == inst.epoch_id
                        && sev.sound_id == inst.sound_id
                        && resolve_doc_layer(doc, sev.layer, sev.sound_id.as_deref()) == inst_layer
                        && c_qs <= sev.q
                        && sev.q < c_qe
                })
                .filter(|sev| {
                    let dq = rat_rem_euclid(
                        Rational::from_frac_bounded(sev.q.to_frac128() - orig_f)
                            .unwrap_or(Rational::ZERO),
                        md.length_q,
                    );
                    let rel = sev.resolves_beat_q.and_then(|r| {
                        Rational::from_frac_bounded(r.to_frac128() - sev.q.to_frac128()).ok()
                    });
                    let base = m_slots.get(&dq).filter(|s| s.1 != Articulation::Rest);
                    match sev.articulation {
                        Articulation::Mute | Articulation::Rest => base.is_some(),
                        Articulation::Hit | Articulation::Anticipate => {
                            base != Some(&(sev.salience, sev.articulation, rel))
                        }
                    }
                })
                .map(|s| s.id.clone())
                .collect();
            if (1..=3).contains(&sp_ids.len()) {
                sparse_turnarounds.push(SparseCycleVariation {
                    instance_id: inst.id.clone(),
                    epoch_id: inst.epoch_id.clone(),
                    sound_id: inst.sound_id.clone(),
                    motif_id: inst.motif_id.clone(),
                    cycle_q_start: c_qs,
                    cycle_q_end: c_qe,
                    delta_struct: sp_ids.len(),
                    sparse_event_ids: sp_ids,
                });
            }
        }
    }
    VariationGraph {
        motifs,
        edges,
        sparse_turnarounds,
    }
}

/// Validates Canonical Normal Form (`CNF-1'`–`CNF-8'`) uniqueness invariants (`F01`–`F08`).
pub fn validate_cnf(doc: &RhythmGrammarDoc) -> Vec<String> {
    let mut errs = validate(doc);
    if !errs.is_empty() {
        return errs;
    }
    let (_, ep_info) = epoch_table(doc);
    let slots_by_m: BTreeMap<String, StructMap> = doc
        .base_l2
        .motifs
        .iter()
        .map(|(k, md)| (k.clone(), motif_struct_slots(md)))
        .collect();
    let reuse_map = compute_motif_reuse(doc);

    let mut seen_bodies: HashMap<Vec<u8>, String> = HashMap::new();
    for (mid, md) in &doc.base_l2.motifs {
        let (_, total, max_s, ord) = &reuse_map[mid];
        if *ord == usize::MAX || *total == 0 {
            errs.push(format!("CNF-4: orphan motif '{mid}'"));
        } else if *max_s < 2 {
            errs.push(format!(
                "CNF-5.3 F08: motif '{mid}' max_per_sound_cycles={max_s} < 2"
            ));
        }
        let mut norm_evs = md.events.clone();
        norm_evs.sort_by_key(|a| (a.dq, a.articulation));
        let body = serde_json::to_vec(&(md.length_q, md.lead_in_q, norm_evs)).unwrap_or_default();
        if let Some(prev_mid) = seen_bodies.insert(body, mid.clone()) {
            errs.push(format!(
                "CNF-4: duplicate motif body '{mid}' == '{prev_mid}'"
            ));
        }
        let ref_bq = doc
            .base_l2
            .instances
            .iter()
            .find(|i| &i.motif_id == mid)
            .and_then(|i| ep_info.get(&i.epoch_id))
            .map(|r| r.3);
        if !is_aperiodic_slots(md.length_q, ref_bq, &slots_by_m[mid]) {
            errs.push(format!(
                "CNF-3.1: motif '{mid}' (lengthQ={}) is periodic",
                md.length_q
            ));
        }
        if md.lead_in_q.num() < 0 || md.events.iter().any(|e| e.dq.num() < 0) {
            for e in md.events.iter().filter(|e| e.dq.num() < 0) {
                if e.dq < md.lead_in_q
                    || e.articulation != Articulation::Anticipate
                    || e.resolves_dq != Some(Rational::ZERO)
                {
                    errs.push(format!(
                        "CNF-3.3 F03: motif '{mid}' invalid negative dq={}",
                        e.dq
                    ));
                }
            }
            let realized = doc
                .base_l2
                .instances
                .iter()
                .filter(|i| &i.motif_id == mid)
                .any(|inst| {
                    let Some(&(_, q_ep_min, _, _, cont)) = ep_info.get(&inst.epoch_id) else {
                        return false;
                    };
                    let (len_f, qs_f, qo_f, lead_f) = (
                        md.length_q.to_frac128(),
                        inst.q_start.to_frac128(),
                        inst.q_origin.to_frac128(),
                        md.lead_in_q.to_frac128(),
                    );
                    let orig0 =
                        qo_f + len_f * Frac128::from_int(((qs_f - qo_f) / len_f).ceil_i64());
                    md.events.iter().any(|me| {
                        let qp = orig0 + me.dq.to_frac128();
                        me.dq.num() < 0
                            && qs_f + lead_f <= qp
                            && qp < qs_f
                            && (qp >= q_ep_min.to_frac128() || cont)
                    })
                });
            if !realized {
                errs.push(format!("CNF-3.3 F03: motif '{mid}' negative leadInQ={} has zero realized pre-qStart pickups", md.lead_in_q));
            }
        }
    }

    for inst in &doc.base_l2.instances {
        let (Some(md), Some(&(_, _, _, bq, _))) = (
            doc.base_l2.motifs.get(&inst.motif_id),
            ep_info.get(&inst.epoch_id),
        ) else {
            continue;
        };
        let ratio = md.length_q.to_frac128() / bq.to_frac128();
        if ratio.den == 1 && ratio.num > 2 {
            errs.push(format!(
                "CNF-3.3 F01: motif '{}' lengthQ={} > 2*barQ ({bq})",
                md.id, md.length_q
            ));
        } else if ratio.den == 1 && ratio.num == 2 {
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
            if delta_struct_count(&h0, &h1) <= 2 {
                errs.push(format!(
                    "CNF-3.3 F01: 2-bar motif '{}' halves within delta_struct <= 2",
                    md.id
                ));
            }
            if doc.base_l2.motifs.values().any(|o| {
                o.id != md.id
                    && o.length_q == bq
                    && (slots_by_m[&o.id] == h0 || slots_by_m[&o.id] == h1)
            }) {
                errs.push(format!(
                    "CNF-3.3 F01: 2-bar motif '{}' has recurring 1-bar half",
                    md.id
                ));
            }
        }
    }

    let mut insts_by_stream: BTreeMap<(&str, String), Vec<&MotifInstance>> = BTreeMap::new();
    for inst in &doc.base_l2.instances {
        let sk = sound_bucket_key(
            inst.sound_id.as_deref(),
            resolve_doc_layer(doc, inst.layer, inst.sound_id.as_deref()),
        );
        insts_by_stream
            .entry((inst.epoch_id.as_str(), sk))
            .or_default()
            .push(inst);
    }
    for ((eid, sk), mut list) in insts_by_stream {
        list.sort_by_key(|a| (a.q_start, a.q_end));
        for p in list.windows(2) {
            if p[0].q_end > p[1].q_start {
                errs.push(format!(
                    "CNF-1.2: overlapping instances '{}' and '{}' on ({eid}, {sk})",
                    p[0].id, p[1].id
                ));
            } else if p[0].q_end == p[1].q_start
                && p[0].motif_id == p[1].motif_id
                && p[0].swing_policy == p[1].swing_policy
            {
                let lq = doc.base_l2.motifs[&p[0].motif_id].length_q;
                if rat_rem_euclid(p[0].q_origin, lq) == rat_rem_euclid(p[1].q_origin, lq) {
                    errs.push(format!(
                        "CNF-2.2: uncoalesced instances '{}' and '{}'",
                        p[0].id, p[1].id
                    ));
                }
            }
        }
    }

    let sw_by_ep = build_swing_index(&doc.base_l2.time_fields);
    let (half_q, two_thirds) = (
        Rational::new_raw(1, 2).expect("1/2"),
        Rational::new_raw(2, 3).expect("2/3"),
    );
    for inst in &doc.base_l2.instances {
        let has_sw = doc.base_l2.time_fields.iter().any(|tf| {
            tf.epoch_id == inst.epoch_id
                && tf.q_start < inst.q_end
                && tf.q_end > inst.q_start
                && tf.swing.is_some_and(|s| s.ratio != half_q)
        });
        match inst.swing_policy {
            SwingPolicy::Straight if !has_sw => {
                errs.push(format!("CNF-6c F05: redundant Straight on '{}'", inst.id))
            }
            SwingPolicy::Override(sw) if sw.ratio == half_q => {
                errs.push(format!("CNF-6c F05: Override(50%) on '{}'", inst.id))
            }
            SwingPolicy::Override(sw)
                if active_swing(&sw_by_ep, &inst.epoch_id, inst.q_start) == Some(sw) =>
            {
                errs.push(format!(
                    "CNF-6c F05: Override matches active swing on '{}'",
                    inst.id
                ));
            }
            _ => {}
        }
    }

    type StreamKey = (String, String);
    let mut motif_emits = HashMap::new();
    let mut stream_2_3_cells: HashMap<(StreamKey, i64, i64), Vec<Frac128>> = HashMap::new();
    let mut record_2_3 =
        |sk: StreamKey, eid: &str, q: Rational, pol: SwingPolicy, errs: &mut Vec<String>| {
            if let Some(sw) = effective_swing(&sw_by_ep, eid, q, pol)
                && sw.ratio == two_thirds
            {
                let qg = q.to_frac128() * Frac128::from_int(sw.grid_div);
                if is_pow2_i128(qg.den) && qg.den > 2 {
                    errs.push(format!(
                        "CNF-6a F02: sub-cell binary q={q} under ratio=2/3 (gridDiv={})",
                        sw.grid_div
                    ));
                }
                let c = qg.floor_i64();
                stream_2_3_cells
                    .entry((sk, sw.grid_div, c))
                    .or_default()
                    .push(qg - Frac128::from_int(c));
            }
        };

    let mut sparse_by_key: HashMap<(StreamKey, Rational), &SparseRhythmEvent> = HashMap::new();
    let mut sparse_by_stream: HashMap<StreamKey, BTreeMap<Rational, &SparseRhythmEvent>> =
        HashMap::new();
    for sev in &doc.base_l2.sparse_events {
        let sk = (
            sev.epoch_id.clone(),
            sound_bucket_key(
                sev.sound_id.as_deref(),
                resolve_doc_layer(doc, sev.layer, sev.sound_id.as_deref()),
            ),
        );
        if sparse_by_key.insert((sk.clone(), sev.q), sev).is_some() {
            errs.push(format!(
                "CNF-1.2: duplicate sparseEvents at ({}, {}, q={})",
                sk.0, sk.1, sev.q
            ));
        }
        sparse_by_stream
            .entry(sk.clone())
            .or_default()
            .insert(sev.q, sev);
        if !matches!(sev.articulation, Articulation::Mute | Articulation::Rest) {
            record_2_3(sk, &sev.epoch_id, sev.q, sev.swing_policy, &mut errs);
        }
    }

    for inst in &doc.base_l2.instances {
        let Some(md) = doc.base_l2.motifs.get(&inst.motif_id) else {
            continue;
        };
        if md.length_q.num() <= 0 {
            continue;
        }
        let sk = (
            inst.epoch_id.clone(),
            sound_bucket_key(
                inst.sound_id.as_deref(),
                resolve_doc_layer(doc, inst.layer, inst.sound_id.as_deref()),
            ),
        );
        let (len_f, qo_f, qs_f, qe_f, lead_f) = (
            md.length_q.to_frac128(),
            inst.q_origin.to_frac128(),
            inst.q_start.to_frac128(),
            inst.q_end.to_frac128(),
            md.lead_in_q.to_frac128(),
        );
        for cyc in ((qs_f - qo_f) / len_f).floor_i64()..=((qe_f - qo_f - lead_f) / len_f).ceil_i64()
        {
            let orig_f = qo_f + len_f * Frac128::from_int(cyc);
            let (mut attacks, mut muted_or_mod, mut cyc_qs) = (0usize, 0usize, BTreeSet::new());
            for me in &md.events {
                let qp_f = orig_f + me.dq.to_frac128();
                if qp_f < qs_f + lead_f || qp_f >= qe_f {
                    continue;
                }
                let Ok(qp) = Rational::from_frac_bounded(qp_f) else {
                    continue;
                };
                if ep_info.get(&inst.epoch_id).is_some_and(|r| qp < r.1) {
                    continue;
                }
                let res_q = me
                    .resolves_dq
                    .and_then(|rdq| Rational::from_frac_bounded(orig_f + rdq.to_frac128()).ok());
                motif_emits.insert(
                    (sk.clone(), qp),
                    (
                        me.salience,
                        me.articulation,
                        res_q,
                        me.weight,
                        me.offset_us,
                        inst.swing_policy,
                    ),
                );
                if me.articulation != Articulation::Rest {
                    attacks += 1;
                    cyc_qs.insert(qp);
                    if let Some(sev) = sparse_by_key.get(&(sk.clone(), qp)) {
                        if matches!(sev.articulation, Articulation::Mute | Articulation::Rest)
                            || (sev.salience, sev.articulation, sev.resolves_beat_q)
                                != (me.salience, me.articulation, res_q)
                        {
                            muted_or_mod += 1;
                        }
                    } else {
                        record_2_3(sk.clone(), &inst.epoch_id, qp, inst.swing_policy, &mut errs);
                    }
                }
            }
            if qs_f <= orig_f
                && orig_f + len_f <= qe_f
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
                    errs.push(format!(
                        "CNF-5.2 F08: instance '{}' cycle q={c_qs} delta_struct={} > 2",
                        inst.id,
                        muted_or_mod + added
                    ));
                }
                if attacks > 0
                    && attacks.saturating_sub(muted_or_mod) < 1usize.max(attacks.div_ceil(2))
                {
                    errs.push(format!(
                        "CNF-5.2 F08: instance '{}' cycle q={c_qs} insufficient surviving hits",
                        inst.id
                    ));
                }
            }
        }
    }

    for ((sk, q), sev) in &sparse_by_key {
        match motif_emits.get(&(sk.clone(), *q)) {
            None if sev.articulation == Articulation::Mute => errs.push(format!(
                "CNF-5.1: no-op Mute sparseEvent '{}' at q={q}",
                sev.id
            )),
            Some(&m_ev)
                if same_realized_ev(
                    (
                        sev.salience,
                        sev.articulation,
                        sev.resolves_beat_q,
                        sev.weight,
                        sev.offset_us,
                        sev.swing_policy,
                    ),
                    m_ev,
                ) =>
            {
                errs.push(format!("CNF-5.1: no-op sparseEvent '{}' at q={q}", sev.id));
            }
            _ => {}
        }
    }

    let (rem_2_3, rem_1_2) = (Frac128::new(2, 3), Frac128::new(1, 2));
    for (((eid, sk), g, cell), rems) in stream_2_3_cells {
        let has_partner = rems.iter().any(|r| r.den % 3 == 0 && *r != rem_2_3);
        if !has_partner && rems.contains(&rem_2_3) {
            errs.push(format!(
                "CNF-6a F02: bare 2/3 in ({eid}, {sk}, g={g}, cell={cell})"
            ));
        }
        if has_partner && rems.contains(&rem_1_2) {
            errs.push(format!(
                "CNF-6a F02: mixed 1/2 and 1/3 in ({eid}, {sk}, g={g}, cell={cell})"
            ));
        }
    }
    errs
}

#[derive(Debug, Clone, PartialEq)]
struct StreamEv {
    q: Rational,
    salience: Salience,
    articulation: Articulation,
    resolves_beat_q: Option<Rational>,
    resolves_epoch_id: Option<String>,
    weight: Option<f64>,
    offset_us: i64,
    swing_policy: SwingPolicy,
}

impl StreamEv {
    fn to_sparse(
        &self,
        seq: &mut usize,
        eid: &str,
        layer: VoiceLayer,
        sid: &Option<String>,
    ) -> SparseRhythmEvent {
        let id = format!("sp_{}", *seq);
        *seq += 1;
        SparseRhythmEvent {
            id,
            epoch_id: eid.to_string(),
            q: self.q,
            layer,
            sound_id: sid.clone(),
            swing_policy: self.swing_policy,
            salience: self.salience,
            articulation: self.articulation,
            resolves_beat_q: self.resolves_beat_q,
            resolves_epoch_id: self.resolves_epoch_id.clone(),
            weight: self.weight,
            offset_us: self.offset_us,
        }
    }
}

type StreamId = (String, Option<String>, VoiceLayer);
type SkelKey = (Rational, StructMap);

#[derive(Clone)]
struct BarCell {
    q_start: Rational,
    q_end: Rational,
    bar_q: Rational,
    is_full: bool,
    swing_policy: SwingPolicy,
    full_slots: StructMap,
    raw_evs: Vec<StreamEv>,
}

#[allow(clippy::too_many_arguments)]
fn segment_stream_dp(
    sid: &StreamId,
    cells: &[BarCell],
    new_motifs: &BTreeMap<String, MotifDef>,
    skel_to_mid: &BTreeMap<SkelKey, String>,
    has_sources: bool,
    inst_seq: &mut usize,
    sp_seq: &mut usize,
    new_insts: &mut Vec<MotifInstance>,
    new_sparse: &mut Vec<SparseRhythmEvent>,
) {
    let n = cells.len();
    if n == 0 {
        return;
    }
    let bf = cells[0].bar_q.to_frac128();
    let cand_1bar: Vec<(&String, &MotifDef, StructMap, i64)> = new_motifs
        .iter()
        .filter_map(|(mid, md)| {
            let mult = bf / md.length_q.to_frac128();
            (mult.den == 1 && mult.num >= 1)
                .then(|| (mid, md, motif_struct_slots(md), mult.num as i64))
        })
        .collect();
    let cand_2bar: Vec<(&String, StructMap)> = new_motifs
        .iter()
        .filter(|(_, md)| md.length_q.to_frac128() == bf * Frac128::from_int(2))
        .map(|(mid, md)| (mid, motif_struct_slots(md)))
        .collect();

    type DpKey = (usize, usize, Vec<(Frac128, Frac128, String)>);
    #[derive(Clone)]
    enum Act {
        Raw(usize),
        Run(usize, String, SwingPolicy),
    }
    let (mut dp_cost, mut dp_act) = (vec![None::<DpKey>; n + 1], vec![None::<Act>; n + 1]);
    dp_cost[n] = Some((0, 0, Vec::new()));

    for i in (0..n).rev() {
        let (t_tail, ni_tail, v_tail) = dp_cost[i + 1].clone().unwrap();
        let mut best_k: DpKey = (t_tail + cells[i].raw_evs.len(), ni_tail, v_tail);
        let mut best_a = Act::Raw(i + 1);
        let c_i = &cells[i];
        let mut consider_run = |j: usize, sp_cost: usize, mid: &str| {
            let (t_r, ni_r, v_r) = dp_cost[j].clone().unwrap();
            let mut cv = vec![(
                -cells[j - 1].q_end.to_frac128(),
                c_i.q_start.to_frac128(),
                mid.to_string(),
            )];
            cv.extend(v_r);
            let ck = (1 + sp_cost + t_r, 1 + ni_r, cv);
            if ck < best_k {
                best_k = ck;
                best_a = Act::Run(j, mid.to_string(), c_i.swing_policy);
            }
        };
        if c_i.is_full {
            for &(mid, md, ref m_sub, mult) in &cand_1bar {
                let sub_att = m_sub.values().filter(|s| s.1 != Articulation::Rest).count();
                if sub_att == 0 {
                    continue;
                }
                let (min_surv, sub_f, mut sp_acc) = (
                    1usize.max(sub_att.div_ceil(2)),
                    md.length_q.to_frac128(),
                    0usize,
                );
                for j in (i + 1)..=n {
                    let cj = &cells[j - 1];
                    if (j > i + 1 && cells[j - 2].q_end != cj.q_start)
                        || !cj.is_full
                        || cj.swing_policy != c_i.swing_policy
                        || skel_to_mid
                            .get(&(cj.bar_q, cj.full_slots.clone()))
                            .is_some_and(|ex| ex != mid)
                    {
                        break;
                    }
                    let (mut bar_ds, mut ok) = (0usize, true);
                    for m in 0..mult {
                        let lo_f = sub_f * Frac128::from_int(m);
                        let sub_act: StructMap = cj
                            .full_slots
                            .iter()
                            .filter(|&(&dq, _)| {
                                lo_f <= dq.to_frac128() && dq.to_frac128() < lo_f + sub_f
                            })
                            .filter_map(|(&dq, &s)| {
                                Some((Rational::from_frac_bounded(dq.to_frac128() - lo_f).ok()?, s))
                            })
                            .collect();
                        let (ad, rm, mo) = struct_diff(m_sub, &sub_act);
                        let ds = ad.len() + rm.len() + mo.len();
                        if ds > 2 || sub_att.saturating_sub(rm.len() + mo.len()) < min_surv {
                            ok = false;
                            break;
                        }
                        bar_ds += ds;
                    }
                    if !ok {
                        break;
                    }
                    sp_acc += bar_ds;
                    consider_run(j, sp_acc, mid);
                }
            }
            for &(mid, ref m2_slots) in &cand_2bar {
                let mut j = i;
                while j + 1 < n {
                    let (b0, b1) = (&cells[j], &cells[j + 1]);
                    if (j > i && cells[j - 1].q_end != b0.q_start)
                        || !b0.is_full
                        || !b1.is_full
                        || b0.q_end != b1.q_start
                        || b0.swing_policy != c_i.swing_policy
                        || b1.swing_policy != c_i.swing_policy
                        || &combine_2bar_slots(&b0.full_slots, &b1.full_slots, bf) != m2_slots
                    {
                        break;
                    }
                    j += 2;
                    consider_run(j, 0, mid);
                }
            }
        }
        dp_cost[i] = Some(best_k);
        dp_act[i] = Some(best_a);
    }

    let wire_layer = if has_sources && sid.1.is_some() {
        VoiceLayer::Pulse
    } else {
        sid.2
    };
    let mut cur = 0;
    while cur < n {
        match dp_act[cur].clone().unwrap() {
            Act::Raw(nxt) => {
                for ev in cells[cur..nxt].iter().flat_map(|c| &c.raw_evs) {
                    new_sparse.push(ev.to_sparse(sp_seq, &sid.0, wire_layer, &sid.1));
                }
                cur = nxt;
            }
            Act::Run(next_i, mid, pol) => {
                let (qs, qe) = (cells[cur].q_start, cells[next_i - 1].q_end);
                new_insts.push(MotifInstance {
                    id: format!("mi_{}", *inst_seq),
                    epoch_id: sid.0.clone(),
                    motif_id: mid.clone(),
                    q_start: qs,
                    q_end: qe,
                    layer: wire_layer,
                    q_origin: qs,
                    sound_id: sid.1.clone(),
                    swing_policy: pol,
                });
                *inst_seq += 1;
                let md = &new_motifs[&mid];
                let (len_f, qs_f, qe_f) =
                    (md.length_q.to_frac128(), qs.to_frac128(), qe.to_frac128());
                let mut expected: BTreeMap<Rational, (&MotifEvent, Option<Rational>)> =
                    BTreeMap::new();
                for c in 0..((qe_f - qs_f) / len_f).floor_i64() {
                    let orig_f = qs_f + len_f * Frac128::from_int(c);
                    for me in &md.events {
                        if let Ok(qp) = Rational::from_frac_bounded(orig_f + me.dq.to_frac128()) {
                            let rq = me.resolves_dq.and_then(|r| {
                                Rational::from_frac_bounded(orig_f + r.to_frac128()).ok()
                            });
                            expected.insert(qp, (me, rq));
                        }
                    }
                }
                let actual: BTreeMap<Rational, &StreamEv> = cells[cur..next_i]
                    .iter()
                    .flat_map(|c| &c.raw_evs)
                    .map(|e| (e.q, e))
                    .collect();
                for (&qp, &(me, _)) in &expected {
                    if !actual.contains_key(&qp) && me.articulation != Articulation::Rest {
                        let id = format!("sp_{}", *sp_seq);
                        *sp_seq += 1;
                        new_sparse.push(SparseRhythmEvent {
                            id,
                            epoch_id: sid.0.clone(),
                            q: qp,
                            layer: wire_layer,
                            sound_id: sid.1.clone(),
                            swing_policy: pol,
                            articulation: Articulation::Mute,
                            ..Default::default()
                        });
                    }
                }
                for (&qp, ev) in &actual {
                    let ev_t = (
                        ev.salience,
                        ev.articulation,
                        ev.resolves_beat_q,
                        ev.weight,
                        ev.offset_us,
                        ev.swing_policy,
                    );
                    if expected.get(&qp).is_none_or(|&(me, rq)| {
                        !same_realized_ev(
                            ev_t,
                            (
                                me.salience,
                                me.articulation,
                                rq,
                                me.weight,
                                me.offset_us,
                                pol,
                            ),
                        )
                    }) {
                        new_sparse.push(ev.to_sparse(sp_seq, &sid.0, wire_layer, &sid.1));
                    }
                }
                cur = next_i;
            }
        }
    }
}

/// Canonicalizes `doc.base_l2` into `D1 = A` (strict `C = 1`) + `D2 = A` (flat `reuse >= 2`
/// content-addressed `MotifDef`s) closing `F01`, `F02`, `F03`, `F05`, `F06`, `F07`, and `F08`.
pub fn canonicalize_l2(doc: &RhythmGrammarDoc) -> RhythmGrammarDoc {
    let mut out = doc.clone();
    let sw_by_ep = build_swing_index(&doc.base_l2.time_fields);
    let (half_q, two_thirds) = (
        Rational::new_raw(1, 2).expect("1/2"),
        Rational::new_raw(2, 3).expect("2/3"),
    );
    let (ep_order, ep_bounds) = epoch_table(doc);

    let mut stream_map: BTreeMap<StreamId, BTreeMap<Rational, StreamEv>> = BTreeMap::new();
    let mut preserved_polymetric = Vec::new();

    for inst in &doc.base_l2.instances {
        let (Some(md), Some(&(ep, q_ep_min, q_ep_max, bq, _))) = (
            doc.base_l2.motifs.get(&inst.motif_id),
            ep_bounds.get(&inst.epoch_id),
        ) else {
            continue;
        };
        if md.length_q.num() <= 0 || inst.q_end <= inst.q_start {
            continue;
        }
        if (md.length_q.to_frac128() / bq.to_frac128()).den != 1
            && (bq.to_frac128() / md.length_q.to_frac128()).den != 1
        {
            let mut p_inst = inst.clone();
            if !doc.base_l2.sources.is_empty() && p_inst.sound_id.is_some() {
                p_inst.layer = VoiceLayer::Pulse;
            }
            preserved_polymetric.push(p_inst);
            continue;
        }
        let layer = resolve_doc_layer(doc, inst.layer, inst.sound_id.as_deref());
        let ev_table = stream_map
            .entry((inst.epoch_id.clone(), inst.sound_id.clone(), layer))
            .or_default();
        let (len_f, qo_f, qs_f, qe_f, lead_f) = (
            md.length_q.to_frac128(),
            inst.q_origin.to_frac128(),
            inst.q_start.to_frac128(),
            inst.q_end.to_frac128(),
            md.lead_in_q.to_frac128(),
        );
        let has_neg_ant_0 = md.events.iter().any(|e| {
            e.dq.num() < 0
                && e.articulation == Articulation::Anticipate
                && e.resolves_dq == Some(Rational::ZERO)
        });
        for cyc in ((qs_f - qo_f) / len_f).floor_i64()..=((qe_f - qo_f - lead_f) / len_f).ceil_i64()
        {
            let orig_f = qo_f + len_f * Frac128::from_int(cyc);
            let skip_rest0 = has_neg_ant_0
                && orig_f == q_ep_min.to_frac128()
                && ep.junction_from_prev != Junction::Continuous;
            for me in &md.events {
                let qp_f = orig_f + me.dq.to_frac128();
                if qp_f >= qs_f + lead_f
                    && qp_f < qe_f
                    && qp_f >= q_ep_min.to_frac128()
                    && qp_f <= q_ep_max.to_frac128()
                    && !(skip_rest0 && me.dq.is_zero() && me.articulation == Articulation::Rest)
                    && let Ok(qp) = Rational::from_frac_bounded(qp_f)
                {
                    ev_table.insert(
                        qp,
                        StreamEv {
                            q: qp,
                            salience: me.salience,
                            articulation: me.articulation,
                            resolves_beat_q: me.resolves_dq.and_then(|rdq| {
                                Rational::from_frac_bounded(orig_f + rdq.to_frac128()).ok()
                            }),
                            resolves_epoch_id: None,
                            weight: me.weight,
                            offset_us: me.offset_us,
                            swing_policy: inst.swing_policy,
                        },
                    );
                }
            }
        }
    }

    for sev in doc
        .base_l2
        .sparse_events
        .iter()
        .filter(|s| ep_bounds.contains_key(&s.epoch_id))
    {
        let layer = resolve_doc_layer(doc, sev.layer, sev.sound_id.as_deref());
        let ev_table = stream_map
            .entry((sev.epoch_id.clone(), sev.sound_id.clone(), layer))
            .or_default();
        if sev.articulation == Articulation::Mute {
            ev_table.remove(&sev.q);
        } else {
            ev_table.insert(
                sev.q,
                StreamEv {
                    q: sev.q,
                    salience: sev.salience,
                    articulation: sev.articulation,
                    resolves_beat_q: sev.resolves_beat_q,
                    resolves_epoch_id: sev.resolves_epoch_id.clone(),
                    weight: sev.weight,
                    offset_us: sev.offset_us,
                    swing_policy: sev.swing_policy,
                },
            );
        }
    }

    let (rem_2_3, rem_1_2) = (Frac128::new(2, 3), Frac128::new(1, 2));
    for ((eid, _, _), ev_table) in &mut stream_map {
        let mut stage1: Vec<StreamEv> = std::mem::take(ev_table).into_values().collect();
        for ev in &mut stage1 {
            let enc_sw = active_swing(&sw_by_ep, eid, ev.q);
            ev.swing_policy = match ev.swing_policy {
                SwingPolicy::Straight if enc_sw.is_none_or(|s| s.ratio == half_q) => {
                    SwingPolicy::Inherit
                }
                SwingPolicy::Override(sw) if Some(sw) == enc_sw => SwingPolicy::Inherit,
                SwingPolicy::Override(sw) if sw.ratio == half_q => {
                    if enc_sw.is_some_and(|s| s.ratio != half_q) {
                        SwingPolicy::Straight
                    } else {
                        SwingPolicy::Inherit
                    }
                }
                other => other,
            };
            if let Some(sw) = effective_swing(&sw_by_ep, eid, ev.q, ev.swing_policy)
                && sw.ratio == two_thirds
            {
                let (q_f, g_f) = (ev.q.to_frac128(), Frac128::from_int(sw.grid_div));
                let qg = q_f * g_f;
                if is_pow2_i128(qg.den) && qg.den > 2 {
                    let qf = Frac128::from_int(q_f.floor_i64());
                    if let Ok(nq) =
                        Rational::from_frac_bounded(qf + swing_warp_frac(q_f - qf, Some(&sw)))
                    {
                        ev.q = nq;
                    }
                }
            }
        }
        let mut cell_rems: HashMap<(i64, i64), Vec<Frac128>> = HashMap::new();
        for ev in stage1
            .iter()
            .filter(|e| e.articulation != Articulation::Rest)
        {
            if let Some(sw) = effective_swing(&sw_by_ep, eid, ev.q, ev.swing_policy)
                && sw.ratio == two_thirds
            {
                let qg = ev.q.to_frac128() * Frac128::from_int(sw.grid_div);
                let c = qg.floor_i64();
                cell_rems
                    .entry((sw.grid_div, c))
                    .or_default()
                    .push(qg - Frac128::from_int(c));
            }
        }
        for mut ev in stage1 {
            if ev.articulation != Articulation::Rest
                && let Some(sw) = effective_swing(&sw_by_ep, eid, ev.q, ev.swing_policy)
                && sw.ratio == two_thirds
            {
                let g_f = Frac128::from_int(sw.grid_div);
                let qg = ev.q.to_frac128() * g_f;
                let c = qg.floor_i64();
                let rem = qg - Frac128::from_int(c);
                let has_p = cell_rems
                    .get(&(sw.grid_div, c))
                    .is_some_and(|rs| rs.iter().any(|r| r.den % 3 == 0 && *r != rem_2_3));
                let tgt = if !has_p && rem == rem_2_3 {
                    Some(rem_1_2)
                } else if has_p && rem == rem_1_2 {
                    Some(rem_2_3)
                } else {
                    None
                };
                if let Some(t) = tgt
                    && let Ok(nq) = Rational::from_frac_bounded((Frac128::from_int(c) + t) / g_f)
                {
                    ev.q = nq;
                }
            }
            ev_table.insert(ev.q, ev);
        }
    }

    let mut bar_streams: BTreeMap<StreamId, Vec<BarCell>> = BTreeMap::new();
    for (sid, ev_table) in &stream_map {
        let &(ep, q_min, q_max, bq, _) = &ep_bounds[&sid.0];
        let (bf, mod_f) = (
            bq.to_frac128(),
            Frac128::from_int(ep.gauge.downbeat_mod_q.unwrap_or(0)),
        );
        let mut cells = Vec::new();
        for k in ((q_min.to_frac128() - mod_f) / bf).floor_i64()
            ..((q_max.to_frac128() - mod_f) / bf).ceil_i64()
        {
            let cs_f = (mod_f + bf * Frac128::from_int(k)).max(q_min.to_frac128());
            let ce_f = (mod_f + bf * Frac128::from_int(k + 1)).min(q_max.to_frac128());
            if cs_f >= ce_f {
                continue;
            }
            let (Ok(cs), Ok(ce)) = (
                Rational::from_frac_bounded(cs_f),
                Rational::from_frac_bounded(ce_f),
            ) else {
                continue;
            };
            let raw_evs: Vec<StreamEv> = ev_table
                .range(cs..ce)
                .filter(|(_, e)| e.resolves_epoch_id.is_none())
                .map(|(_, e)| e.clone())
                .collect();
            let pol = raw_evs
                .first()
                .map_or(SwingPolicy::Inherit, |e| e.swing_policy);
            let is_full = ce_f - cs_f == bf && raw_evs.iter().all(|e| e.swing_policy == pol);
            let mut full_slots = StructMap::new();
            if is_full {
                for e in raw_evs
                    .iter()
                    .filter(|e| e.articulation != Articulation::Rest || e.q.is_integer())
                {
                    let dq = Rational::from_frac_bounded(e.q.to_frac128() - cs_f)
                        .unwrap_or(Rational::ZERO);
                    let rel = e.resolves_beat_q.and_then(|r| {
                        Rational::from_frac_bounded(r.to_frac128() - e.q.to_frac128()).ok()
                    });
                    full_slots.insert(dq, (e.salience, e.articulation, rel));
                }
            }
            cells.push(BarCell {
                q_start: cs,
                q_end: ce,
                bar_q: bq,
                is_full,
                swing_policy: pol,
                full_slots,
                raw_evs,
            });
        }
        bar_streams.insert(sid.clone(), cells);
    }

    let try_2bar = |cells: &[BarCell], idx: usize| -> Option<(SkelKey, SkelKey, SkelKey)> {
        let (c0, c1) = (cells.get(idx)?, cells.get(idx + 1)?);
        if !c0.is_full
            || !c1.is_full
            || c0.q_end != c1.q_start
            || c0.swing_policy != c1.swing_policy
        {
            return None;
        }
        if c0.full_slots.is_empty()
            || c1.full_slots.is_empty()
            || delta_struct_count(&c0.full_slots, &c1.full_slots) <= 2
        {
            return None;
        }
        let bf = c0.bar_q.to_frac128();
        let len2 = Rational::from_frac_bounded(bf * Frac128::from_int(2)).ok()?;
        let s2 = combine_2bar_slots(&c0.full_slots, &c1.full_slots, bf);
        is_aperiodic_slots(len2, Some(c0.bar_q), &s2).then(|| {
            (
                (len2, s2),
                (c0.bar_q, c0.full_slots.clone()),
                (c1.bar_q, c1.full_slots.clone()),
            )
        })
    };

    let mut cand_2bar_counts: BTreeMap<(SkelKey, SkelKey, SkelKey), BTreeMap<String, i64>> =
        BTreeMap::new();
    let mut unpaired_1bar: BTreeMap<SkelKey, BTreeMap<String, i64>> = BTreeMap::new();
    for (sid, cells) in &bar_streams {
        let (skey, mut idx) = (sound_bucket_key(sid.1.as_deref(), sid.2), 0);
        while idx < cells.len() {
            if let Some(triple) = try_2bar(cells, idx) {
                *cand_2bar_counts
                    .entry(triple)
                    .or_default()
                    .entry(skey.clone())
                    .or_insert(0) += 1;
                idx += 2;
            } else {
                if cells[idx].is_full && !cells[idx].full_slots.is_empty() {
                    *unpaired_1bar
                        .entry((cells[idx].bar_q, cells[idx].full_slots.clone()))
                        .or_default()
                        .entry(skey.clone())
                        .or_insert(0) += 1;
                }
                idx += 1;
            }
        }
    }

    let promoted_2bar: BTreeSet<SkelKey> = cand_2bar_counts
        .into_iter()
        .filter(|((_, k0, k1), by_s)| {
            by_s.values().any(|&c| c >= 2)
                && !unpaired_1bar
                    .get(k0)
                    .is_some_and(|m| m.values().any(|&c| c >= 2))
                && !unpaired_1bar
                    .get(k1)
                    .is_some_and(|m| m.values().any(|&c| c >= 2))
        })
        .map(|((k2, _, _), _)| k2)
        .collect();
    let mut promoted = promoted_2bar.clone();
    let mut final_1bar: BTreeMap<SkelKey, BTreeMap<String, i64>> = BTreeMap::new();
    let mut skel_offs: BTreeMap<(SkelKey, Rational), Vec<i64>> = BTreeMap::new();
    let mut record_offs = |sk: &SkelKey, q0: Rational, evs: &[StreamEv]| {
        for e in evs
            .iter()
            .filter(|e| e.articulation != Articulation::Rest || e.q.is_integer())
        {
            let dq = Rational::from_frac_bounded(e.q.to_frac128() - q0.to_frac128())
                .unwrap_or(Rational::ZERO);
            skel_offs
                .entry((sk.clone(), dq))
                .or_default()
                .push(e.offset_us);
        }
    };

    for (sid, cells) in &bar_streams {
        let (skey, mut idx) = (sound_bucket_key(sid.1.as_deref(), sid.2), 0);
        while idx < cells.len() {
            if let Some((k2, _, _)) =
                try_2bar(cells, idx).filter(|(k2, _, _)| promoted_2bar.contains(k2))
            {
                record_offs(&k2, cells[idx].q_start, &cells[idx].raw_evs);
                record_offs(&k2, cells[idx].q_start, &cells[idx + 1].raw_evs);
                idx += 2;
            } else {
                let c0 = &cells[idx];
                if c0.is_full && !c0.full_slots.is_empty() {
                    let k1 = (c0.bar_q, c0.full_slots.clone());
                    *final_1bar
                        .entry(k1.clone())
                        .or_default()
                        .entry(skey.clone())
                        .or_insert(0) += 1;
                    record_offs(&k1, c0.q_start, &c0.raw_evs);
                }
                idx += 1;
            }
        }
    }
    promoted.extend(
        final_1bar
            .into_iter()
            .filter(|(_, m)| m.values().any(|&c| c >= 2))
            .map(|(k, _)| k),
    );

    let mut new_motifs: BTreeMap<String, MotifDef> = preserved_polymetric
        .iter()
        .filter_map(|i| {
            doc.base_l2
                .motifs
                .get(&i.motif_id)
                .map(|m| (m.id.clone(), m.clone()))
        })
        .collect();
    let mut skel_to_mid: BTreeMap<SkelKey, String> = BTreeMap::new();
    for sk in &promoted {
        let (lq, slots) = sk;
        let evs: Vec<MotifEvent> = slots
            .iter()
            .map(|(&dq, &(sal, art, rel_res))| {
                let mut offs = skel_offs
                    .get(&(sk.clone(), dq))
                    .cloned()
                    .unwrap_or_else(|| vec![0]);
                offs.sort_unstable();
                MotifEvent {
                    dq,
                    salience: sal,
                    articulation: art,
                    resolves_dq: rel_res.and_then(|r| {
                        Rational::from_frac_bounded(dq.to_frac128() + r.to_frac128()).ok()
                    }),
                    weight: None,
                    offset_us: offs[(offs.len() - 1) / 2],
                }
            })
            .collect();
        let bytes = serde_json::to_vec(&(*lq, Rational::ZERO, &evs)).expect("motif serializes");
        let mid = format!("m_{}", &sha256_hex16(&bytes)[..12]);
        skel_to_mid.insert(sk.clone(), mid.clone());
        new_motifs.insert(
            mid.clone(),
            MotifDef {
                id: mid,
                length_q: *lq,
                events: evs,
                lead_in_q: Rational::ZERO,
            },
        );
    }

    let (mut new_insts, mut new_sparse) = (preserved_polymetric, Vec::new());
    let (mut inst_seq, mut sp_seq) = (0usize, 0usize);

    let has_sources = !doc.base_l2.sources.is_empty();
    for ep_id in &ep_order {
        for (sid, cells) in bar_streams.iter().filter(|(k, _)| &k.0 == ep_id) {
            segment_stream_dp(
                sid,
                cells,
                &new_motifs,
                &skel_to_mid,
                has_sources,
                &mut inst_seq,
                &mut sp_seq,
                &mut new_insts,
                &mut new_sparse,
            );
        }
    }

    for sev in doc
        .base_l2
        .sparse_events
        .iter()
        .filter(|s| s.resolves_epoch_id.is_some())
    {
        let mut cs = sev.clone();
        cs.id = format!("sp_{sp_seq}");
        sp_seq += 1;
        new_sparse.push(cs);
    }
    let active_mids: HashSet<&str> = new_insts.iter().map(|i| i.motif_id.as_str()).collect();
    new_motifs.retain(|k, _| active_mids.contains(k.as_str()));
    out.base_l2.motifs = new_motifs;
    out.base_l2.instances = new_insts;
    out.base_l2.sparse_events = new_sparse;
    out
}
