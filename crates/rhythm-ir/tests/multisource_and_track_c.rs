// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

//! Comprehensive verification suite for settled multi-source `rhythm-ir` (`D1 = A`, `D2 = A`),
//! `derive_composite_grooves`, `derive_variation_graph`, `validate_cnf`, `canonicalize_l2`,
//! and all 9 Track C Tier-I `Act on` findings (`F01`–`F09` / `P01`–`P13`).

use ensomi_rhythm_ir::*;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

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
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(1), Salience::Accent),
                me_hit(qi(3), Salience::Accent),
            ],
        },
    );
    motifs.insert(
        "m_hat".into(),
        MotifDef {
            id: "m_hat".into(),
            length_q: qi(1),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Ghost),
                me_hit(q(1, 2), Salience::Ghost),
            ],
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
            // Verse: Kick + Snare [0, 32)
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
            // Chorus: Kick + Snare [0, 32), Hat enters at [16, 32), Polymetric 3/2 cymbal on [4, 16)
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
            // Outro: Kick + Snare [0, 16) (homologous to Verse & Chorus [0, 16)!)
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

    // Exact wire round-trip identity & non-colliding sourceId vs soundId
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

    // Derived composite grooves: polymetric 3/2 cymbal does NOT fragment Chorus [0, 16) Kick+Snare,
    // and Verse [0, 32), Chorus [0, 16), and Outro [0, 16) share the EXACT same groove_id!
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
    // 1. [AAAB] x 8 across Delta in {1, 2, 3} + 1-shot sparse turnaround
    let extras = [q(7, 2), q(3, 2), q(5, 2)];
    for delta in [1usize, 2, 3] {
        let mut doc = RhythmGrammarDoc::new(64_000_000);
        doc.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
            "ep0", 128, 500_000,
        ))];
        doc.base_l2.sources.insert(
            "src_0".into(),
            SourcePrototype::new("src_0", VoiceLayer::Pulse),
        );
        let mut sp = Vec::new();
        let mut idx = 0usize;
        for phrase in 0..8i64 {
            for bar_in_p in 0..4i64 {
                let b0 = (phrase * 4 + bar_in_p) * 4;
                for beat in 0..4i64 {
                    sp.push(SparseRhythmEvent {
                        id: format!("s_{idx}"),
                        epoch_id: "ep0".into(),
                        q: qi(b0 + beat),
                        sound_id: Some("src_0".into()),
                        ..Default::default()
                    });
                    idx += 1;
                }
                if bar_in_p == 3 {
                    for &ex in &extras[..delta] {
                        sp.push(SparseRhythmEvent {
                            id: format!("s_{idx}"),
                            epoch_id: "ep0".into(),
                            q: Rational::from_frac_bounded(Frac128::from_int(b0) + ex.to_frac128())
                                .unwrap(),
                            sound_id: Some("src_0".into()),
                            ..Default::default()
                        });
                        idx += 1;
                    }
                }
            }
        }
        doc.base_l2.sparse_events = sp;

        let canon = canonicalize_l2(&doc);
        assert!(
            validate_cnf(&canon).is_empty(),
            "delta={delta}: {:?}",
            validate_cnf(&canon)
        );
        assert_eq!(
            canonical_signature(&canon, None),
            canonical_signature(&doc, None)
        );
        assert_eq!(
            canon.base_l2.motifs.len(),
            2,
            "delta={delta} must promote both A and A'"
        );
        assert_eq!(canon.base_l2.instances.len(), 16);
        assert!(canon.base_l2.sparse_events.is_empty());

        let vg = derive_variation_graph(&canon);
        assert_eq!(vg.edges.len(), 1);
        assert_eq!(vg.edges[0].delta_struct, delta);
        assert_eq!(vg.edges[0].added_dqs.len(), delta);
        assert_eq!(vg.edges[0].shared_sounds, vec!["src_0".to_string()]);
    }

    // 2. EXT-2: 4-stage progressive build-up A0 (8x) -> A1 (+1, 4x) -> A2 (+1, 4x) -> A3 (+1, 4x)
    // A3 must NEVER be orphaned: A0-A1 (d=1), A1-A2 (d=1), A2-A3 (d=1), and A0-A3 (d=3) all link!
    let stages: [&[Rational]; 4] = [
        &[qi(0), qi(2)],
        &[qi(0), qi(1), qi(2)],
        &[qi(0), qi(1), qi(2), qi(3)],
        &[qi(0), qi(1), qi(2), qi(3), q(7, 2)],
    ];
    let counts = [8i64, 4, 4, 4];
    let mut doc_chain = RhythmGrammarDoc::new(40_000_000);
    doc_chain.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
        "ep0", 80, 500_000,
    ))];
    let mut cur_bar = 0i64;
    let mut sp_id = 0usize;
    for (st_evs, &cnt) in stages.iter().zip(&counts) {
        for _ in 0..cnt {
            for &dq in *st_evs {
                doc_chain.base_l2.sparse_events.push(SparseRhythmEvent {
                    id: format!("c_{sp_id}"),
                    epoch_id: "ep0".into(),
                    q: Rational::from_frac_bounded(
                        Frac128::from_int(cur_bar * 4) + dq.to_frac128(),
                    )
                    .unwrap(),
                    ..Default::default()
                });
                sp_id += 1;
            }
            cur_bar += 1;
        }
    }
    let canon_chain = canonicalize_l2(&doc_chain);
    assert!(validate_cnf(&canon_chain).is_empty());
    assert_eq!(canon_chain.base_l2.motifs.len(), 4);
    let vg_chain = derive_variation_graph(&canon_chain);
    let d1_edges: Vec<_> = vg_chain
        .edges
        .iter()
        .filter(|e| e.delta_struct == 1)
        .collect();
    assert_eq!(
        d1_edges.len(),
        3,
        "All 3 adjacent build-up steps must connect with delta_struct=1"
    );

    // 3. EXT-1 stability: [A, B] x 4 vs [B] + [A, B] x 4 keeps identical content-addressed MotifDef IDs!
    let mk_abab = |with_intro_b: bool| -> RhythmGrammarDoc {
        let n_bars = if with_intro_b { 9 } else { 8 };
        let mut d = RhythmGrammarDoc::new(n_bars * 2_000_000);
        d.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
            "ep0",
            n_bars * 4,
            500_000,
        ))];
        let mut k = 0usize;
        for b in 0..n_bars {
            let is_b = if with_intro_b { b % 2 == 0 } else { b % 2 == 1 };
            let pat: &[Rational] = if is_b {
                &[qi(0), qi(1), qi(2), qi(3), q(7, 2)]
            } else {
                &[qi(0), qi(1), qi(2), qi(3)]
            };
            for &dq in pat {
                d.base_l2.sparse_events.push(SparseRhythmEvent {
                    id: format!("ab_{k}"),
                    epoch_id: "ep0".into(),
                    q: Rational::from_frac_bounded(Frac128::from_int(b * 4) + dq.to_frac128())
                        .unwrap(),
                    ..Default::default()
                });
                k += 1;
            }
        }
        canonicalize_l2(&d)
    };
    let c_no_intro = mk_abab(false);
    let c_with_intro = mk_abab(true);
    assert_eq!(c_no_intro.base_l2.motifs, c_with_intro.base_l2.motifs);
}

#[test]
fn test_f01_p03_bar_bound_rejects_4bar_aaab_unrolling_and_preserves_indivisible_2bar_3_2_clave() {
    // 1. P03 4-bar monolithic AAAB x 2 (lengthQ = 16 in 4/4) rejected by validate_cnf & decomposed by canonicalize_l2
    let mut doc_4bar = RhythmGrammarDoc::new(16_000_000);
    doc_4bar.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
        "ep0", 32, 500_000,
    ))];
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
    assert!(validate(&doc_4bar).is_empty());
    let cnf_errs = validate_cnf(&doc_4bar);
    assert!(
        cnf_errs.iter().any(|e| e.contains("F01")),
        "Expected F01 error, got {cnf_errs:?}"
    );

    let canon = canonicalize_l2(&doc_4bar);
    assert!(
        validate_cnf(&canon).is_empty(),
        "{:?}",
        validate_cnf(&canon)
    );
    assert_eq!(canonical_signature(&canon, None), "f1f938e50dedbe38");
    assert!(canon.base_l2.motifs.values().all(|m| m.length_q == qi(4)));

    // 2. Indivisible 2-bar 3-2 Son Clave ({0, 3/2, 3} | {5, 6}, delta_struct = 5 > 2) x 4 on [0, 32)
    let mut doc_clave = RhythmGrammarDoc::new(16_000_000);
    doc_clave.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
        "ep0", 32, 500_000,
    ))];
    doc_clave.base_l2.sources.insert(
        "src_clave".into(),
        SourcePrototype::new("src_clave", VoiceLayer::Accent),
    );
    let clave_evs = vec![
        me_hit(qi(0), Salience::Accent),
        me_hit(q(3, 2), Salience::Accent),
        me_hit(qi(3), Salience::Accent),
        me_hit(qi(5), Salience::Normal),
        me_hit(qi(6), Salience::Normal),
    ];
    doc_clave.base_l2.motifs.insert(
        "m_clave_3_2".into(),
        MotifDef {
            id: "m_clave_3_2".into(),
            length_q: qi(8),
            lead_in_q: Rational::ZERO,
            events: clave_evs,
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
    let canon_clave = canonicalize_l2(&doc_clave);
    assert!(
        validate_cnf(&canon_clave).is_empty(),
        "{:?}",
        validate_cnf(&canon_clave)
    );
    assert_eq!(canon_clave.base_l2.motifs.len(), 1);
    assert_eq!(
        canon_clave.base_l2.motifs.values().next().unwrap().length_q,
        qi(8)
    );
    assert_eq!(
        canonical_signature(&canon_clave, None),
        canonical_signature(&doc_clave, None)
    );
    assert_eq!(
        canonicalize_l2(&canon_clave),
        canon_clave,
        "canonicalize_l2 idempotence on 2-bar clave"
    );

    // 3. [A, A, A, C] x 2 where Delta_struct(A, C) = 4 > 2: because A repeats independently on Bars 1-2,
    // (Bar 3 A + Bar 4 C) must NEVER be swallowed into a bogus 2-bar motif!
    let mut doc_aaac = RhythmGrammarDoc::new(16_000_000);
    doc_aaac.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
        "ep0", 32, 500_000,
    ))];
    let mut sp_k = 0usize;
    for bar in 0..8i64 {
        let pat: &[Rational] = if bar % 4 == 3 {
            &[q(1, 2), q(3, 2), q(5, 2), q(7, 2)] // C: 4 offbeats (Delta(A, C) = 8 > 2!)
        } else {
            &[qi(0), qi(1), qi(2), qi(3)] // A: 4 onbeats
        };
        for &dq in pat {
            doc_aaac.base_l2.sparse_events.push(SparseRhythmEvent {
                id: format!("ac_{sp_k}"),
                epoch_id: "ep0".into(),
                q: Rational::from_frac_bounded(Frac128::from_int(bar * 4) + dq.to_frac128())
                    .unwrap(),
                ..Default::default()
            });
            sp_k += 1;
        }
    }
    let canon_aaac = canonicalize_l2(&doc_aaac);
    assert!(
        validate_cnf(&canon_aaac).is_empty(),
        "{:?}",
        validate_cnf(&canon_aaac)
    );
    assert!(
        canon_aaac
            .base_l2
            .motifs
            .values()
            .all(|m| m.length_q == qi(4))
    );
}

#[test]
fn test_f02_p10_ratio_2_3_subcell_binary_ban_and_per_sound_class_partner_scope() {
    let mk_2_3_base = || {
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
                grid_div: 1,
                ratio: q(2, 3),
            }),
            span_tuplets: vec![],
        });
        d
    };

    // P10 Encoding A (explicit den=3 triplet roll + 10/3 pickup) vs Encoding B (binary 1/4 + 13/4)
    let mut doc_triplet = mk_2_3_base();
    doc_triplet.base_l2.motifs.insert(
        "m0".into(),
        MotifDef {
            id: "m0".into(),
            length_q: qi(1),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Normal),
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

    let mut doc_binary = mk_2_3_base();
    doc_binary.base_l2.motifs.insert(
        "m0".into(),
        MotifDef {
            id: "m0".into(),
            length_q: qi(1),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Normal),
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
    let bin_errs = validate_cnf(&doc_binary);
    assert!(
        bin_errs.iter().any(|e| e.contains("F02")),
        "Expected F02 on sub-cell 1/4, got {bin_errs:?}"
    );

    // Canonicalizer maps both onto the exact same canonical AST with 0 us render parity!
    let mut doc_t_bar = mk_2_3_base();
    let mut doc_b_bar = mk_2_3_base();
    for b in 0..4i64 {
        for &(dt, db) in &[(qi(0), qi(0)), (q(1, 3), q(1, 4)), (q(2, 3), q(1, 2))] {
            doc_t_bar.base_l2.sparse_events.push(SparseRhythmEvent {
                id: format!("t_{b}_{dt}"),
                epoch_id: "ep0".into(),
                q: Rational::from_frac_bounded(Frac128::from_int(b) + dt.to_frac128()).unwrap(),
                ..Default::default()
            });
            doc_b_bar.base_l2.sparse_events.push(SparseRhythmEvent {
                id: format!("b_{b}_{db}"),
                epoch_id: "ep0".into(),
                q: Rational::from_frac_bounded(Frac128::from_int(b) + db.to_frac128()).unwrap(),
                ..Default::default()
            });
        }
    }
    let ct = canonicalize_l2(&doc_t_bar);
    let cb = canonicalize_l2(&doc_b_bar);
    assert_eq!(ct, cb);
    assert!(validate_cnf(&ct).is_empty());

    // Cross-sound-class partner isolation: vocal 10/3 pickup must NOT break bass [0, 1/2] shuffle on Beat 3!
    let mut doc_multi = mk_2_3_base();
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

    // Bare [0, 2/3] shuffle on src_bass without 1/3 partner MUST be rejected by validate_cnf (F02)
    let mut doc_bare_2_3 = doc_multi.clone();
    doc_bare_2_3
        .base_l2
        .motifs
        .get_mut("m_shuf")
        .unwrap()
        .events[1]
        .dq = q(2, 3);
    let bare_errs = validate_cnf(&doc_bare_2_3);
    assert!(
        bare_errs.iter().any(|e| e.contains("F02")),
        "Expected F02 on bare 2/3, got {bare_errs:?}"
    );
}

#[test]
fn test_f03_p11_negative_lead_in_boundary_canonicality_and_per_stream_virtual_beat_isolation() {
    let ep = linear_epoch("ep0", 16, 500_000);
    // 1. SongStart unrealized leadInQ = -1/4 rejected by validate_cnf & canonicalized to [0, 4)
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
    let errs = validate_cnf(&doc_neg);
    assert!(
        errs.iter().any(|e| e.contains("F03")),
        "Expected F03, got {errs:?}"
    );

    let canon_neg = canonicalize_l2(&doc_neg);
    assert!(
        validate_cnf(&canon_neg).is_empty(),
        "{:?}",
        validate_cnf(&canon_neg)
    );
    assert_eq!(canonical_signature(&canon_neg, None), "5d6f3e5803a7f0cf");
    assert!(
        canon_neg
            .base_l2
            .motifs
            .values()
            .all(|m| m.lead_in_q == Rational::ZERO)
    );

    // When q_start = 4 > q_ep_min = 0, pre-qStart pickup at 15/4 IS realized -> validate_cnf accepts!
    let mut doc_realized = doc_neg.clone();
    doc_realized.base_l2.instances[0].q_start = qi(4);
    doc_realized.base_l2.instances[0].q_origin = qi(4);
    assert!(
        validate_cnf(&doc_realized).is_empty(),
        "{:?}",
        validate_cnf(&doc_realized)
    );

    // 2. Per-stream virtual beat isolation: Pulse src_kick resting at dq=0 + Counter src_synth anticipating -> 0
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
    let rend = render(&doc_streams).unwrap();
    assert_eq!(rend.beats[0].realization, Realization::Virtual);
}

#[test]
fn test_f04_p09_all_four_rust_kernel_hazards_closed_and_relabel_sound_id() {
    // 1. deny_unknown_fields consistency across SparseRhythmEvent, MotifDef, MotifEvent, BaseL2, SourcePrototype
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
            timeline: vec![TimelineElement::PulseEpoch(patch_ep.clone())],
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
    assert_eq!(
        evs_2_5s.len(),
        1,
        "Zero stale duplicate events inside Keep(Beats) when Micro unlocked"
    );
    assert_eq!(evs_2_5s[0].source_id, "mi_src0_bar2");
    assert_eq!(evs_2_5s[0].sound_id.as_deref(), Some("src_0"));

    // Also verify second sequential L2 C5 patch over already-split frozen-only epoch `"ep0"`!
    let mut patch_l2_round2 = BaseL2::default();
    patch_l2_round2.sources.insert(
        "src_1".into(),
        SourcePrototype::new("src_1", VoiceLayer::Counter),
    );
    patch_l2_round2.motifs = doc_hitl.base_l2.motifs.clone();
    patch_l2_round2.instances = vec![
        MotifInstance {
            id: "mi_src1_bar2".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_hit".into(),
            q_start: qi(4),
            q_end: qi(8),
            sound_id: Some("src_1".into()),
            ..Default::default()
        },
        MotifInstance {
            id: "mi_src1_bar3".into(),
            epoch_id: "ep_mid".into(),
            motif_id: "m_hit".into(),
            q_start: qi(0),
            q_end: qi(4),
            sound_id: Some("src_1".into()),
            ..Default::default()
        },
    ];
    let spliced2 = splice_c5_patch(
        &spliced,
        (2_000_000, 6_000_000),
        C5Patch {
            timeline: vec![TimelineElement::PulseEpoch(patch_ep)],
            l2: Some(patch_l2_round2),
        },
    )
    .unwrap();
    let evs_r2: Vec<_> = render(&spliced2)
        .unwrap()
        .rhythm_events
        .into_iter()
        .filter(|e| e.at_us == 2_500_000)
        .collect();
    assert_eq!(evs_r2.len(), 1);
    assert_eq!(evs_r2[0].sound_id.as_deref(), Some("src_1"));

    // 3. 90 BPM / 62% swing straight hat + seed_base_from_keep passes validate() with 0 errors (exact P09 JSON!)
    let doc_90bpm: RhythmGrammarDoc = serde_json::from_str(
        r#"{
            "version": "rhythm-grammar-ir.v2",
            "durationUs": 2666668,
            "baseTimeline": [{
                "kind": "pulse_epoch", "id": "ep90", "rangeUs": [0, 2666668],
                "keyframes": [{"qRef": 0, "atUs": 0, "downbeat": true}, {"qRef": 4, "atUs": 2666668}],
                "gauge": {"meter": {"numerator": 4, "denominator": 4}, "downbeatModQ": 0}
            }],
            "baseL2": {
                "timeFields": [{
                    "id": "tf_sw62", "epochId": "ep90", "qStart": 0, "qEnd": 4,
                    "swing": {"gridDiv": 2, "ratio": {"num": 31, "den": 50}}
                }]
            },
            "overlays": [{
                "id": "k_micro_straight_hat",
                "rangeUs": [0, 1000000],
                "stage": "human_accepted",
                "frozenMicro": {
                    "windows": [{"startUs": 0, "endUs": 1000000}],
                    "events": [{
                        "sourceId": "mi_straight_hat",
                        "epochId": "ep90",
                        "q": {"num": 1, "den": 4},
                        "atUs": 166667,
                        "sample": 8000,
                        "kind": "rhythm",
                        "layer": "counter",
                        "salience": "normal",
                        "articulation": "hit",
                        "weight": 0.72
                    }]
                }
            }]
        }"#,
    )
    .unwrap();
    assert!(validate(&doc_90bpm).is_empty());
    let seeded_90 = seed_base_from_keep(&doc_90bpm, (0, 1_000_000), &[KeepLayer::Micro]);
    assert!(
        validate(&seeded_90).is_empty(),
        "post-seed errors: {:?}",
        validate(&seeded_90)
    );
    assert_eq!(
        seeded_90.base_l2.sparse_events[0].swing_policy,
        SwingPolicy::Straight
    );
    assert_eq!(seeded_90.base_l2.sparse_events[0].offset_us, 0);
    let reopened_90 = reopen_keep(&seeded_90, (0, 1_000_000), &[KeepLayer::Micro]);
    assert_eq!(
        render(&reopened_90).unwrap().rhythm_events[0].at_us,
        166_667
    );

    // 4. 115 BPM / 62% swing C5 flank classification preserves straight left-flank hat (< 59_415_000 us)
    let mut doc_115 = RhythmGrammarDoc::new(62_000_000);
    doc_115.base_timeline = vec![TimelineElement::PulseEpoch(PulseEpoch {
        id: "ep115".into(),
        range_us: (58_489_130, 60_576_087),
        keyframes: vec![
            BeatKeyframe {
                q_ref: qi(0),
                at_us: eu(58_489_130),
                hold_us: 0,
                interp_to_next: InterpMode::Linear,
                downbeat: Some(true),
            },
            BeatKeyframe {
                q_ref: qi(4),
                at_us: eu(60_576_087),
                hold_us: 0,
                interp_to_next: InterpMode::Linear,
                downbeat: None,
            },
        ],
        ..linear_epoch("ep115", 4, 521_739)
    })];
    doc_115.base_l2.time_fields.push(TimeFieldSpan {
        id: "tf62".into(),
        epoch_id: "ep115".into(),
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
    doc_115.base_l2.sparse_events.push(SparseRhythmEvent {
        id: "sp_air_hat".into(),
        epoch_id: "ep115".into(),
        q: q(7, 4), // 58_489_130 + 1.75 * 521_739.25 = 59_402_174 us < 59_415_000 us (swung would be 59_433_478 us!)
        swing_policy: SwingPolicy::Straight,
        ..Default::default()
    });
    let cut_115 = splice_c5_patch(
        &doc_115,
        (59_415_000, 60_576_087),
        C5Patch {
            timeline: vec![TimelineElement::BreakSpan(BreakSpan {
                id: "brk_c5".into(),
                range_us: (59_415_000, 60_576_087),
            })],
            l2: None,
        },
    )
    .unwrap();
    let r_115 = render(&cut_115).unwrap();
    assert_eq!(
        r_115.rhythm_events.len(),
        1,
        "Out-of-scope straight left-flank hat must survive C5"
    );
    assert_eq!(r_115.rhythm_events[0].at_us, 59_402_174);

    // 5. relabel_sound_id merges src_3 -> src_2 across BaseL2 & FrozenMicroSlice with 0 us shift
    let kept_relabel = apply_keep(
        &spliced2,
        "k_micro_freeze",
        (2_000_000, 3_000_000),
        &[KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let relabeled = relabel_sound_id(&kept_relabel, "src_1", "src_merged");
    assert!(
        validate(&relabeled).is_empty(),
        "{:?}",
        validate(&relabeled)
    );
    assert!(!relabeled.base_l2.sources.contains_key("src_1"));
    assert!(relabeled.base_l2.sources.contains_key("src_merged"));
    let r_rel = render(&relabeled).unwrap();
    let ev_rel = r_rel
        .rhythm_events
        .iter()
        .find(|e| e.at_us == 2_500_000)
        .unwrap();
    assert_eq!(ev_rel.sound_id.as_deref(), Some("src_merged"));
}

#[test]
fn test_f05_p05_dual_non50_swing_via_swing_policy_override() {
    // Simultaneous 56% hi-hat + 63% bass @ 120 BPM (500_000 us/beat)
    let mut doc = RhythmGrammarDoc::new(4_000_000);
    doc.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch("ep0", 8, 500_000))];
    doc.base_l2.sources.insert(
        "src_bass".into(),
        SourcePrototype::new("src_bass", VoiceLayer::Pulse),
    );
    doc.base_l2.sources.insert(
        "src_hat".into(),
        SourcePrototype::new("src_hat", VoiceLayer::Counter),
    );
    doc.base_l2.time_fields.push(TimeFieldSpan {
        id: "tf_63".into(),
        epoch_id: "ep0".into(),
        q_start: qi(0),
        q_end: qi(8),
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
            q_end: qi(8),
            sound_id: Some("src_bass".into()),
            swing_policy: SwingPolicy::Inherit,
            ..Default::default()
        },
        MotifInstance {
            id: "mi_hat".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_16".into(),
            q_start: qi(0),
            q_end: qi(8),
            sound_id: Some("src_hat".into()),
            swing_policy: SwingPolicy::Override(SwingSpec {
                grid_div: 2,
                ratio: q(14, 25), // 56%
            }),
            ..Default::default()
        },
    ];

    assert!(validate_cnf(&doc).is_empty(), "{:?}", validate_cnf(&doc));
    let wire = serde_json::to_string(&doc).unwrap();
    let wire_v: Value = serde_json::from_str(&wire).unwrap();
    assert!(
        wire_v["baseL2"]["instances"][0]
            .get("swingPolicy")
            .is_none()
    );
    assert!(
        wire_v["baseL2"]["instances"][1]
            .get("swingPolicy")
            .is_some()
    );
    assert_eq!(
        serde_json::from_str::<RhythmGrammarDoc>(&wire).unwrap(),
        doc
    );

    let rend = render(&doc).unwrap();
    // At q = 1/4 under grid_div=2: 56% -> 0.28 * 500_000 = 140_000 us; 63% -> 0.315 * 500_000 = 157_500 us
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
    assert_eq!(hat_q14.at_us, 140_000);
    assert_eq!(bass_q14.at_us, 157_500);
}

#[test]
fn test_f06_p07_deterministic_full_vector_dp_tie_breaker_on_ab_axb_and_aaba() {
    // Construct a song with:
    // - ep_intro [0, 8): [A, A]
    // - ep_mid   [8, 20): [A, X, B] where X is 1-shot (reuse=1) with Delta(A, X)=1 and Delta(B, X)=1!
    // - ep_ab    [20, 28): [A, B]
    // - ep_aaba  [28, 44): [A, A, B, A]
    // - ep_outro [44, 52): [B, B]
    // Specifically: A = {0, 2}, B = {0, 1, 2, 3}, X = {0, 1, 2} (Delta(A, X) = 1 (+1), Delta(B, X) = 1 (-3))!
    let pat_a = [qi(0), qi(2)];
    let pat_x = [qi(0), qi(1), qi(2)];
    let pat_b = [qi(0), qi(1), qi(2), qi(3)];

    let epochs_spec: [(&str, i64, &[&[Rational]]); 5] = [
        ("ep_intro", 0, &[&pat_a, &pat_a]),
        ("ep_axb", 4_000_000, &[&pat_a, &pat_x, &pat_b]),
        ("ep_ab", 10_000_000, &[&pat_a, &pat_b]),
        ("ep_aaba", 14_000_000, &[&pat_a, &pat_a, &pat_b, &pat_a]),
        ("ep_outro", 22_000_000, &[&pat_b, &pat_b]),
    ];

    let mut doc = RhythmGrammarDoc::new(26_000_000);
    doc.base_l2.sources.insert(
        "src_0".into(),
        SourcePrototype::new("src_0", VoiceLayer::Pulse),
    );
    let mut sp_id = 0usize;
    for (idx, &(eid, t0, bars)) in epochs_spec.iter().enumerate() {
        let total_q = (bars.len() as i64) * 4;
        let t1 = t0 + total_q * 500_000;
        doc.base_timeline
            .push(TimelineElement::PulseEpoch(PulseEpoch {
                id: eid.into(),
                range_us: (t0, t1),
                keyframes: vec![
                    BeatKeyframe {
                        q_ref: qi(0),
                        at_us: eu(t0),
                        hold_us: 0,
                        interp_to_next: InterpMode::Linear,
                        downbeat: Some(true),
                    },
                    BeatKeyframe {
                        q_ref: qi(total_q),
                        at_us: eu(t1),
                        hold_us: 0,
                        interp_to_next: InterpMode::Linear,
                        downbeat: None,
                    },
                ],
                junction_from_prev: if idx == 0 {
                    Junction::SongStart
                } else {
                    Junction::Continuous
                },
                ..linear_epoch(eid, total_q, 500_000)
            }));
        for (b_idx, bar_evs) in bars.iter().enumerate() {
            for &dq in *bar_evs {
                doc.base_l2.sparse_events.push(SparseRhythmEvent {
                    id: format!("sp_{sp_id}"),
                    epoch_id: eid.into(),
                    q: Rational::from_frac_bounded(
                        Frac128::from_int((b_idx as i64) * 4) + dq.to_frac128(),
                    )
                    .unwrap(),
                    sound_id: Some("src_0".into()),
                    ..Default::default()
                });
                sp_id += 1;
            }
        }
    }

    let canon = canonicalize_l2(&doc);
    assert!(
        validate_cnf(&canon).is_empty(),
        "{:?}",
        validate_cnf(&canon)
    );
    assert_eq!(
        canonical_signature(&canon, None),
        canonical_signature(&doc, None)
    );
    assert_eq!(
        canon.base_l2.motifs.len(),
        2,
        "Only A and B have reuse >= 2; 1-shot X stays sparse"
    );

    // Verify [A, X, B] on ep_axb deterministically picks causal left-extension: Inst(m_A, [0, 8)) + Inst(m_B, [8, 12))!
    let axb_insts: Vec<_> = canon
        .base_l2
        .instances
        .iter()
        .filter(|i| i.epoch_id == "ep_axb")
        .collect();
    assert_eq!(axb_insts.len(), 2);
    assert_eq!((axb_insts[0].q_start, axb_insts[0].q_end), (qi(0), qi(8)));
    assert_eq!((axb_insts[1].q_start, axb_insts[1].q_end), (qi(8), qi(12)));

    // Verify [A, B] on ep_ab and [A, A, B, A] on ep_aaba both emit m_B cleanly (zero positional flip!)
    let ab_insts: Vec<_> = canon
        .base_l2
        .instances
        .iter()
        .filter(|i| i.epoch_id == "ep_ab")
        .collect();
    assert_eq!(ab_insts.len(), 2);
    let aaba_insts: Vec<_> = canon
        .base_l2
        .instances
        .iter()
        .filter(|i| i.epoch_id == "ep_aaba")
        .collect();
    assert_eq!(aaba_insts.len(), 3);
    assert_eq!(
        (aaba_insts[1].q_start, aaba_insts[1].q_end),
        (qi(8), qi(12))
    );
}

#[test]
fn test_f07_p06_unison_doubling_s_kick_and_s_sub_share_one_motif_def_zero_ambiguity() {
    let mk_unison = |order: [&str; 2]| -> RhythmGrammarDoc {
        let mut d = RhythmGrammarDoc::new(8_000_000);
        d.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
            "ep0", 16, 500_000,
        ))];
        for sid in order {
            d.base_l2
                .sources
                .insert(sid.into(), SourcePrototype::new(sid, VoiceLayer::Pulse));
            for bar in 0..4i64 {
                for beat in 0..4i64 {
                    d.base_l2.sparse_events.push(SparseRhythmEvent {
                        id: format!("{sid}_{bar}_{beat}"),
                        epoch_id: "ep0".into(),
                        q: qi(bar * 4 + beat),
                        sound_id: Some(sid.into()),
                        salience: if beat == 0 {
                            Salience::Accent
                        } else {
                            Salience::Normal
                        },
                        ..Default::default()
                    });
                }
            }
        }
        canonicalize_l2(&d)
    };

    let c_ab = mk_unison(["s_kick", "s_sub"]);
    let c_ba = mk_unison(["s_sub", "s_kick"]);
    assert!(validate_cnf(&c_ab).is_empty());
    assert_eq!(
        c_ab, c_ba,
        "100% permutation-invariant canonical AST on unison doubling"
    );
    assert_eq!(c_ab.base_l2.motifs.len(), 1);
    assert_eq!(c_ab.base_l2.motifs.values().next().unwrap().events.len(), 4);
    assert_eq!(c_ab.base_l2.instances.len(), 2);

    // Render preserves BOTH simultaneous Pulse sound classes (32 total hits = 16 kick + 16 sub)
    let rend = render(&c_ab).unwrap();
    assert_eq!(rend.rhythm_events.len(), 32);
    let sounds_at_0: BTreeSet<_> = rend
        .rhythm_events
        .iter()
        .filter(|e| e.at_us == 0)
        .filter_map(|e| e.sound_id.as_deref())
        .collect();
    assert_eq!(sounds_at_0, ["s_kick", "s_sub"].into_iter().collect());
}

#[test]
fn test_f08_p12_per_source_reuse_anchor_and_live_microtiming_jitter_resilience() {
    // 1. H3: 1 + 1 accidental cross-voice coincidence (src_kick Bar 0 + src_vocal Bar 2) blocked from MotifDef
    let mut doc_1plus1 = RhythmGrammarDoc::new(8_000_000);
    doc_1plus1.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
        "ep0", 16, 500_000,
    ))];
    doc_1plus1.base_l2.sources.insert(
        "src_kick".into(),
        SourcePrototype::new("src_kick", VoiceLayer::Pulse),
    );
    doc_1plus1.base_l2.sources.insert(
        "src_vocal".into(),
        SourcePrototype::new("src_vocal", VoiceLayer::Counter),
    );
    for &(sid, bar_q0) in &[("src_kick", 0i64), ("src_vocal", 8i64)] {
        for &(idx, dq) in &[(0, qi(0)), (1, q(3, 2)), (2, qi(3))] {
            doc_1plus1.base_l2.sparse_events.push(SparseRhythmEvent {
                id: format!("{sid}_{idx}"),
                epoch_id: "ep0".into(),
                q: Rational::from_frac_bounded(Frac128::from_int(bar_q0) + dq.to_frac128())
                    .unwrap(),
                sound_id: Some(sid.into()),
                ..Default::default()
            });
        }
    }
    let canon_1plus1 = canonicalize_l2(&doc_1plus1);
    assert!(validate_cnf(&canon_1plus1).is_empty());
    assert!(
        canon_1plus1.base_l2.motifs.is_empty(),
        "1+1 cross-voice coincidence must NOT create a MotifDef"
    );
    assert_eq!(canon_1plus1.base_l2.sparse_events.len(), 6);

    // Also verify validate_cnf explicitly rejects a hand-authored 1+1 MotifDef (max_s reuse = 1 < 2)
    let mut bad_1plus1 = doc_1plus1.clone();
    bad_1plus1.base_l2.sparse_events.clear();
    bad_1plus1.base_l2.motifs.insert(
        "m_coinc".into(),
        MotifDef {
            id: "m_coinc".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Normal),
                me_hit(q(3, 2), Salience::Normal),
                me_hit(qi(3), Salience::Normal),
            ],
        },
    );
    bad_1plus1.base_l2.instances = vec![
        MotifInstance {
            id: "mi_k".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_coinc".into(),
            q_start: qi(0),
            q_end: qi(4),
            sound_id: Some("src_kick".into()),
            ..Default::default()
        },
        MotifInstance {
            id: "mi_v".into(),
            epoch_id: "ep0".into(),
            motif_id: "m_coinc".into(),
            q_start: qi(8),
            q_end: qi(12),
            sound_id: Some("src_vocal".into()),
            ..Default::default()
        },
    ];
    let bad_errs = validate_cnf(&bad_1plus1);
    assert!(
        bad_errs.iter().any(|e| e.contains("F08")),
        "Expected F08 error, got {bad_errs:?}"
    );

    // 2. H4: Live 8-bar snare backbeat with realistic microtiming jitter >= 250..5000 us preserves 1 MotifDef!
    let offsets_beat1 = [-620, 310, -250, 1_480, -910, 420, -180, 2_750];
    let offsets_beat3 = [4_120, -1_350, 890, -2_640, 530, -4_800, 1_190, -310];
    let mut doc_live = RhythmGrammarDoc::new(16_000_000);
    doc_live.base_timeline = vec![TimelineElement::PulseEpoch(linear_epoch(
        "ep0", 32, 500_000,
    ))];
    doc_live.base_l2.sources.insert(
        "src_snare".into(),
        SourcePrototype::new("src_snare", VoiceLayer::Accent),
    );
    for bar in 0..8usize {
        doc_live.base_l2.sparse_events.push(SparseRhythmEvent {
            id: format!("sn1_{bar}"),
            epoch_id: "ep0".into(),
            q: qi((bar as i64) * 4 + 1),
            sound_id: Some("src_snare".into()),
            salience: Salience::Accent,
            offset_us: offsets_beat1[bar],
            ..Default::default()
        });
        doc_live.base_l2.sparse_events.push(SparseRhythmEvent {
            id: format!("sn3_{bar}"),
            epoch_id: "ep0".into(),
            q: qi((bar as i64) * 4 + 3),
            sound_id: Some("src_snare".into()),
            salience: Salience::Accent,
            offset_us: offsets_beat3[bar],
            ..Default::default()
        });
    }
    let canon_live = canonicalize_l2(&doc_live);
    assert!(
        validate_cnf(&canon_live).is_empty(),
        "{:?}",
        validate_cnf(&canon_live)
    );
    assert_eq!(
        canon_live.base_l2.motifs.len(),
        1,
        "Live microtiming jitter must NOT destroy MotifDef"
    );
    assert_eq!(canon_live.base_l2.instances.len(), 1);
    assert_eq!(
        (
            canon_live.base_l2.instances[0].q_start,
            canon_live.base_l2.instances[0].q_end
        ),
        (qi(0), qi(32))
    );
    // Lower median of sorted [-910, -620, -250, -180, 310, 420, 1480, 2750] (idx 3) == -180 us!
    let md_live = canon_live.base_l2.motifs.values().next().unwrap();
    assert_eq!(md_live.events[0].offset_us, -180);
    // Exact 0 us timestamp parity across all 16 live hits!
    let ts_orig: Vec<i64> = render(&doc_live)
        .unwrap()
        .rhythm_events
        .into_iter()
        .map(|e| e.at_us)
        .collect();
    let ts_canon: Vec<i64> = render(&canon_live)
        .unwrap()
        .rhythm_events
        .into_iter()
        .map(|e| e.at_us)
        .collect();
    assert_eq!(ts_canon, ts_orig);
}

#[test]
fn test_f09_p13_canonical_signature_backwards_sha256_parity_and_attributed_sensitivity() {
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

    // In attributed mode, swapping sound_id between two sound classes changes canonical_signature!
    let mut attr_a = baseline_v2.clone();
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

    let sig_a = canonical_signature(&attr_a, None);
    let sig_b = canonical_signature(&attr_b, None);
    assert_ne!(sig_a, "f4abd90f168b6d02");
    assert_ne!(sig_a, sig_b);
}
