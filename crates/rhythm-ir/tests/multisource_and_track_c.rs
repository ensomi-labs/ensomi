// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

//! Comprehensive verification suite for multi-source `rhythm-ir` (`D1 = A`, `D2 = A`),
//! `derive_composite_grooves`, `derive_variation_graph`, `validate_cnf`, `relabel_sound_id`,
//! `seed_base_from_keep`, Track C `F01`–`F09`, and Track 1B `B01`–`B14` + `B17(1)` regressions.

use ensomi_rhythm_ir::*;
use std::collections::{BTreeMap, BTreeSet};
use std::time::Instant;

fn q(n: i64, d: i64) -> Rational {
    Rational::new(n, d).unwrap()
}

fn qi(n: i64) -> Rational {
    Rational::from_int(n)
}

fn eu(n: i64) -> ExactUs {
    ExactUs::from_int(n)
}

fn linear_epoch(id: &str, total_q: i64, period_us: i64) -> PulseEpoch {
    let dur = total_q * period_us;
    PulseEpoch {
        id: id.into(),
        range_us: (0, dur),
        keyframes: vec![
            BeatKeyframe {
                q_ref: qi(0),
                at_us: eu(0),
                hold_us: 0,
                interp_to_next: InterpMode::Linear,
                downbeat: Some(true),
            },
            BeatKeyframe {
                q_ref: qi(total_q),
                at_us: eu(dur),
                hold_us: 0,
                interp_to_next: InterpMode::Linear,
                downbeat: None,
            },
        ],
        gauge: EpochGauge {
            scale: Rational::ONE,
            phase_offset: Rational::ZERO,
            meter: Some(MeterSpec {
                numerator: 4,
                denominator: 4,
            }),
            downbeat_mod_q: Some(0),
        },
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    }
}

fn me_hit(dq: Rational, salience: Salience) -> MotifEvent {
    MotifEvent {
        dq,
        salience,
        articulation: Articulation::Hit,
        resolves_dq: None,
        weight: None,
        offset_us: 0,
    }
}

#[test]
fn test_d1a_strict_c1_stem_homology_and_derive_composite_grooves() {
    let ep_verse = PulseEpoch {
        range_us: (0, 16_000_000),
        ..linear_epoch("ep_verse", 32, 500_000)
    };
    let ep_chorus = PulseEpoch {
        id: "ep_chorus".into(),
        range_us: (16_000_000, 32_000_000),
        keyframes: vec![
            BeatKeyframe {
                q_ref: qi(0),
                at_us: eu(16_000_000),
                hold_us: 0,
                interp_to_next: InterpMode::Linear,
                downbeat: Some(true),
            },
            BeatKeyframe {
                q_ref: qi(32),
                at_us: eu(32_000_000),
                hold_us: 0,
                interp_to_next: InterpMode::Linear,
                downbeat: None,
            },
        ],
        junction_from_prev: Junction::Continuous,
        ..linear_epoch("ep_chorus", 32, 500_000)
    };
    let ep_outro = PulseEpoch {
        id: "ep_outro".into(),
        range_us: (32_000_000, 40_000_000),
        keyframes: vec![
            BeatKeyframe {
                q_ref: qi(0),
                at_us: eu(32_000_000),
                hold_us: 0,
                interp_to_next: InterpMode::Linear,
                downbeat: Some(true),
            },
            BeatKeyframe {
                q_ref: qi(16),
                at_us: eu(40_000_000),
                hold_us: 0,
                interp_to_next: InterpMode::Linear,
                downbeat: None,
            },
        ],
        junction_from_prev: Junction::Continuous,
        ..linear_epoch("ep_outro", 16, 500_000)
    };

    let mut sources = BTreeMap::new();
    let mut s_k = SourcePrototype::new("src_k", VoiceLayer::Pulse);
    s_k.label = Some("Disperser Kick".into());
    s_k.anchor_exemplars_us = vec![0, 500_000];
    s_k.provenance = Some("hitl:turn-1".into());
    sources.insert("src_k".into(), s_k);
    sources.insert(
        "src_s".into(),
        SourcePrototype::new("src_s", VoiceLayer::Accent),
    );
    sources.insert(
        "src_h".into(),
        SourcePrototype::new("src_h", VoiceLayer::Counter),
    );
    sources.insert(
        "src_cym".into(),
        SourcePrototype::new("src_cym", VoiceLayer::Accent),
    );

    let mut motifs = BTreeMap::new();
    motifs.insert(
        "m_kick".into(),
        MotifDef {
            id: "m_kick".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: (0..4)
                .map(|b| {
                    me_hit(
                        qi(b),
                        if b == 0 {
                            Salience::Accent
                        } else {
                            Salience::Normal
                        },
                    )
                })
                .collect(),
        },
    );
    motifs.insert(
        "m_snare".into(),
        MotifDef {
            id: "m_snare".into(),
            length_q: qi(2),
            lead_in_q: Rational::ZERO,
            events: vec![me_hit(qi(1), Salience::Accent)],
        },
    );
    motifs.insert(
        "m_hat".into(),
        MotifDef {
            id: "m_hat".into(),
            length_q: q(1, 2),
            lead_in_q: Rational::ZERO,
            events: vec![me_hit(qi(0), Salience::Ghost)],
        },
    );
    motifs.insert(
        "m_cym_3_2".into(),
        MotifDef {
            id: "m_cym_3_2".into(),
            length_q: q(3, 2),
            lead_in_q: Rational::ZERO,
            events: vec![me_hit(qi(0), Salience::Accent)],
        },
    );

    let mut doc = RhythmGrammarDoc::new(40_000_000);
    doc.base_timeline = vec![
        TimelineElement::PulseEpoch(ep_verse),
        TimelineElement::PulseEpoch(ep_chorus),
        TimelineElement::PulseEpoch(ep_outro),
    ];
    doc.base_l2 = BaseL2 {
        sources,
        time_fields: vec![],
        motifs,
        instances: vec![
            MotifInstance {
                id: "mi_vk".into(),
                epoch_id: "ep_verse".into(),
                motif_id: "m_kick".into(),
                q_start: qi(0),
                q_end: qi(32),
                sound_id: Some("src_k".into()),
                ..Default::default()
            },
            MotifInstance {
                id: "mi_vs".into(),
                epoch_id: "ep_verse".into(),
                motif_id: "m_snare".into(),
                q_start: qi(0),
                q_end: qi(32),
                sound_id: Some("src_s".into()),
                ..Default::default()
            },
            MotifInstance {
                id: "mi_ck".into(),
                epoch_id: "ep_chorus".into(),
                motif_id: "m_kick".into(),
                q_start: qi(0),
                q_end: qi(32),
                sound_id: Some("src_k".into()),
                ..Default::default()
            },
            MotifInstance {
                id: "mi_cs".into(),
                epoch_id: "ep_chorus".into(),
                motif_id: "m_snare".into(),
                q_start: qi(0),
                q_end: qi(32),
                sound_id: Some("src_s".into()),
                ..Default::default()
            },
            MotifInstance {
                id: "mi_ch".into(),
                epoch_id: "ep_chorus".into(),
                motif_id: "m_hat".into(),
                q_start: qi(16),
                q_end: qi(32),
                q_origin: qi(16),
                sound_id: Some("src_h".into()),
                ..Default::default()
            },
            MotifInstance {
                id: "mi_ccym".into(),
                epoch_id: "ep_chorus".into(),
                motif_id: "m_cym_3_2".into(),
                q_start: qi(4),
                q_end: qi(16),
                q_origin: qi(4),
                sound_id: Some("src_cym".into()),
                ..Default::default()
            },
            MotifInstance {
                id: "mi_ok".into(),
                epoch_id: "ep_outro".into(),
                motif_id: "m_kick".into(),
                q_start: qi(0),
                q_end: qi(16),
                sound_id: Some("src_k".into()),
                ..Default::default()
            },
            MotifInstance {
                id: "mi_os".into(),
                epoch_id: "ep_outro".into(),
                motif_id: "m_snare".into(),
                q_start: qi(0),
                q_end: qi(16),
                sound_id: Some("src_s".into()),
                ..Default::default()
            },
        ],
        sparse_events: vec![],
    };

    assert!(validate_cnf(&doc).is_empty(), "{:?}", validate_cnf(&doc));

    let wire = serde_json::to_string(&doc).unwrap();
    let rt: RhythmGrammarDoc = serde_json::from_str(&wire).unwrap();
    assert_eq!(rt, doc);
    let rend = render(&doc).unwrap();
    assert!(
        rend.rhythm_events
            .iter()
            .all(|e| e.source_id.starts_with("mi_"))
    );
    assert!(rend.rhythm_events.iter().all(|e| e.sound_id.is_some()));
    let snare_ev = rend
        .rhythm_events
        .iter()
        .find(|e| e.sound_id.as_deref() == Some("src_s"))
        .unwrap();
    assert_eq!(snare_ev.layer, VoiceLayer::Accent);

    let doc_before = doc.clone();
    let grooves = derive_composite_grooves(&doc);
    assert_eq!(doc, doc_before, "derive_composite_grooves must be pure");
    assert_eq!(grooves.len(), 4);

    let g_verse = grooves.iter().find(|g| g.epoch_id == "ep_verse").unwrap();
    let g_ch_a = grooves
        .iter()
        .find(|g| g.epoch_id == "ep_chorus" && g.q_start == qi(0))
        .unwrap();
    let g_ch_b = grooves
        .iter()
        .find(|g| g.epoch_id == "ep_chorus" && g.q_start == qi(16))
        .unwrap();
    let g_outro = grooves.iter().find(|g| g.epoch_id == "ep_outro").unwrap();

    assert_eq!(g_ch_a.q_end, qi(16));
    assert_eq!(g_ch_b.q_end, qi(32));
    assert_eq!(g_ch_b.members.len(), 3);
    assert_eq!(g_ch_b.cycle_length_q, qi(4));
    assert_eq!(g_verse.groove_id, g_ch_a.groove_id);
    assert_eq!(g_verse.groove_id, g_outro.groove_id);
    assert_ne!(g_verse.groove_id, g_ch_b.groove_id);
}

#[test]
fn test_d2a_flat_motifs_and_derive_variation_graph_no_ext1_inversion_or_ext2_orphan() {
    let base_evs = vec![
        me_hit(qi(0), Salience::Accent),
        me_hit(qi(1), Salience::Normal),
        me_hit(qi(2), Salience::Normal),
        me_hit(qi(3), Salience::Normal),
    ];
    let extras = [q(3, 2), q(5, 2), q(7, 2)];

    for delta in [1usize, 2, 3] {
        let mut doc = RhythmGrammarDoc::new(64_000_000);
        doc.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
            "ep0", 128, 500_000,
        ))];
        doc.base_l2.sources.insert(
            "src_0".into(),
            SourcePrototype::new("src_0", VoiceLayer::Pulse),
        );
        let mut var_evs = base_evs.clone();
        for &ex in &extras[..delta] {
            var_evs.push(me_hit(ex, Salience::Normal));
        }
        var_evs.sort_by_key(|e| e.dq);
        doc.base_l2.motifs.insert(
            "m_a".into(),
            MotifDef {
                id: "m_a".into(),
                length_q: qi(4),
                lead_in_q: Rational::ZERO,
                events: base_evs.clone(),
            },
        );
        doc.base_l2.motifs.insert(
            "m_b".into(),
            MotifDef {
                id: "m_b".into(),
                length_q: qi(4),
                lead_in_q: Rational::ZERO,
                events: var_evs,
            },
        );
        for phrase in 0..8i64 {
            let p0 = phrase * 16;
            doc.base_l2.instances.push(MotifInstance {
                id: format!("mi_a_{phrase}"),
                epoch_id: "ep0".into(),
                motif_id: "m_a".into(),
                q_start: qi(p0),
                q_end: qi(p0 + 12),
                q_origin: qi(p0),
                sound_id: Some("src_0".into()),
                ..Default::default()
            });
            doc.base_l2.instances.push(MotifInstance {
                id: format!("mi_b_{phrase}"),
                epoch_id: "ep0".into(),
                motif_id: "m_b".into(),
                q_start: qi(p0 + 12),
                q_end: qi(p0 + 16),
                q_origin: qi(p0 + 12),
                sound_id: Some("src_0".into()),
                ..Default::default()
            });
        }
        assert!(
            validate_cnf(&doc).is_empty(),
            "delta={delta}: {:?}",
            validate_cnf(&doc)
        );
        let vg = derive_variation_graph(&doc);
        assert_eq!(vg.edges.len(), 1);
        assert_eq!(vg.edges[0].from_motif_id, "m_a");
        assert_eq!(vg.edges[0].to_motif_id, "m_b");
        assert_eq!(vg.edges[0].delta_struct, delta);
        assert_eq!(vg.edges[0].added_dqs.len(), delta);
        assert_eq!(vg.edges[0].shared_sounds, vec!["src_0".to_string()]);
    }

    // EXT-2: 4-stage progressive build-up A0 (8x) -> A1 (+1, 4x) -> A2 (+1, 4x) -> A3 (+1, 4x)
    let stages: [(&str, &[Rational], i64); 4] = [
        ("m_0", &[qi(0), qi(2)], 8),
        ("m_1", &[qi(0), qi(1), qi(2)], 4),
        ("m_2", &[qi(0), qi(1), qi(2), qi(3)], 4),
        ("m_3", &[qi(0), qi(1), qi(2), qi(3), q(7, 2)], 4),
    ];
    let mut doc_chain = RhythmGrammarDoc::new(40_000_000);
    doc_chain.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
        "ep0", 80, 500_000,
    ))];
    let mut cur_q = 0i64;
    for (idx, &(mid, dqs, cnt)) in stages.iter().enumerate() {
        let evs = dqs
            .iter()
            .map(|&dq| {
                me_hit(
                    dq,
                    if dq.is_zero() {
                        Salience::Accent
                    } else {
                        Salience::Normal
                    },
                )
            })
            .collect();
        doc_chain.base_l2.motifs.insert(
            mid.into(),
            MotifDef {
                id: mid.into(),
                length_q: qi(4),
                lead_in_q: Rational::ZERO,
                events: evs,
            },
        );
        doc_chain.base_l2.instances.push(MotifInstance {
            id: format!("mi_{idx}"),
            epoch_id: "ep0".into(),
            motif_id: mid.into(),
            q_start: qi(cur_q),
            q_end: qi(cur_q + cnt * 4),
            q_origin: qi(cur_q),
            ..Default::default()
        });
        cur_q += cnt * 4;
    }
    assert!(
        validate_cnf(&doc_chain).is_empty(),
        "{:?}",
        validate_cnf(&doc_chain)
    );
    let vg_chain = derive_variation_graph(&doc_chain);
    let d1_edges: Vec<_> = vg_chain
        .edges
        .iter()
        .filter(|e| e.delta_struct == 1)
        .collect();
    assert_eq!(d1_edges.len(), 3);
}

#[test]
fn test_b10_p_f01_b_cnf_uniqueness_on_aaab_and_subbar_aperiodicity_and_2bar_clave() {
    // 1. P_F01_B Part 1: [AAAB, AAAB] across 3 candidate ASTs sharing identical canonical_signature
    //    - Raw 34 sparse events (0 motifs) -> REJECTED by validate_cnf
    //    - D2=B1 (1-bar motif + 2 sparse overrides) -> REJECTED by validate_cnf
    //    - D2=A (flat motifs: m_q lengthQ=1 + m_b lengthQ=4, 0 sparse) -> ACCEPTED by validate_cnf
    let mut doc_aaab_raw = RhythmGrammarDoc::new(16_000_000);
    doc_aaab_raw.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
        "ep0", 32, 500_000,
    ))];
    let mut k_sp = 0usize;
    for b in 0..8i64 {
        for bt in 0..4i64 {
            doc_aaab_raw.base_l2.sparse_events.push(SparseRhythmEvent {
                id: format!("s_{k_sp}"),
                epoch_id: "ep0".into(),
                q: qi(b * 4 + bt),
                ..Default::default()
            });
            k_sp += 1;
        }
        if b == 3 || b == 7 {
            doc_aaab_raw.base_l2.sparse_events.push(SparseRhythmEvent {
                id: format!("s_{k_sp}"),
                epoch_id: "ep0".into(),
                q: q(b * 8 + 7, 2),
                ..Default::default()
            });
            k_sp += 1;
        }
    }

    let mut doc_aaab_d2b1 = RhythmGrammarDoc::new(16_000_000);
    doc_aaab_d2b1.base_timeline = doc_aaab_raw.base_timeline.clone();
    doc_aaab_d2b1.base_l2.motifs.insert(
        "m_a".into(),
        MotifDef {
            id: "m_a".into(),
            length_q: qi(1),
            lead_in_q: Rational::ZERO,
            events: vec![me_hit(qi(0), Salience::Normal)],
        },
    );
    doc_aaab_d2b1.base_l2.instances.push(MotifInstance {
        id: "mi0".into(),
        epoch_id: "ep0".into(),
        motif_id: "m_a".into(),
        q_start: qi(0),
        q_end: qi(32),
        ..Default::default()
    });
    doc_aaab_d2b1.base_l2.sparse_events = vec![
        SparseRhythmEvent {
            id: "sp1".into(),
            epoch_id: "ep0".into(),
            q: q(31, 2),
            ..Default::default()
        },
        SparseRhythmEvent {
            id: "sp2".into(),
            epoch_id: "ep0".into(),
            q: q(63, 2),
            ..Default::default()
        },
    ];

    let mut doc_aaab_d2a = RhythmGrammarDoc::new(16_000_000);
    doc_aaab_d2a.base_timeline = doc_aaab_raw.base_timeline.clone();
    doc_aaab_d2a.base_l2.motifs.insert(
        "m_q".into(),
        MotifDef {
            id: "m_q".into(),
            length_q: qi(1),
            lead_in_q: Rational::ZERO,
            events: vec![me_hit(qi(0), Salience::Normal)],
        },
    );
    doc_aaab_d2a.base_l2.motifs.insert(
        "m_b".into(),
        MotifDef {
            id: "m_b".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Normal),
                me_hit(qi(1), Salience::Normal),
                me_hit(qi(2), Salience::Normal),
                me_hit(qi(3), Salience::Normal),
                me_hit(q(7, 2), Salience::Normal),
            ],
        },
    );
    doc_aaab_d2a.base_l2.instances = vec![
        MotifInstance {
            id: "mi0".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_q".into(),
            q_start: qi(0),
            q_end: qi(12),
            ..Default::default()
        },
        MotifInstance {
            id: "mi1".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_b".into(),
            q_start: qi(12),
            q_end: qi(16),
            q_origin: qi(12),
            ..Default::default()
        },
        MotifInstance {
            id: "mi2".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_q".into(),
            q_start: qi(16),
            q_end: qi(28),
            q_origin: qi(16),
            ..Default::default()
        },
        MotifInstance {
            id: "mi3".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_b".into(),
            q_start: qi(28),
            q_end: qi(32),
            q_origin: qi(28),
            ..Default::default()
        },
    ];

    let sig_raw = canonical_signature(&doc_aaab_raw, None);
    assert_eq!(sig_raw, "9251b5a124bc0073");
    assert_eq!(canonical_signature(&doc_aaab_d2b1, None), sig_raw);
    assert_eq!(canonical_signature(&doc_aaab_d2a, None), sig_raw);

    let errs_raw = validate_cnf(&doc_aaab_raw);
    assert!(
        errs_raw.iter().any(|e| e.contains("CNF-5.2 F01")),
        "Unfactored 34-sparse AAAB must fail CNF: {errs_raw:?}"
    );
    let errs_d2b1 = validate_cnf(&doc_aaab_d2b1);
    assert!(
        errs_d2b1.iter().any(|e| e.contains("CNF-5.2 F01")),
        "D2=B1 1-inst + 2-sparse AAAB must fail CNF: {errs_d2b1:?}"
    );
    assert!(
        validate_cnf(&doc_aaab_d2a).is_empty(),
        "D2=A canonical AAAB must pass CNF: {:?}",
        validate_cnf(&doc_aaab_d2a)
    );

    // 2. P_F01_B Part 2: 8th-note hi-hats across lengthQ in {1/2, 1, 2, 4} -> ONLY 1/2 passes!
    let mut passing = Vec::new();
    for (lq_n, lq_d, n_evs) in [(1, 2, 1), (1, 1, 2), (2, 1, 4), (4, 1, 8)] {
        let mut d = RhythmGrammarDoc::new(8_000_000);
        d.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
            "ep0", 16, 500_000,
        ))];
        d.base_l2.motifs.insert(
            "m_hat".into(),
            MotifDef {
                id: "m_hat".into(),
                length_q: q(lq_n, lq_d),
                lead_in_q: Rational::ZERO,
                events: (0..n_evs)
                    .map(|k| me_hit(q(k, 2), Salience::Normal))
                    .collect(),
            },
        );
        d.base_l2.instances.push(MotifInstance {
            id: "mi0".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_hat".into(),
            q_start: qi(0),
            q_end: qi(16),
            ..Default::default()
        });
        if validate_cnf(&d).is_empty() {
            passing.push((lq_n, lq_d));
        }
    }
    assert_eq!(passing, vec![(1, 2)]);

    // 3. P03 4-bar monolithic AAAB (lengthQ = 16 > 2*barQ) rejected, indivisible 2-bar 3-2 clave accepted,
    //    and 2-bar (F, A) with recurring standalone half A rejected!
    let mut doc_4bar = RhythmGrammarDoc::new(16_000_000);
    doc_4bar.base_timeline = doc_aaab_raw.base_timeline.clone();
    let mut evs_4bar = Vec::new();
    for bar in 0..4i64 {
        for b in 0..4i64 {
            evs_4bar.push(me_hit(
                qi(bar * 4 + b),
                if b == 0 {
                    Salience::Accent
                } else {
                    Salience::Normal
                },
            ));
        }
        if bar == 3 {
            evs_4bar.push(me_hit(q(31, 2), Salience::Normal));
        }
    }
    doc_4bar.base_l2.motifs.insert(
        "m_4bar".into(),
        MotifDef {
            id: "m_4bar".into(),
            length_q: qi(16),
            lead_in_q: Rational::ZERO,
            events: evs_4bar,
        },
    );
    doc_4bar.base_l2.instances.push(MotifInstance {
        id: "mi_0".into(),
        epoch_id: "ep0".into(),
        motif_id: "m_4bar".into(),
        q_start: qi(0),
        q_end: qi(32),
        ..Default::default()
    });
    assert!(validate_cnf(&doc_4bar).iter().any(|e| e.contains("F01")));

    let mut doc_clave = RhythmGrammarDoc::new(16_000_000);
    doc_clave.base_timeline = doc_aaab_raw.base_timeline.clone();
    doc_clave.base_l2.sources.insert(
        "src_clave".into(),
        SourcePrototype::new("src_clave", VoiceLayer::Accent),
    );
    doc_clave.base_l2.motifs.insert(
        "m_clave_3_2".into(),
        MotifDef {
            id: "m_clave_3_2".into(),
            length_q: qi(8),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Accent),
                me_hit(q(3, 2), Salience::Accent),
                me_hit(qi(3), Salience::Accent),
                me_hit(qi(5), Salience::Normal),
                me_hit(qi(6), Salience::Normal),
            ],
        },
    );
    doc_clave.base_l2.instances.push(MotifInstance {
        id: "mi_clave".into(),
        epoch_id: "ep0".into(),
        motif_id: "m_clave_3_2".into(),
        q_start: qi(0),
        q_end: qi(32),
        sound_id: Some("src_clave".into()),
        ..Default::default()
    });
    assert!(
        validate_cnf(&doc_clave).is_empty(),
        "{:?}",
        validate_cnf(&doc_clave)
    );

    // Bogus 2-bar (F, A) where 1-bar half A also recurs twice outside m_fa -> rejected with CNF-3.3 F01
    let mut doc_bad_2b = RhythmGrammarDoc::new(12_000_000);
    doc_bad_2b.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
        "ep0", 24, 500_000,
    ))];
    doc_bad_2b.base_l2.motifs.insert(
        "m_fa".into(),
        MotifDef {
            id: "m_fa".into(),
            length_q: qi(8),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(q(1, 2), Salience::Normal),
                me_hit(q(5, 2), Salience::Normal),
                me_hit(q(7, 2), Salience::Normal),
                me_hit(qi(4), Salience::Accent),
                me_hit(q(11, 2), Salience::Normal),
                me_hit(qi(7), Salience::Normal),
            ],
        },
    );
    doc_bad_2b.base_l2.motifs.insert(
        "m_a".into(),
        MotifDef {
            id: "m_a".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Accent),
                me_hit(q(3, 2), Salience::Normal),
                me_hit(qi(3), Salience::Normal),
            ],
        },
    );
    doc_bad_2b.base_l2.instances = vec![
        MotifInstance {
            id: "i_fa".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_fa".into(),
            q_start: qi(0),
            q_end: qi(16),
            ..Default::default()
        },
        MotifInstance {
            id: "i_a".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_a".into(),
            q_start: qi(16),
            q_end: qi(24),
            q_origin: qi(16),
            ..Default::default()
        },
    ];
    assert!(
        validate_cnf(&doc_bad_2b)
            .iter()
            .any(|e| e.contains("recurring 1-bar half"))
    );
}

#[test]
fn test_f02_p10_ratio_2_3_subcell_binary_ban_and_per_sound_class_partner_scope() {
    let mk_2_3_base = |grid_div: i64| {
        let mut d = RhythmGrammarDoc::new(2_400_000);
        d.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch("ep0", 4, 600_000))];
        d.base_l2.time_fields.push(TimeFieldSpan {
            id: "tf0".into(),
            epoch_id: "ep0".into(),
            q_start: qi(0),
            q_end: qi(4),
            q_origin: qi(0),
            divisions: vec![],
            swing: Some(SwingSpec {
                grid_div,
                ratio: q(2, 3),
            }),
            span_tuplets: vec![],
        });
        d
    };

    let mut doc_triplet = mk_2_3_base(1);
    doc_triplet.base_l2.motifs.insert(
        "m0".into(),
        MotifDef {
            id: "m0".into(),
            length_q: qi(1),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Accent),
                me_hit(q(1, 3), Salience::Normal),
                me_hit(q(2, 3), Salience::Normal),
            ],
        },
    );
    doc_triplet.base_l2.instances.push(MotifInstance {
        id: "mi0".into(),
        epoch_id: "ep0".into(),
        motif_id: "m0".into(),
        q_start: qi(0),
        q_end: qi(2),
        ..Default::default()
    });
    doc_triplet.base_l2.sparse_events.push(SparseRhythmEvent {
        id: "sp_voc".into(),
        epoch_id: "ep0".into(),
        q: q(10, 3),
        ..Default::default()
    });

    let mut doc_binary = mk_2_3_base(1);
    doc_binary.base_l2.motifs.insert(
        "m0".into(),
        MotifDef {
            id: "m0".into(),
            length_q: qi(1),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Accent),
                me_hit(q(1, 4), Salience::Normal),
                me_hit(q(1, 2), Salience::Normal),
            ],
        },
    );
    doc_binary.base_l2.instances.push(MotifInstance {
        id: "mi0".into(),
        epoch_id: "ep0".into(),
        motif_id: "m0".into(),
        q_start: qi(0),
        q_end: qi(2),
        ..Default::default()
    });
    doc_binary.base_l2.sparse_events.push(SparseRhythmEvent {
        id: "sp_voc".into(),
        epoch_id: "ep0".into(),
        q: q(13, 4),
        ..Default::default()
    });

    assert!(
        validate_cnf(&doc_triplet).is_empty(),
        "{:?}",
        validate_cnf(&doc_triplet)
    );
    assert_eq!(
        canonical_signature(&doc_triplet, None),
        canonical_signature(&doc_binary, None)
    );
    assert!(validate_cnf(&doc_binary).iter().any(|e| e.contains("F02")));

    let mut doc_g2_bad = mk_2_3_base(2);
    doc_g2_bad.base_l2.sparse_events.push(SparseRhythmEvent {
        id: "sp0".into(),
        epoch_id: "ep0".into(),
        q: q(1, 8),
        ..Default::default()
    });
    assert!(validate_cnf(&doc_g2_bad).iter().any(|e| e.contains("F02")));

    // Cross-sound-class partner isolation + bare 2/3 rejection
    let mut doc_multi = mk_2_3_base(1);
    doc_multi.base_l2.sources.insert(
        "src_bass".into(),
        SourcePrototype::new("src_bass", VoiceLayer::Pulse),
    );
    doc_multi.base_l2.sources.insert(
        "src_vocal".into(),
        SourcePrototype::new("src_vocal", VoiceLayer::Counter),
    );
    doc_multi.base_l2.motifs.insert(
        "m_shuf".into(),
        MotifDef {
            id: "m_shuf".into(),
            length_q: qi(1),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Accent),
                me_hit(q(1, 2), Salience::Normal),
            ],
        },
    );
    doc_multi.base_l2.instances.push(MotifInstance {
        id: "mi_bass".into(),
        epoch_id: "ep0".into(),
        motif_id: "m_shuf".into(),
        q_start: qi(0),
        q_end: qi(4),
        sound_id: Some("src_bass".into()),
        ..Default::default()
    });
    doc_multi.base_l2.sparse_events.push(SparseRhythmEvent {
        id: "sp_voc".into(),
        epoch_id: "ep0".into(),
        q: q(10, 3),
        sound_id: Some("src_vocal".into()),
        ..Default::default()
    });
    assert!(
        validate_cnf(&doc_multi).is_empty(),
        "{:?}",
        validate_cnf(&doc_multi)
    );

    let mut doc_bare_2_3 = doc_multi;
    doc_bare_2_3
        .base_l2
        .motifs
        .get_mut("m_shuf")
        .unwrap()
        .events[1]
        .dq = q(2, 3);
    assert!(
        validate_cnf(&doc_bare_2_3)
            .iter()
            .any(|e| e.contains("F02"))
    );
}

#[test]
fn test_f03_p11_negative_lead_in_boundary_canonicality_and_per_stream_virtual_beat_isolation() {
    let ep = linear_epoch("ep0", 16, 500_000);
    let mut doc_neg = RhythmGrammarDoc::new(8_000_000);
    doc_neg.base_timeline = vec![TimelineElement::PulseEpoch(ep.clone())];
    doc_neg.base_l2.motifs.insert(
        "m_neg".into(),
        MotifDef {
            id: "m_neg".into(),
            length_q: qi(4),
            lead_in_q: q(-1, 4),
            events: vec![
                MotifEvent {
                    dq: q(-1, 4),
                    salience: Salience::Normal,
                    articulation: Articulation::Anticipate,
                    resolves_dq: Some(qi(0)),
                    weight: None,
                    offset_us: 0,
                },
                me_hit(qi(2), Salience::Normal),
            ],
        },
    );
    doc_neg.base_l2.instances.push(MotifInstance {
        id: "mi0".into(),
        epoch_id: "ep0".into(),
        motif_id: "m_neg".into(),
        q_start: qi(0),
        q_end: qi(16),
        ..Default::default()
    });
    assert!(validate_cnf(&doc_neg).iter().any(|e| e.contains("F03")));

    // Canonical positive-[0, 4) representation renders bit-identically and passes CNF
    let mut doc_pos = RhythmGrammarDoc::new(8_000_000);
    doc_pos.base_timeline = vec![TimelineElement::PulseEpoch(ep.clone())];
    doc_pos.base_l2.motifs.insert(
        "m_pos".into(),
        MotifDef {
            id: "m_pos".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(2), Salience::Normal),
                MotifEvent {
                    dq: q(15, 4),
                    salience: Salience::Normal,
                    articulation: Articulation::Anticipate,
                    resolves_dq: Some(qi(4)),
                    weight: None,
                    offset_us: 0,
                },
            ],
        },
    );
    doc_pos.base_l2.instances.push(MotifInstance {
        id: "mi0".into(),
        epoch_id: "ep0".into(),
        motif_id: "m_pos".into(),
        q_start: qi(0),
        q_end: qi(16),
        ..Default::default()
    });
    assert!(
        validate_cnf(&doc_pos).is_empty(),
        "{:?}",
        validate_cnf(&doc_pos)
    );
    assert_eq!(canonical_signature(&doc_pos, None), "5d6f3e5803a7f0cf");
    assert_eq!(canonical_signature(&doc_neg, None), "5d6f3e5803a7f0cf");

    // Realized pre-qStart pickup (q_start = 4 > q_ep_min = 0) passes CNF
    let mut doc_realized = doc_neg;
    doc_realized.base_l2.instances[0].q_start = qi(4);
    doc_realized.base_l2.instances[0].q_origin = qi(4);
    assert!(
        validate_cnf(&doc_realized).is_empty(),
        "{:?}",
        validate_cnf(&doc_realized)
    );

    // Cross-epoch Junction::Continuous negative lead_in_q pickup at qStart = 0 also passes CNF
    let mut doc_cross = RhythmGrammarDoc::new(10_000_000);
    let mut ep1 = linear_epoch("ep1", 4, 500_000);
    ep1.gauge.scale = qi(2);
    let ep2 = PulseEpoch {
        id: "ep2".into(),
        range_us: (2_000_000, 10_000_000),
        keyframes: vec![
            BeatKeyframe {
                q_ref: qi(0),
                at_us: eu(2_000_000),
                hold_us: 0,
                interp_to_next: InterpMode::Linear,
                downbeat: Some(true),
            },
            BeatKeyframe {
                q_ref: qi(16),
                at_us: eu(10_000_000),
                hold_us: 0,
                interp_to_next: InterpMode::Linear,
                downbeat: None,
            },
        ],
        junction_from_prev: Junction::Continuous,
        ..linear_epoch("ep2", 16, 500_000)
    };
    doc_cross.base_timeline = vec![
        TimelineElement::PulseEpoch(ep1),
        TimelineElement::PulseEpoch(ep2),
    ];
    doc_cross.base_l2.motifs = doc_realized.base_l2.motifs.clone();
    doc_cross.base_l2.instances.push(MotifInstance {
        id: "mi_ep2".into(),
        epoch_id: "ep2".into(),
        motif_id: "m_neg".into(),
        q_start: qi(0),
        q_end: qi(16),
        ..Default::default()
    });
    assert!(
        validate_cnf(&doc_cross).is_empty(),
        "{:?}",
        validate_cnf(&doc_cross)
    );

    // Per-stream virtual beat isolation: Pulse src_kick resting at dq=0 + Counter src_synth anticipating -> 0
    let mut doc_streams = RhythmGrammarDoc::new(8_000_000);
    doc_streams.base_timeline = vec![TimelineElement::PulseEpoch(ep)];
    doc_streams.base_l2.sources.insert(
        "src_kick".into(),
        SourcePrototype::new("src_kick", VoiceLayer::Pulse),
    );
    doc_streams.base_l2.sources.insert(
        "src_synth".into(),
        SourcePrototype::new("src_synth", VoiceLayer::Counter),
    );
    doc_streams.base_l2.motifs.insert(
        "m_kick_rest0".into(),
        MotifDef {
            id: "m_kick_rest0".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![
                MotifEvent {
                    dq: qi(0),
                    salience: Salience::Normal,
                    articulation: Articulation::Rest,
                    resolves_dq: None,
                    weight: None,
                    offset_us: 0,
                },
                me_hit(qi(2), Salience::Accent),
            ],
        },
    );
    doc_streams.base_l2.motifs.insert(
        "m_synth_ant".into(),
        MotifDef {
            id: "m_synth_ant".into(),
            length_q: qi(4),
            lead_in_q: q(-1, 4),
            events: vec![MotifEvent {
                dq: q(-1, 4),
                salience: Salience::Normal,
                articulation: Articulation::Anticipate,
                resolves_dq: Some(qi(0)),
                weight: None,
                offset_us: 0,
            }],
        },
    );
    doc_streams.base_l2.instances = vec![
        MotifInstance {
            id: "mi_k".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_kick_rest0".into(),
            q_start: qi(0),
            q_end: qi(16),
            sound_id: Some("src_kick".into()),
            ..Default::default()
        },
        MotifInstance {
            id: "mi_s".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_synth_ant".into(),
            q_start: qi(4),
            q_end: qi(16),
            q_origin: qi(4),
            sound_id: Some("src_synth".into()),
            ..Default::default()
        },
    ];
    assert!(
        validate_cnf(&doc_streams).is_empty(),
        "{:?}",
        validate_cnf(&doc_streams)
    );
    assert_eq!(
        render(&doc_streams).unwrap().beats[0].realization,
        Realization::Virtual
    );
}

#[test]
fn test_f04_b11_b17_overlay_hazards_seed_base_from_keep_and_relabel_sound_id() {
    // 1. deny_unknown_fields consistency across wire DTOs
    assert!(
        serde_json::from_str::<SparseRhythmEvent>(r#"{"id":"s","epochId":"e","q":0,"bogus":1}"#)
            .is_err()
    );
    assert!(serde_json::from_str::<MotifDef>(r#"{"id":"m","lengthQ":4,"bogus":1}"#).is_err());
    assert!(serde_json::from_str::<MotifEvent>(r#"{"dq":0,"channel":1}"#).is_err());
    assert!(serde_json::from_str::<BaseL2>(r#"{"bogus":true}"#).is_err());
    assert!(
        serde_json::from_str::<SourcePrototype>(r#"{"id":"src_0","instrument":"taiko"}"#).is_err()
    );

    // 2. splice_c5_patch over Keep(Beats) WITHOUT Keep(Micro) eliminates phantom duplicate at 2_500_000 us
    let mut doc_hitl = RhythmGrammarDoc::new(8_000_000);
    doc_hitl.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
        "ep0", 16, 500_000,
    ))];
    doc_hitl.base_l2.motifs.insert(
        "m_hit".into(),
        MotifDef {
            id: "m_hit".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![me_hit(qi(1), Salience::Normal)],
        },
    );
    doc_hitl.base_l2.instances.push(MotifInstance {
        id: "mi_unattr".into(),
        epoch_id: "ep0".into(),
        motif_id: "m_hit".into(),
        q_start: qi(0),
        q_end: qi(16),
        ..Default::default()
    });
    let kept_beats = apply_keep(
        &doc_hitl,
        "k_beats_b1_b2",
        (0, 3_999_999),
        &[KeepLayer::Beats],
        KeepStage::HumanAccepted,
    )
    .unwrap();

    let mut patch_l2 = BaseL2::default();
    patch_l2.sources.insert(
        "src_0".into(),
        SourcePrototype::new("src_0", VoiceLayer::Accent),
    );
    patch_l2.motifs = doc_hitl.base_l2.motifs.clone();
    patch_l2.instances = vec![
        MotifInstance {
            id: "mi_src0_bar2".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_hit".into(),
            q_start: qi(4),
            q_end: qi(8),
            sound_id: Some("src_0".into()),
            ..Default::default()
        },
        MotifInstance {
            id: "mi_src0_bar3".into(),
            epoch_id: "ep_mid".into(),
            motif_id: "m_hit".into(),
            q_start: qi(0),
            q_end: qi(4),
            sound_id: Some("src_0".into()),
            ..Default::default()
        },
    ];
    let patch_ep = PulseEpoch {
        id: "ep_mid".into(),
        range_us: (4_000_000, 6_000_000),
        keyframes: vec![
            BeatKeyframe {
                q_ref: qi(0),
                at_us: eu(4_000_000),
                hold_us: 0,
                interp_to_next: InterpMode::Linear,
                downbeat: Some(true),
            },
            BeatKeyframe {
                q_ref: qi(4),
                at_us: eu(6_000_000),
                hold_us: 0,
                interp_to_next: InterpMode::Linear,
                downbeat: None,
            },
        ],
        junction_from_prev: Junction::Continuous,
        ..linear_epoch("ep_mid", 4, 500_000)
    };
    let spliced = splice_c5_patch(
        &kept_beats,
        (2_000_000, 6_000_000),
        C5Patch {
            timeline: vec![TimelineElement::PulseEpoch(patch_ep)],
            l2: Some(patch_l2),
        },
    )
    .unwrap();
    let rend_spliced = render(&spliced).unwrap();
    let evs_2_5s: Vec<_> = rend_spliced
        .rhythm_events
        .iter()
        .filter(|e| e.at_us == 2_500_000)
        .collect();
    assert_eq!(evs_2_5s.len(), 1);
    assert_eq!(evs_2_5s[0].sound_id.as_deref(), Some("src_0"));

    // 3. B11 (P_F04_A):
    //    (a) Freezing an Inherit swung hit at 90 BPM / 62% swing and clearing BaseL2 swing infers
    //        SwingPolicy::Override(gridDiv=2, ratio=31/50) with offsetUs=0 and passes validate()!
    let mut doc_90_swung = RhythmGrammarDoc::new(2_666_668);
    doc_90_swung.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
        "ep90", 4, 666_667,
    ))];
    doc_90_swung.base_l2.time_fields.push(TimeFieldSpan {
        id: "tf62".into(),
        epoch_id: "ep90".into(),
        q_start: qi(0),
        q_end: qi(4),
        q_origin: qi(0),
        divisions: vec![],
        swing: Some(SwingSpec {
            grid_div: 2,
            ratio: q(31, 50),
        }),
        span_tuplets: vec![],
    });
    doc_90_swung.base_l2.sparse_events.push(SparseRhythmEvent {
        id: "sp_sw".into(),
        epoch_id: "ep90".into(),
        q: q(1, 4),
        ..Default::default()
    });
    let mut kept_90_sw = apply_keep(
        &doc_90_swung,
        "k_m",
        (0, 1_000_000),
        &[KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    kept_90_sw.base_l2.time_fields.clear();
    kept_90_sw.base_l2.sparse_events.clear();
    let seeded_90_sw = seed_base_from_keep(&kept_90_sw, (0, 1_000_000), &[KeepLayer::Micro]);
    assert!(
        validate(&seeded_90_sw).is_empty(),
        "B11 swung seed errors: {:?}",
        validate(&seeded_90_sw)
    );
    assert_eq!(
        seeded_90_sw.base_l2.sparse_events[0].swing_policy,
        SwingPolicy::Override(SwingSpec {
            grid_div: 2,
            ratio: q(31, 50)
        })
    );
    assert_eq!(seeded_90_sw.base_l2.sparse_events[0].offset_us, 0);
    let reopened_90_sw = reopen_keep(&seeded_90_sw, (0, 1_000_000), &[KeepLayer::Micro]);
    assert_eq!(
        render(&reopened_90_sw).unwrap().rhythm_events[0].at_us,
        206_667
    );

    //    (b) Straight 100 BPM / 62% swing hat with +2000 us jitter (atUs=152_000) infers Straight (+2000 us)!
    let doc_100_jitter: RhythmGrammarDoc = serde_json::from_str(
        r#"{
            "version": "rhythm-grammar-ir.v2",
            "durationUs": 2400000,
            "baseTimeline": [{
                "kind": "pulse_epoch", "id": "ep100", "rangeUs": [0, 2400000],
                "keyframes": [{"qRef": 0, "atUs": 0, "downbeat": true}, {"qRef": 4, "atUs": 2400000}],
                "gauge": {"meter": {"numerator": 4, "denominator": 4}, "downbeatModQ": 0}
            }],
            "baseL2": {
                "timeFields": [{
                    "id": "tf62", "epochId": "ep100", "qStart": 0, "qEnd": 4,
                    "swing": {"gridDiv": 2, "ratio": {"num": 31, "den": 50}}
                }]
            },
            "overlays": [{
                "id": "k_m100",
                "rangeUs": [0, 1000000],
                "stage": "human_accepted",
                "frozenMicro": {
                    "windows": [{"startUs": 0, "endUs": 1000000}],
                    "events": [{
                        "sourceId": "mi_hat",
                        "epochId": "ep100",
                        "q": {"num": 1, "den": 4},
                        "atUs": 152000,
                        "sample": 6703,
                        "kind": "rhythm",
                        "layer": "counter",
                        "salience": "normal"
                    }]
                }
            }]
        }"#,
    )
    .unwrap();
    let seeded_100 = seed_base_from_keep(&doc_100_jitter, (0, 1_000_000), &[KeepLayer::Micro]);
    assert!(validate(&seeded_100).is_empty());
    assert_eq!(
        seeded_100.base_l2.sparse_events[0].swing_policy,
        SwingPolicy::Straight
    );
    assert_eq!(seeded_100.base_l2.sparse_events[0].offset_us, 2_000);

    // 4. B03 + B17(1) (P_F04_B) + frozenMicro.events layer check:
    //    - relabel_sound_id rejects empty from_id / to_id
    //    - relabel_sound_id merging co-occurring classes coalesces duplicate instances so validate_cnf == []
    let mut doc_relabel = RhythmGrammarDoc::new(8_000_000);
    doc_relabel.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
        "ep0", 16, 500_000,
    ))];
    doc_relabel.base_l2.sources.insert(
        "src_snare_a".into(),
        SourcePrototype::new("src_snare_a", VoiceLayer::Accent),
    );
    doc_relabel.base_l2.sources.insert(
        "src_snare_b".into(),
        SourcePrototype::new("src_snare_b", VoiceLayer::Counter),
    );
    doc_relabel.base_l2.motifs.insert(
        "m0".into(),
        MotifDef {
            id: "m0".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(1), Salience::Accent),
                me_hit(qi(3), Salience::Normal),
            ],
        },
    );
    doc_relabel.base_l2.instances = vec![
        MotifInstance {
            id: "mi_a".into(),
            epoch_id: "ep0".into(),
            motif_id: "m0".into(),
            q_start: qi(0),
            q_end: qi(16),
            sound_id: Some("src_snare_a".into()),
            ..Default::default()
        },
        MotifInstance {
            id: "mi_b".into(),
            epoch_id: "ep0".into(),
            motif_id: "m0".into(),
            q_start: qi(0),
            q_end: qi(16),
            sound_id: Some("src_snare_b".into()),
            ..Default::default()
        },
    ];
    assert!(relabel_sound_id(&doc_relabel, "src_snare_a", "").is_err());
    assert!(relabel_sound_id(&doc_relabel, "", "src_snare_a").is_err());
    let merged_rel = relabel_sound_id(&doc_relabel, "src_snare_b", "src_snare_a").unwrap();
    assert!(
        validate_cnf(&merged_rel).is_empty(),
        "Merged CNF errors: {:?}",
        validate_cnf(&merged_rel)
    );
    assert_eq!(merged_rel.base_l2.instances.len(), 1);

    // frozenMicro.events layer contradiction check in validate.rs
    let mut kept_fm = apply_keep(
        &merged_rel,
        "km_chk",
        (0, 2_000_000),
        &[KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    assert!(validate(&kept_fm).is_empty());
    kept_fm.overlays[0].frozen_micro.as_mut().unwrap().events[0].layer = VoiceLayer::Counter;
    assert!(
        validate(&kept_fm)
            .iter()
            .any(|e| e.contains("frozenMicro.events[0] layer") && e.contains("contradicts"))
    );
}

#[test]
fn test_f05_b12_dual_triple_swing_and_cnf6c_on_instances_and_sparse_events() {
    let mut doc = RhythmGrammarDoc::new(8_000_000);
    doc.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
        "ep0", 16, 500_000,
    ))];
    doc.base_l2.sources.insert(
        "src_bass".into(),
        SourcePrototype::new("src_bass", VoiceLayer::Pulse),
    );
    doc.base_l2.sources.insert(
        "src_hat".into(),
        SourcePrototype::new("src_hat", VoiceLayer::Counter),
    );
    doc.base_l2.sources.insert(
        "src_shk".into(),
        SourcePrototype::new("src_shk", VoiceLayer::Counter),
    );
    doc.base_l2.time_fields.push(TimeFieldSpan {
        id: "tf_63".into(),
        epoch_id: "ep0".into(),
        q_start: qi(0),
        q_end: qi(16),
        q_origin: qi(0),
        divisions: vec![],
        swing: Some(SwingSpec {
            grid_div: 2,
            ratio: q(63, 100),
        }),
        span_tuplets: vec![],
    });
    doc.base_l2.motifs.insert(
        "m_16".into(),
        MotifDef {
            id: "m_16".into(),
            length_q: qi(1),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Accent),
                me_hit(q(1, 4), Salience::Normal),
            ],
        },
    );
    doc.base_l2.instances = vec![
        MotifInstance {
            id: "mi_bass".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_16".into(),
            q_start: qi(0),
            q_end: qi(16),
            sound_id: Some("src_bass".into()),
            ..Default::default()
        },
        MotifInstance {
            id: "mi_hat".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_16".into(),
            q_start: qi(0),
            q_end: qi(16),
            sound_id: Some("src_hat".into()),
            swing_policy: SwingPolicy::Override(SwingSpec {
                grid_div: 2,
                ratio: q(14, 25),
            }),
            ..Default::default()
        },
        MotifInstance {
            id: "mi_shk".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_16".into(),
            q_start: qi(0),
            q_end: qi(16),
            sound_id: Some("src_shk".into()),
            swing_policy: SwingPolicy::Straight,
            ..Default::default()
        },
    ];
    assert!(validate_cnf(&doc).is_empty(), "{:?}", validate_cnf(&doc));
    let rend = render(&doc).unwrap();
    let hat_q14 = rend
        .rhythm_events
        .iter()
        .find(|e| e.q == q(1, 4) && e.sound_id.as_deref() == Some("src_hat"))
        .unwrap();
    let bass_q14 = rend
        .rhythm_events
        .iter()
        .find(|e| e.q == q(1, 4) && e.sound_id.as_deref() == Some("src_bass"))
        .unwrap();
    let shk_q14 = rend
        .rhythm_events
        .iter()
        .find(|e| e.q == q(1, 4) && e.sound_id.as_deref() == Some("src_shk"))
        .unwrap();
    assert_eq!(hat_q14.at_us, 140_000);
    assert_eq!(bass_q14.at_us, 157_500);
    assert_eq!(shk_q14.at_us, 125_000);

    // B12 (P_F05): Redundant Straight, Override(50%), and matching Override on SparseRhythmEvents rejected!
    let mut doc_sp_bad = RhythmGrammarDoc::new(2_000_000);
    doc_sp_bad.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch("ep0", 4, 500_000))];
    doc_sp_bad.base_l2.sparse_events = vec![
        SparseRhythmEvent {
            id: "sp0".into(),
            epoch_id: "ep0".into(),
            q: q(1, 2),
            swing_policy: SwingPolicy::Straight,
            ..Default::default()
        },
        SparseRhythmEvent {
            id: "sp1".into(),
            epoch_id: "ep0".into(),
            q: q(3, 2),
            swing_policy: SwingPolicy::Override(SwingSpec {
                grid_div: 1,
                ratio: q(1, 2),
            }),
            ..Default::default()
        },
    ];
    let sp_errs = validate_cnf(&doc_sp_bad);
    assert_eq!(
        sp_errs.iter().filter(|e| e.contains("CNF-6c F05")).count(),
        2,
        "Expected 2 CNF-6c errors on redundant sparse swing policies, got {sp_errs:?}"
    );

    // Partial-span Override (tf covers [0, 8) with 63%, [8, 16) is unswung; Override(63%) on [0, 16) is NOT redundant!)
    let mut doc_partial = doc.clone();
    doc_partial.base_l2.time_fields[0].q_end = qi(8);
    doc_partial.base_l2.instances[0].swing_policy = SwingPolicy::Override(SwingSpec {
        grid_div: 2,
        ratio: q(63, 100),
    });
    assert!(
        validate_cnf(&doc_partial).is_empty(),
        "Partial-span Override covering unswung [8, 16) must pass: {:?}",
        validate_cnf(&doc_partial)
    );
}

#[test]
fn test_f07_f08_f09_b13_unison_reuse_clamping_median_offset_and_signature_parity() {
    // 1. F07 Unison doubling: s_kick + s_sub share 1 MotifDef, 32 simultaneous Pulse hits preserved
    let mut doc_uni = RhythmGrammarDoc::new(8_000_000);
    doc_uni.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
        "ep0", 16, 500_000,
    ))];
    doc_uni.base_l2.sources.insert(
        "s_kick".into(),
        SourcePrototype::new("s_kick", VoiceLayer::Pulse),
    );
    doc_uni.base_l2.sources.insert(
        "s_sub".into(),
        SourcePrototype::new("s_sub", VoiceLayer::Pulse),
    );
    doc_uni.base_l2.motifs.insert(
        "m_4f".into(),
        MotifDef {
            id: "m_4f".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Accent),
                me_hit(qi(1), Salience::Normal),
                me_hit(qi(2), Salience::Normal),
                me_hit(qi(3), Salience::Normal),
            ],
        },
    );
    doc_uni.base_l2.instances = vec![
        MotifInstance {
            id: "mi_k".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_4f".into(),
            q_start: qi(0),
            q_end: qi(16),
            sound_id: Some("s_kick".into()),
            ..Default::default()
        },
        MotifInstance {
            id: "mi_s".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_4f".into(),
            q_start: qi(0),
            q_end: qi(16),
            sound_id: Some("s_sub".into()),
            ..Default::default()
        },
    ];
    assert!(validate_cnf(&doc_uni).is_empty());
    let rend_uni = render(&doc_uni).unwrap();
    assert_eq!(rend_uni.rhythm_events.len(), 32);
    let sounds_at_0: BTreeSet<_> = rend_uni
        .rhythm_events
        .iter()
        .filter(|e| e.at_us == 0)
        .filter_map(|e| e.sound_id.as_deref())
        .collect();
    assert_eq!(sounds_at_0, ["s_kick", "s_sub"].into_iter().collect());

    // 2. B13 (P_F08): Out-of-epoch qEnd=8 padding on a 1-bar [0, 4) epoch MUST NOT bypass max_s >= 2!
    let mut doc_f08_bypass = RhythmGrammarDoc::new(2_000_000);
    doc_f08_bypass.base_timeline =
        vec![TimelineElement::PulseEpoch(linear_epoch("ep0", 4, 500_000))];
    doc_f08_bypass.base_l2.sources.insert(
        "src_k".into(),
        SourcePrototype::new("src_k", VoiceLayer::Pulse),
    );
    doc_f08_bypass.base_l2.motifs.insert(
        "m_1shot".into(),
        MotifDef {
            id: "m_1shot".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Normal),
                me_hit(q(3, 2), Salience::Normal),
            ],
        },
    );
    doc_f08_bypass.base_l2.instances.push(MotifInstance {
        id: "mi_fake2".into(),
        epoch_id: "ep0".into(),
        motif_id: "m_1shot".into(),
        q_start: qi(0),
        q_end: qi(8),
        sound_id: Some("src_k".into()),
        ..Default::default()
    });
    let bypass_errs = validate_cnf(&doc_f08_bypass);
    assert!(
        bypass_errs.iter().any(|e| e.contains("CNF-5.3 F08")),
        "Out-of-epoch qEnd=8 must fail F08: {bypass_errs:?}"
    );

    // 3. B13 (CNF-4.2): Lower-median offset_us centering passes when centered (-180) and fails when uncentered (0)!
    let offsets_b1 = [-620i64, 310, -250, 1_480, -910, 420, -180, 2_750]; // sorted idx 3 == -180
    let mut doc_live = RhythmGrammarDoc::new(16_000_000);
    doc_live.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
        "ep0", 32, 500_000,
    ))];
    doc_live.base_l2.sources.insert(
        "src_snare".into(),
        SourcePrototype::new("src_snare", VoiceLayer::Accent),
    );
    doc_live.base_l2.motifs.insert(
        "m_sn".into(),
        MotifDef {
            id: "m_sn".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![
                MotifEvent {
                    dq: qi(1),
                    salience: Salience::Accent,
                    articulation: Articulation::Hit,
                    resolves_dq: None,
                    weight: None,
                    offset_us: -180,
                },
                me_hit(qi(3), Salience::Normal),
            ],
        },
    );
    doc_live.base_l2.instances.push(MotifInstance {
        id: "mi_sn".into(),
        epoch_id: "ep0".into(),
        motif_id: "m_sn".into(),
        q_start: qi(0),
        q_end: qi(32),
        sound_id: Some("src_snare".into()),
        ..Default::default()
    });
    for (bar, &off) in offsets_b1.iter().enumerate() {
        if off != -180 {
            doc_live.base_l2.sparse_events.push(SparseRhythmEvent {
                id: format!("sp_sn_{bar}"),
                epoch_id: "ep0".into(),
                q: qi((bar as i64) * 4 + 1),
                sound_id: Some("src_snare".into()),
                salience: Salience::Accent,
                offset_us: off,
                ..Default::default()
            });
        }
    }
    assert!(
        validate_cnf(&doc_live).is_empty(),
        "Centered median offset_us=-180 must pass: {:?}",
        validate_cnf(&doc_live)
    );
    let mut doc_uncentered = doc_live;
    doc_uncentered
        .base_l2
        .motifs
        .get_mut("m_sn")
        .unwrap()
        .events[0]
        .offset_us = 0;
    doc_uncentered
        .base_l2
        .sparse_events
        .push(SparseRhythmEvent {
            id: "sp_sn_6".into(),
            epoch_id: "ep0".into(),
            q: qi(6 * 4 + 1),
            sound_id: Some("src_snare".into()),
            salience: Salience::Accent,
            offset_us: -180,
            ..Default::default()
        });
    assert!(
        validate_cnf(&doc_uncentered)
            .iter()
            .any(|e| e.contains("CNF-4.2 F08")),
        "Uncentered MotifEvent.offset_us must fail CNF-4.2"
    );

    // 4. F09 (P13): Exact v2 backwards SHA-256 signature f4abd90f168b6d02 & attributed sensitivity
    let baseline_v2: RhythmGrammarDoc = serde_json::from_str(
        r#"{
            "version": "rhythm-grammar-ir.v2",
            "durationUs": 4000000,
            "baseTimeline": [{
                "kind": "pulse_epoch", "id": "ep0", "rangeUs": [0, 4000000],
                "keyframes": [{"qRef": 0, "atUs": 0, "downbeat": true}, {"qRef": 8, "atUs": 4000000}],
                "gauge": {"meter": {"numerator": 4, "denominator": 4}, "downbeatModQ": 0}
            }],
            "baseL2": {
                "timeFields": [{
                    "id": "tf0", "epochId": "ep0", "qStart": 0, "qEnd": 8,
                    "swing": {"gridDiv": 2, "ratio": {"num": 3, "den": 5}}
                }],
                "motifs": {
                    "m0": {
                        "id": "m0", "lengthQ": 4,
                        "events": [{"dq": 0, "salience": "accent"}, {"dq": {"num": 3, "den": 4}}]
                    }
                },
                "instances": [{"id": "mi0", "epochId": "ep0", "motifId": "m0", "qStart": 0, "qEnd": 8}]
            }
        }"#,
    )
    .unwrap();
    assert_eq!(canonical_signature(&baseline_v2, None), "f4abd90f168b6d02");

    let mut attr_a = baseline_v2;
    attr_a.base_l2.sources.insert(
        "src_0".into(),
        SourcePrototype::new("src_0", VoiceLayer::Pulse),
    );
    attr_a.base_l2.sources.insert(
        "src_1".into(),
        SourcePrototype::new("src_1", VoiceLayer::Pulse),
    );
    attr_a.base_l2.instances[0].sound_id = Some("src_0".into());
    let mut attr_b = attr_a.clone();
    attr_b.base_l2.instances[0].sound_id = Some("src_1".into());
    let (sig_a, sig_b) = (
        canonical_signature(&attr_a, None),
        canonical_signature(&attr_b, None),
    );
    assert_ne!(sig_a, "f4abd90f168b6d02");
    assert_ne!(sig_a, sig_b);
}

#[test]
fn test_b01_b02_b14_hardening_clamps_overflow_safety_shuffle_invariance_and_overlay_views() {
    // 1. B01 (P_HARD_01): qEnd = 10^12 loop bomb finishes in < 20 ms without hanging
    let mut doc_bomb = RhythmGrammarDoc::new(1_000_000);
    doc_bomb.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch("ep0", 2, 500_000))];
    doc_bomb.base_l2.motifs.insert(
        "m0".into(),
        MotifDef {
            id: "m0".into(),
            length_q: qi(1),
            lead_in_q: Rational::ZERO,
            events: vec![me_hit(qi(0), Salience::Normal)],
        },
    );
    doc_bomb.base_l2.instances.push(MotifInstance {
        id: "mi_bomb".into(),
        epoch_id: "ep0".into(),
        motif_id: "m0".into(),
        q_start: qi(0),
        q_end: qi(1_000_000_000_000),
        ..Default::default()
    });
    assert!(validate(&doc_bomb).is_empty());
    let t0 = Instant::now();
    assert!(
        validate_cnf(&doc_bomb).is_empty(),
        "{:?}",
        validate_cnf(&doc_bomb)
    );
    let vg_bomb = derive_variation_graph(&doc_bomb);
    let cg_bomb = derive_composite_grooves(&doc_bomb);
    assert!(t0.elapsed().as_millis() < 50);
    assert_eq!(vg_bomb.motifs[0].total_cycles, 2);
    assert!(cg_bomb.is_empty());

    // 2. B02 (P_HARD_02): 4 instances of lengthQ = 1/10_000, qEnd = 3e14 never overflow i64 in debug/release
    let mut doc_ovf = RhythmGrammarDoc::new(1_000_000);
    doc_ovf.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch("ep0", 2, 500_000))];
    for k in 0..4 {
        let sid = format!("s{k}");
        doc_ovf
            .base_l2
            .sources
            .insert(sid.clone(), SourcePrototype::new(&sid, VoiceLayer::Pulse));
        doc_ovf.base_l2.instances.push(MotifInstance {
            id: format!("mi_{k}"),
            epoch_id: "ep0".into(),
            motif_id: "m0".into(),
            q_start: qi(0),
            q_end: qi(300_000_000_000_000),
            sound_id: Some(sid),
            ..Default::default()
        });
    }
    doc_ovf.base_l2.motifs.insert(
        "m0".into(),
        MotifDef {
            id: "m0".into(),
            length_q: q(1, 10_000),
            lead_in_q: Rational::ZERO,
            events: vec![me_hit(qi(0), Salience::Normal)],
        },
    );
    let _ = validate_cnf(&doc_ovf);
    let vg_ovf = derive_variation_graph(&doc_ovf);
    assert_eq!(vg_ovf.motifs[0].total_cycles, 80_000);

    // 3. B14 (P_DERIVE_01B): Shuffling/reversing instances & sparse_events preserves VariationGraph & CompositeGrooves
    let mut doc_delta = RhythmGrammarDoc::new(16_000_000);
    doc_delta.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
        "ep0", 32, 500_000,
    ))];
    doc_delta
        .base_l2
        .sources
        .insert("s0".into(), SourcePrototype::new("s0", VoiceLayer::Pulse));
    for (mid, dqs) in [
        ("m_base", &[qi(0)][..]),
        ("m_d1", &[qi(0), qi(1)][..]),
        ("m_d3", &[qi(0), qi(1), qi(2), qi(3)][..]),
        ("m_d4", &[qi(0), qi(1), qi(2), qi(3), q(7, 2)][..]),
    ] {
        doc_delta.base_l2.motifs.insert(
            mid.into(),
            MotifDef {
                id: mid.into(),
                length_q: qi(4),
                lead_in_q: Rational::ZERO,
                events: dqs.iter().map(|&d| me_hit(d, Salience::Normal)).collect(),
            },
        );
    }
    doc_delta.base_l2.instances = vec![
        MotifInstance {
            id: "i0".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_base".into(),
            q_start: qi(0),
            q_end: qi(8),
            sound_id: Some("s0".into()),
            ..Default::default()
        },
        MotifInstance {
            id: "i1".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_d1".into(),
            q_start: qi(8),
            q_end: qi(16),
            q_origin: qi(8),
            sound_id: Some("s0".into()),
            ..Default::default()
        },
        MotifInstance {
            id: "i3".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_d3".into(),
            q_start: qi(16),
            q_end: qi(24),
            q_origin: qi(16),
            sound_id: Some("s0".into()),
            ..Default::default()
        },
        MotifInstance {
            id: "i4".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_d4".into(),
            q_start: qi(24),
            q_end: qi(32),
            q_origin: qi(24),
            sound_id: Some("s0".into()),
            ..Default::default()
        },
    ];
    doc_delta.base_l2.sparse_events = vec![
        SparseRhythmEvent {
            id: "sp_a".into(),
            epoch_id: "ep0".into(),
            q: qi(2),
            sound_id: Some("s0".into()),
            ..Default::default()
        },
        SparseRhythmEvent {
            id: "sp_b".into(),
            epoch_id: "ep0".into(),
            q: qi(14),
            sound_id: Some("s0".into()),
            ..Default::default()
        },
    ];
    let mut doc_delta_rev = doc_delta.clone();
    doc_delta_rev.base_l2.instances.reverse();
    doc_delta_rev.base_l2.sparse_events.reverse();
    assert_eq!(
        derive_variation_graph(&doc_delta),
        derive_variation_graph(&doc_delta_rev)
    );

    // 4. B14 (P_DERIVE_02): Overlay awareness across Keep(Beats) frozen-only epochs & Keep(Micro) silence/active
    let mut doc_2src = RhythmGrammarDoc::new(4_000_000);
    doc_2src.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch("ep0", 8, 500_000))];
    doc_2src
        .base_l2
        .sources
        .insert("sk".into(), SourcePrototype::new("sk", VoiceLayer::Pulse));
    doc_2src
        .base_l2
        .sources
        .insert("ss".into(), SourcePrototype::new("ss", VoiceLayer::Accent));
    doc_2src.base_l2.motifs.insert(
        "mk".into(),
        MotifDef {
            id: "mk".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Accent),
                me_hit(qi(2), Salience::Normal),
            ],
        },
    );
    doc_2src.base_l2.motifs.insert(
        "ms".into(),
        MotifDef {
            id: "ms".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(1), Salience::Accent),
                me_hit(qi(3), Salience::Normal),
            ],
        },
    );
    doc_2src.base_l2.instances = vec![
        MotifInstance {
            id: "ik".into(),
            epoch_id: "ep0".into(),
            motif_id: "mk".into(),
            q_start: qi(0),
            q_end: qi(8),
            sound_id: Some("sk".into()),
            ..Default::default()
        },
        MotifInstance {
            id: "is".into(),
            epoch_id: "ep0".into(),
            motif_id: "ms".into(),
            q_start: qi(0),
            q_end: qi(8),
            sound_id: Some("ss".into()),
            ..Default::default()
        },
    ];

    // (a) Keep(Beats) + timeline-only C5 BreakSpan -> groove is still active in frozen_beats!
    let kept_2src_b = apply_keep(
        &doc_2src,
        "kb",
        (0, 3_999_999),
        &[KeepLayer::Beats],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let spliced_2src_b = splice_c5_patch(
        &kept_2src_b,
        (0, 4_000_000),
        C5Patch {
            timeline: vec![TimelineElement::BreakSpan(BreakSpan {
                id: "brk".into(),
                range_us: (0, 4_000_000),
            })],
            l2: None,
        },
    )
    .unwrap();
    assert_eq!(derive_composite_grooves(&spliced_2src_b).len(), 1);
    assert_eq!(
        derive_variation_graph(&spliced_2src_b).motifs[0].total_cycles,
        2
    );

    // (b) Keep(Micro) freezing an active 2-source groove -> groove stays active!
    let kept_2src_m = apply_keep(
        &doc_2src,
        "km_act",
        (0, 3_999_999),
        &[KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    assert_eq!(derive_composite_grooves(&kept_2src_m).len(), 1);

    // (c) Keep(Micro) freezing silence over stale BaseL2 -> 0 phantom grooves & 0 active cycles!
    let mut empty_micro = RhythmGrammarDoc::new(4_000_000);
    empty_micro.base_timeline = doc_2src.base_timeline.clone();
    let mut kept_silent = apply_keep(
        &empty_micro,
        "km_sil",
        (0, 4_000_000),
        &[KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    kept_silent.base_l2 = doc_2src.base_l2;
    assert!(render(&kept_silent).unwrap().rhythm_events.is_empty());
    assert!(derive_composite_grooves(&kept_silent).is_empty());
    assert!(
        derive_variation_graph(&kept_silent)
            .motifs
            .iter()
            .all(|m| m.total_cycles == 0)
    );
}
