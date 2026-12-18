// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

//! Complete 1:1 Rust regression suite reproducing ALL 38 unit/torture/P01-P16 tests from
//! `test_poc_ir_v2.py` (with test #39 in `gt16_parity.rs`), PLUS 7 dedicated Wave 5 second-order
//! tests (`S01a`, `S01b`, `S02a`, `S02b`, `S03a`, `S03b`, `R04`) proving all 4 Carbon sign-off
//! caveats (`R01`–`R04`) closed.

use ensomi_rhythm_ir::*;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::Path;

const BATCH_DIR: &str = "/Users/l/ensomi/ensomi-model/artifacts/rhythm-gt-batch-20261214";
const SONG8_META: &str = "/Users/l/ensomi/ensomi-model/artifacts/tempo-walkthrough-rhythm-v2-20261216/.ensomi-tempo/sessions/08-weyheyhey-i-m-your-daddy-extended-edition-blu-d7167c46/meta.json";

fn q(n: i64, d: i64) -> Rational {
    Rational::new(n, d).unwrap()
}

fn qi(n: i64) -> Rational {
    Rational::from_int(n)
}

fn eu(n: i64) -> ExactUs {
    ExactUs::from_int(n)
}

fn eu_sub(base: i64, sub: f64) -> ExactUs {
    let s = ExactUs::from_f64_bounded(sub).unwrap();
    ExactUs::from_frac_bounded(Frac128::from_int(base) + s.to_frac128()).unwrap()
}

fn kf(q_ref: Rational, at_us: ExactUs, interp: InterpMode, downbeat: Option<bool>) -> BeatKeyframe {
    BeatKeyframe {
        q_ref,
        at_us,
        hold_us: 0,
        interp_to_next: interp,
        downbeat,
    }
}

fn gauge_4_4() -> EpochGauge {
    EpochGauge {
        scale: Rational::ONE,
        phase_offset: Rational::ZERO,
        meter: Some(MeterSpec {
            numerator: 4,
            denominator: 4,
        }),
        downbeat_mod_q: Some(0),
    }
}

fn me_hit(dq: Rational, sal: Salience) -> MotifEvent {
    MotifEvent {
        dq,
        salience: sal,
        articulation: Articulation::Hit,
        resolves_dq: None,
        weight: None,
        offset_us: 0,
    }
}

fn load_gt_v1_doc(track_id: &str) -> Option<Value> {
    if track_id == "song8" {
        let p = Path::new(SONG8_META);
        if !p.is_file() {
            return None;
        }
        let meta: Value = serde_json::from_str(&fs::read_to_string(p).ok()?).ok()?;
        return meta.get("seedDoc").cloned();
    }
    let p = Path::new(BATCH_DIR).join(track_id).join("grammar_doc.json");
    if !p.is_file() {
        return None;
    }
    serde_json::from_str(&fs::read_to_string(p).ok()?).ok()
}

fn make_pchip_rubato_doc() -> RhythmGrammarV2 {
    let ep = PulseEpoch {
        id: "ep_rubato".into(),
        range_us: (0, 8_000_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Pchip, Some(true)),
            kf(qi(4), eu(2_000_000), InterpMode::Pchip, Some(true)),
            kf(qi(8), eu(3_800_000), InterpMode::Pchip, Some(true)),
            kf(qi(12), eu(5_900_000), InterpMode::Pchip, Some(true)),
            kf(qi(16), eu(8_000_000), InterpMode::Linear, Some(true)),
        ],
        gauge: gauge_4_4(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    };
    let mut motifs = BTreeMap::new();
    motifs.insert(
        "m_sync".into(),
        MotifDef {
            id: "m_sync".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Accent),
                me_hit(q(3, 2), Salience::Accent),
                me_hit(qi(3), Salience::Normal),
            ],
        },
    );
    let mut doc = RhythmGrammarV2::new(8_000_000);
    doc.base_timeline = vec![TimelineElement::PulseEpoch(ep)];
    doc.base_l2 = BaseL2 {
        sources: BTreeMap::new(),
        time_fields: vec![TimeFieldSpan {
            id: "tf_sub".into(),
            epoch_id: "ep_rubato".into(),
            q_start: qi(0),
            q_end: qi(16),
            q_origin: qi(0),
            divisions: vec![2],
            swing: None,
            span_tuplets: vec![],
        }],
        motifs,
        instances: vec![MotifInstance {
            id: "mi_1".into(),
            epoch_id: "ep_rubato".into(),
            motif_id: "m_sync".into(),
            q_start: qi(0),
            q_end: qi(16),
            layer: VoiceLayer::Pulse,
            q_origin: qi(0),
            ..Default::default()
        }],
        sparse_events: vec![],
    };
    doc
}

fn make_carbon_base_doc() -> RhythmGrammarV2 {
    let ep = PulseEpoch {
        id: "ep_0".into(),
        range_us: (0, 10_000_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Linear, Some(true)),
            kf(qi(20), eu(10_000_000), InterpMode::Linear, None),
        ],
        gauge: gauge_4_4(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    };
    let mut motifs = BTreeMap::new();
    motifs.insert(
        "m_4".into(),
        MotifDef {
            id: "m_4".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Accent),
                me_hit(q(3, 2), Salience::Accent),
                me_hit(qi(2), Salience::Normal),
            ],
        },
    );
    let mut doc = RhythmGrammarV2::new(10_000_000);
    doc.base_timeline = vec![TimelineElement::PulseEpoch(ep)];
    doc.base_l2 = BaseL2 {
        sources: BTreeMap::new(),
        time_fields: vec![TimeFieldSpan {
            id: "tf_0".into(),
            epoch_id: "ep_0".into(),
            q_start: qi(0),
            q_end: qi(20),
            q_origin: qi(0),
            divisions: vec![2],
            swing: None,
            span_tuplets: vec![],
        }],
        motifs,
        instances: vec![MotifInstance {
            id: "mi_0".into(),
            epoch_id: "ep_0".into(),
            motif_id: "m_4".into(),
            q_start: qi(0),
            q_end: qi(20),
            layer: VoiceLayer::Pulse,
            q_origin: qi(0),
            ..Default::default()
        }],
        sparse_events: vec![],
    };
    doc.observation_masks = vec![
        BeatObservationMask {
            epoch_id: "ep_0".into(),
            q: 6,
            p_anchored: 0.10,
            dominant_channel: "virtual_syncopation".into(),
        },
        BeatObservationMask {
            epoch_id: "ep_0".into(),
            q: 16,
            p_anchored: 0.10,
            dominant_channel: "virtual_syncopation".into(),
        },
    ];
    doc
}

// ===========================================================================
// 1. All 7 Real Stress-Test Passages (Tests 1-7)
// ===========================================================================

#[test]
fn test_passage_1_gt14_case1_anticipation_and_virtual_downbeat() {
    let t0 = eu_sub(109_127_098, 0.31573113799095154).to_frac128();
    let t19 = eu_sub(115_356_607, -0.48754754662513733).to_frac128();
    let p = (t19 - t0) / Frac128::from_int(19);
    let t20 = ExactUs::from_frac_bounded(t0 + Frac128::from_int(20) * p).unwrap();

    let ep = PulseEpoch {
        id: "ep_poly_release_183".into(),
        range_us: (109_127_098, 115_684_475),
        keyframes: vec![
            kf(
                qi(0),
                ExactUs::from_frac_bounded(t0).unwrap(),
                InterpMode::Linear,
                Some(true),
            ),
            kf(qi(20), t20, InterpMode::Linear, None),
        ],
        gauge: gauge_4_4(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::Continuous,
    };

    let mut motifs = BTreeMap::new();
    motifs.insert(
        "m_rock_4".into(),
        MotifDef {
            id: "m_rock_4".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Accent),
                me_hit(qi(1), Salience::Normal),
                me_hit(qi(2), Salience::Accent),
                me_hit(qi(3), Salience::Normal),
            ],
        },
    );

    let mut doc = RhythmGrammarV2::new(141_556_304);
    doc.base_timeline = vec![TimelineElement::PulseEpoch(ep)];
    doc.base_l2 = BaseL2 {
        sources: BTreeMap::new(),
        time_fields: vec![],
        motifs,
        instances: vec![MotifInstance {
            id: "mi_release".into(),
            epoch_id: "ep_poly_release_183".into(),
            motif_id: "m_rock_4".into(),
            q_start: qi(8),
            q_end: qi(20),
            layer: VoiceLayer::Pulse,
            q_origin: qi(8),
            ..Default::default()
        }],
        sparse_events: vec![
            SparseRhythmEvent {
                id: "sp_ant".into(),
                epoch_id: "ep_poly_release_183".into(),
                q: q(31, 2),
                layer: VoiceLayer::Accent,
                salience: Salience::Accent,
                articulation: Articulation::Anticipate,
                resolves_beat_q: Some(qi(16)),
                resolves_epoch_id: None,
                weight: Some(1.08),
                offset_us: 0,
                ..Default::default()
            },
            SparseRhythmEvent {
                id: "sp_rst".into(),
                epoch_id: "ep_poly_release_183".into(),
                q: qi(16),
                layer: VoiceLayer::Pulse,
                salience: Salience::Normal,
                articulation: Articulation::Rest,
                resolves_beat_q: None,
                resolves_epoch_id: None,
                weight: None,
                offset_us: 0,
                ..Default::default()
            },
        ],
    };
    doc.observation_masks = vec![
        BeatObservationMask {
            epoch_id: "ep_poly_release_183".into(),
            q: 15,
            p_anchored: 0.909,
            dominant_channel: "low_body".into(),
        },
        BeatObservationMask {
            epoch_id: "ep_poly_release_183".into(),
            q: 16,
            p_anchored: 0.840,
            dominant_channel: "transient_sharp".into(),
        },
    ];

    let rend = render(&doc).unwrap();
    let b15 = rend.beats.iter().find(|b| b.q == 15).unwrap();
    let b16 = rend.beats.iter().find(|b| b.q == 16).unwrap();
    assert_eq!(b15.at_us, 114_045_131);
    assert_eq!(b15.dominant_channel, "low_body");
    assert_eq!(b16.at_us, 114_373_000);
    assert_eq!(b16.realization, Realization::Virtual);
    assert_eq!(b16.displaced_by_q, Some(q(31, 2)));
    assert_eq!(b16.p_anchored, 0.840);

    let clicks: HashMap<i64, _> = project_audition_clicks(&rend, ClickMode::BeatsSub)
        .into_iter()
        .map(|c| (c.at_us, c))
        .collect();
    assert_eq!(clicks[&114_209_066].timbre, "accent_anticipate");
    assert_eq!(clicks[&114_209_066].gain, 1.08);
    assert_eq!(clicks[&114_373_000].timbre, "virtual_downbeat");
}

#[test]
fn test_passage_2_gt14_case2_cross_barline_cymbal_vs_pulse() {
    let t0 = eu_sub(46_852_269, 0.47303830087184906).to_frac128();
    let t7 = eu_sub(49_006_116, -0.37311554700136185).to_frac128();
    let p = (t7 - t0) / Frac128::from_int(7);
    let ep = PulseEpoch {
        id: "ep_verse_195".into(),
        range_us: (46_852_269, 49_313_808),
        keyframes: vec![
            kf(
                qi(0),
                ExactUs::from_frac_bounded(t0).unwrap(),
                InterpMode::Linear,
                Some(true),
            ),
            kf(
                qi(8),
                ExactUs::from_frac_bounded(t0 + Frac128::from_int(8) * p).unwrap(),
                InterpMode::Linear,
                None,
            ),
        ],
        gauge: gauge_4_4(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    };

    let mut motifs = BTreeMap::new();
    motifs.insert(
        "m_pulse_4".into(),
        MotifDef {
            id: "m_pulse_4".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: (0..4).map(|i| me_hit(qi(i), Salience::Normal)).collect(),
        },
    );
    motifs.insert(
        "m_cym_3_2".into(),
        MotifDef {
            id: "m_cym_3_2".into(),
            length_q: q(3, 2),
            lead_in_q: Rational::ZERO,
            events: vec![MotifEvent {
                dq: qi(0),
                salience: Salience::Accent,
                articulation: Articulation::Hit,
                resolves_dq: None,
                weight: Some(1.10),
                offset_us: 0,
            }],
        },
    );

    let mut doc = RhythmGrammarV2::new(141_556_304);
    doc.base_timeline = vec![TimelineElement::PulseEpoch(ep)];
    doc.base_l2 = BaseL2 {
        sources: BTreeMap::new(),
        time_fields: vec![],
        motifs,
        instances: vec![
            MotifInstance {
                id: "mi_p".into(),
                epoch_id: "ep_verse_195".into(),
                motif_id: "m_pulse_4".into(),
                q_start: qi(0),
                q_end: qi(8),
                layer: VoiceLayer::Pulse,
                q_origin: qi(0),
                ..Default::default()
            },
            MotifInstance {
                id: "mi_cym".into(),
                epoch_id: "ep_verse_195".into(),
                motif_id: "m_cym_3_2".into(),
                q_start: qi(3),
                q_end: qi(6),
                layer: VoiceLayer::Accent,
                q_origin: qi(3),
                ..Default::default()
            },
        ],
        sparse_events: vec![],
    };

    let rend = render(&doc).unwrap();
    let cym: Vec<_> = rend
        .rhythm_events
        .iter()
        .filter(|e| e.layer == VoiceLayer::Accent)
        .map(|e| (e.q, e.at_us))
        .collect();
    assert_eq!(cym, vec![(qi(3), 47_775_346), (q(9, 2), 48_236_885)]);
}

#[test]
fn test_passage_3_returning_colocated_tuplet_and_motif() {
    let t0 = eu_sub(21_845_194, -0.4516129046678543).to_frac128();
    let t63 = eu_sub(52_329_065, -0.4838709682226181).to_frac128();
    let p = (t63 - t0) / Frac128::from_int(63);
    let ep = PulseEpoch {
        id: "ep_drop1a".into(),
        range_us: (21_845_194, 52_812_935),
        keyframes: vec![
            kf(
                qi(0),
                ExactUs::from_frac_bounded(t0).unwrap(),
                InterpMode::Linear,
                Some(true),
            ),
            kf(
                qi(64),
                ExactUs::from_frac_bounded(t0 + Frac128::from_int(64) * p).unwrap(),
                InterpMode::Linear,
                None,
            ),
        ],
        gauge: gauge_4_4(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    };

    let mut motifs = BTreeMap::new();
    motifs.insert(
        "m_bar_hit".into(),
        MotifDef {
            id: "m_bar_hit".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![me_hit(qi(0), Salience::Accent)],
        },
    );

    let mut doc = RhythmGrammarV2::new(202_900_000);
    doc.base_timeline = vec![TimelineElement::PulseEpoch(ep)];
    doc.base_l2 = BaseL2 {
        sources: BTreeMap::new(),
        time_fields: vec![TimeFieldSpan {
            id: "tf_tup".into(),
            epoch_id: "ep_drop1a".into(),
            q_start: qi(28),
            q_end: qi(32),
            q_origin: qi(28),
            divisions: vec![4],
            swing: None,
            span_tuplets: vec![SpanTupletSpec {
                span_beats: qi(4),
                count: 3,
                emit_ticks: true,
            }],
        }],
        motifs,
        instances: vec![MotifInstance {
            id: "mi_b008".into(),
            epoch_id: "ep_drop1a".into(),
            motif_id: "m_bar_hit".into(),
            q_start: qi(28),
            q_end: qi(32),
            layer: VoiceLayer::Pulse,
            q_origin: qi(28),
            ..Default::default()
        }],
        sparse_events: vec![],
    };

    let rend = render(&doc).unwrap();
    let tup: Vec<_> = rend
        .rhythm_events
        .iter()
        .filter(|e| e.kind == "tuplet_3_4")
        .map(|e| (e.q, e.at_us))
        .collect();
    assert_eq!(tup, vec![(q(88, 3), 36_038_742), (q(92, 3), 36_683_903)]);
    let tiers: HashSet<_> = rend.l2_badges.iter().map(classify_visual_tier).collect();
    assert!(tiers.contains("tuplet") && tiers.contains("motif"));
}

#[test]
fn test_passage_4_yusui_non_unit_scale_rolls_and_b02_bug_a_fix() {
    let Some(yusui_v1) = load_gt_v1_doc("botanica_yusui") else {
        return;
    };
    let yusui_v2 = migrate_v1_value_to_v2(&yusui_v1, true).unwrap();
    let r_yusui = render(&yusui_v2).unwrap();
    let mut d16: Vec<i64> = r_yusui
        .rhythm_events
        .iter()
        .filter(|e| {
            e.epoch_id == "s7a_drop2_a" && e.kind == "sub_1_16" && q(15, 8) <= e.q && e.q < qi(2)
        })
        .map(|e| e.at_us)
        .collect();
    d16.sort_unstable();
    assert_eq!(&d16[..2], &[113_416_667, 113_458_333]);
    let d6: Vec<i64> = r_yusui
        .rhythm_events
        .iter()
        .filter(|e| e.epoch_id == "s7a_drop2_a" && e.kind == "sub_1_6" && e.q == q(10, 3))
        .map(|e| e.at_us)
        .collect();
    assert_eq!(d6, vec![114_388_889]);

    let b02_v2 = migrate_v1_value_to_v2(&load_gt_v1_doc("b02").unwrap(), true).unwrap();
    let r_b02 = render(&b02_v2).unwrap();
    let bridge: Vec<_> = r_b02
        .beats
        .iter()
        .filter(|b| b.epoch_id == "ep_bridge_5_8")
        .collect();
    let trans: Vec<_> = r_b02
        .beats
        .iter()
        .filter(|b| b.epoch_id == "ep_trans_breakdown")
        .collect();
    let pickup: Vec<_> = r_b02
        .beats
        .iter()
        .filter(|b| b.epoch_id == "ep_solo_hat_pickup")
        .collect();
    assert_eq!(bridge.len(), 100);
    assert_eq!(trans.len(), 10);
    assert_eq!(trans[0].at_us, 80_346_500);
    assert_eq!(pickup.len(), 5);
}

#[test]
fn test_passage_5_b01_five_four_swing_and_motif() {
    let Some(b01_v1) = load_gt_v1_doc("b01") else {
        return;
    };
    let b01_v2 = migrate_v1_value_to_v2(&b01_v1, true).unwrap();
    let r_b01 = render(&b01_v2).unwrap();
    let intro_badges: Vec<_> = r_b01
        .l2_badges
        .iter()
        .filter(|b| b.epoch_id == "ep_intro_a")
        .collect();
    assert!(
        intro_badges
            .iter()
            .any(|b| b.tags.iter().any(|t| t == "Swing 60%"))
    );
    assert!(
        intro_badges
            .iter()
            .any(|b| classify_visual_tier(b) == "swing")
    );
    let swing_tfs = b01_v2
        .base_l2
        .time_fields
        .iter()
        .filter(|tf| tf.swing.is_some_and(|s| s.ratio > q(51, 100)))
        .count();
    assert!(swing_tfs <= 10);
}

#[test]
fn test_passage_6_c09_pchip_rubato_and_motif_compression() {
    let Some(c09_v1) = load_gt_v1_doc("c09_chop_suey") else {
        return;
    };
    let c09_v2 = migrate_v1_value_to_v2(&c09_v1, true).unwrap();
    assert_eq!(c09_v1["l2MicroSpans"].as_array().unwrap().len(), 104);
    assert_eq!(c09_v2.base_l2.instances.len(), 62);
    let r_c09 = render(&c09_v2).unwrap();
    assert!(
        r_c09
            .l2_badges
            .iter()
            .filter(|b| b.epoch_id == "ep_intro1_acoust")
            .all(|b| b.has_pchip_warp && b.tags.iter().any(|t| t == "Rubato (PCHIP)"))
    );
}

#[test]
fn test_passage_7_song8_syncopated_weights_and_rests() {
    let Some(s8_v1) = load_gt_v1_doc("song8") else {
        return;
    };
    let s8_v2 = migrate_v1_value_to_v2(&s8_v1, true).unwrap();
    let r_s8 = render(&s8_v2).unwrap();
    let h1a_pulse: Vec<_> = r_s8
        .rhythm_events
        .iter()
        .filter(|e| {
            e.epoch_id == "ep_heavy1a"
                && e.layer == VoiceLayer::Pulse
                && e.kind == "rhythm"
                && qi(0) <= e.q
                && e.q < qi(4)
        })
        .collect();
    let weights: Vec<i64> = h1a_pulse
        .iter()
        .map(|e| (e.weight * 100.0).round() as i64)
        .collect();
    assert_eq!(weights, vec![100, 96, 62, 98, 92, 96, 58]);
    let clicks: HashMap<i64, _> = project_audition_clicks(&r_s8, ClickMode::BeatsSub)
        .into_iter()
        .map(|c| (c.at_us, c))
        .collect();
    let ev_q34 = h1a_pulse.iter().find(|e| e.q == q(3, 4)).unwrap();
    assert_eq!(clicks[&ev_q34.at_us].timbre, "accent");
    assert_eq!(clicks[&ev_q34.at_us].gain, 0.96);
    assert!(
        r_s8.rhythm_events
            .iter()
            .any(|e| e.articulation == Articulation::Rest)
    );
}

// ===========================================================================
// 2. Guardrail #10 Torture Fixtures (Tests 8-22)
// ===========================================================================

#[test]
fn test_torture_cross_boundary_beats_only_keep_and_qorigin_phase() {
    let ep = PulseEpoch {
        id: "ep_bo".into(),
        range_us: (0, 16_000_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Pchip, Some(true)),
            kf(qi(16), eu(8_000_000), InterpMode::Pchip, Some(true)),
            kf(qi(28), eu(14_000_000), InterpMode::Pchip, Some(true)),
            kf(qi(32), eu(16_000_000), InterpMode::Linear, Some(true)),
        ],
        gauge: gauge_4_4(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    };
    let mut motifs = BTreeMap::new();
    motifs.insert(
        "m_3_2".into(),
        MotifDef {
            id: "m_3_2".into(),
            length_q: q(3, 2),
            lead_in_q: Rational::ZERO,
            events: vec![me_hit(qi(0), Salience::Accent)],
        },
    );
    let mut doc = RhythmGrammarV2::new(16_000_000);
    doc.base_timeline = vec![TimelineElement::PulseEpoch(ep.clone())];
    doc.base_l2 = BaseL2 {
        sources: BTreeMap::new(),
        time_fields: vec![TimeFieldSpan {
            id: "tf_t".into(),
            epoch_id: "ep_bo".into(),
            q_start: qi(28),
            q_end: qi(32),
            q_origin: qi(28),
            divisions: vec![],
            swing: None,
            span_tuplets: vec![SpanTupletSpec {
                span_beats: qi(4),
                count: 3,
                emit_ticks: true,
            }],
        }],
        motifs: motifs.clone(),
        instances: vec![MotifInstance {
            id: "mi_m".into(),
            epoch_id: "ep_bo".into(),
            motif_id: "m_3_2".into(),
            q_start: qi(0),
            q_end: qi(12),
            layer: VoiceLayer::Accent,
            q_origin: qi(0),
            ..Default::default()
        }],
        sparse_events: vec![],
    };

    let kdoc = apply_keep(
        &doc,
        "kp_bo",
        (14_500_000, 15_500_000),
        &[KeepLayer::Beats],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let mut mutated = kdoc.clone();
    if let TimelineElement::PulseEpoch(ref mut mep) = mutated.base_timeline[0] {
        mep.keyframes[0].at_us = eu(300_000);
        mep.keyframes[1].at_us = eu(8_400_000);
        mep.range_us = (300_000, 16_000_000);
    }
    assert!(check_invariants(&kdoc, &mutated, Some(17_321)).ok);
    let tup_after: Vec<_> = render(&mutated)
        .unwrap()
        .rhythm_events
        .into_iter()
        .filter(|e| e.kind == "tuplet_3_4")
        .map(|e| (e.q, e.at_us))
        .collect();
    assert_eq!(
        tup_after,
        vec![(q(88, 3), 14_666_667), (q(92, 3), 15_333_333)]
    );

    let mut clipped_doc = RhythmGrammarV2::new(16_000_000);
    clipped_doc.base_timeline = vec![TimelineElement::PulseEpoch(ep)];
    clipped_doc.base_l2 = BaseL2 {
        sources: BTreeMap::new(),
        time_fields: vec![TimeFieldSpan {
            id: "tf_clip".into(),
            epoch_id: "ep_bo".into(),
            q_start: qi(30),
            q_end: qi(32),
            q_origin: qi(28),
            divisions: vec![],
            swing: None,
            span_tuplets: vec![SpanTupletSpec {
                span_beats: qi(4),
                count: 3,
                emit_ticks: true,
            }],
        }],
        motifs,
        instances: vec![MotifInstance {
            id: "mi_clip".into(),
            epoch_id: "ep_bo".into(),
            motif_id: "m_3_2".into(),
            q_start: qi(4),
            q_end: qi(8),
            layer: VoiceLayer::Accent,
            q_origin: qi(0),
            ..Default::default()
        }],
        sparse_events: vec![],
    };
    let rc = render(&clipped_doc).unwrap();
    assert_eq!(
        rc.rhythm_events
            .iter()
            .filter(|e| e.kind == "tuplet_3_4")
            .map(|e| (e.q, e.at_us))
            .collect::<Vec<_>>(),
        vec![(q(92, 3), 15_333_333)]
    );
    assert_eq!(
        rc.rhythm_events
            .iter()
            .filter(|e| e.layer == VoiceLayer::Accent)
            .map(|e| e.q)
            .collect::<Vec<_>>(),
        vec![q(9, 2), qi(6), q(15, 2)]
    );
}

fn run_single_keep_pchip_drag(layers: &[KeepLayer]) {
    let base_doc = make_pchip_rubato_doc();
    let kept_doc = apply_keep(
        &base_doc,
        "kp_mid",
        (2_000_000, 5_900_000),
        layers,
        KeepStage::HumanAccepted,
    )
    .unwrap();
    assert_eq!(kept_doc.base_timeline.len(), 1);
    let mut mutated = kept_doc.clone();
    if let TimelineElement::PulseEpoch(ref mut ep) = mutated.base_timeline[0] {
        ep.keyframes[0].at_us = eu(250_000);
        ep.keyframes[4].at_us = eu(8_650_000);
        ep.range_us = (250_000, 8_650_000);
    }
    mutated.duration_us = 8_650_000;
    assert!(check_invariants(&kept_doc, &mutated, Some(17_321)).ok);
    if layers == [KeepLayer::Beats] {
        let r_before = render(&kept_doc).unwrap();
        let r_after = render(&mutated).unwrap();
        let mb: Vec<_> = r_before
            .rhythm_events
            .iter()
            .filter(|e| (2_000_000..=5_900_000).contains(&e.at_us))
            .map(|e| (e.q, e.at_us))
            .collect();
        let ma: Vec<_> = r_after
            .rhythm_events
            .iter()
            .filter(|e| (2_000_000..=5_900_000).contains(&e.at_us))
            .map(|e| (e.q, e.at_us))
            .collect();
        assert_eq!(mb, ma);
        mutated.base_l2.sparse_events.push(SparseRhythmEvent {
            id: "sp_in".into(),
            epoch_id: "ep_rubato".into(),
            q: q(11, 2),
            layer: VoiceLayer::Accent,
            salience: Salience::Accent,
            articulation: Articulation::Hit,
            resolves_beat_q: None,
            resolves_epoch_id: None,
            weight: None,
            offset_us: 0,
            ..Default::default()
        });
        assert!(check_invariants(&kept_doc, &mutated, Some(17_321)).ok);
        assert!(
            render(&mutated)
                .unwrap()
                .rhythm_events
                .iter()
                .any(|e| e.source_id == "sp_in")
        );
    }
}

#[test]
fn test_torture_single_keep_vs_wild_exterior_pchip_drag_beats() {
    run_single_keep_pchip_drag(&[KeepLayer::Beats]);
}

#[test]
fn test_torture_single_keep_vs_wild_exterior_pchip_drag_micro() {
    run_single_keep_pchip_drag(&[KeepLayer::Micro]);
}

#[test]
fn test_torture_single_keep_vs_wild_exterior_pchip_drag_beats_micro() {
    run_single_keep_pchip_drag(&[KeepLayer::Beats, KeepLayer::Micro]);
}

#[test]
fn test_torture_zero_beat_keep_window_no_prime_carrier() {
    let base_doc = make_pchip_rubato_doc();
    let kept = apply_keep(
        &base_doc,
        "kp_zero_beat",
        (2_100_000, 2_400_000),
        &[KeepLayer::Beats, KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    assert_eq!(
        kept.overlays[0].frozen_beats.as_ref().unwrap().beats.len(),
        0
    );
    assert!(
        !kept.overlays[0]
            .frozen_micro
            .as_ref()
            .unwrap()
            .events
            .is_empty()
    );
    let mut mutated = kept.clone();
    if let TimelineElement::PulseEpoch(ref mut ep) = mutated.base_timeline[0] {
        ep.keyframes[0].at_us = eu(180_000);
        ep.keyframes[2].at_us = eu(4_100_000);
        ep.range_us = (180_000, 8_000_000);
    }
    assert!(check_invariants(&kept, &mutated, Some(17_321)).ok);
    assert_eq!(mutated.base_timeline.len(), 1);
}

#[test]
fn test_torture_overlapping_nested_keeps_and_partial_reopen_hole() {
    let doc0 = make_pchip_rubato_doc();
    let doc1 = apply_keep(
        &doc0,
        "kp_1",
        (1_000_000, 7_000_000),
        &[KeepLayer::Beats, KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let r1 = render(&doc1).unwrap();
    let doc2 = reopen_keep(
        &doc1,
        (3_000_000, 5_000_000),
        &[KeepLayer::Beats, KeepLayer::Micro],
    );
    assert_eq!(
        doc2.overlays[0].frozen_beats.as_ref().unwrap().windows,
        vec![
            TimeWindow::new(1_000_000, 2_999_999),
            TimeWindow::new(5_000_001, 7_000_000),
        ]
    );

    let mut doc3 = doc2;
    if let TimelineElement::PulseEpoch(ref mut ep) = doc3.base_timeline[0] {
        ep.keyframes[2].at_us = eu(4_000_000);
    }
    let r3 = render(&doc3).unwrap();
    assert_eq!(
        r3.beats
            .iter()
            .filter(|b| (1_000_000..3_000_000).contains(&b.at_us))
            .map(|b| b.at_us)
            .collect::<Vec<_>>(),
        r1.beats
            .iter()
            .filter(|b| (1_000_000..3_000_000).contains(&b.at_us))
            .map(|b| b.at_us)
            .collect::<Vec<_>>()
    );
    assert!(r3.beats.iter().any(|b| b.at_us == 4_000_000));

    let doc4 = apply_keep(
        &doc3,
        "kp_2",
        (2_000_000, 6_000_000),
        &[KeepLayer::Beats, KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let mut doc5 = reopen_keep(&doc4, (3_500_000, 4_500_000), &[KeepLayer::Micro]);
    doc5.base_l2.sparse_events.push(SparseRhythmEvent {
        id: "sp_hole".into(),
        epoch_id: "ep_rubato".into(),
        q: q(17, 2),
        layer: VoiceLayer::Accent,
        salience: Salience::Accent,
        articulation: Articulation::Hit,
        resolves_beat_q: None,
        resolves_epoch_id: None,
        weight: None,
        offset_us: 0,
        ..Default::default()
    });
    let r4 = render(&doc4).unwrap();
    let r5 = render(&doc5).unwrap();
    assert_eq!(
        r4.beats
            .iter()
            .map(|b| (b.at_us, b.downbeat))
            .collect::<Vec<_>>(),
        r5.beats
            .iter()
            .map(|b| (b.at_us, b.downbeat))
            .collect::<Vec<_>>()
    );
    assert!(r5.rhythm_events.iter().any(|e| e.source_id == "sp_hole"));
}

#[test]
fn test_torture_c5_bounded_scope_replacement_mid_pchip_and_keep() {
    let doc0 = make_pchip_rubato_doc();
    let doc_kept = apply_keep(
        &doc0,
        "kp_right",
        (5_000_000, 8_000_000),
        &[KeepLayer::Beats, KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let r_before = render(&doc_kept).unwrap();
    let patch_ep = PulseEpoch {
        id: "ep_c5_new".into(),
        range_us: (2_000_000, 6_000_000),
        keyframes: vec![
            kf(qi(0), eu(2_000_000), InterpMode::Linear, None),
            kf(qi(10), eu(6_000_000), InterpMode::Linear, None),
        ],
        gauge: gauge_4_4(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::Continuous,
    };
    let doc_after = splice_c5_patch(
        &doc_kept,
        (2_000_000, 6_000_000),
        C5Patch {
            timeline: vec![TimelineElement::PulseEpoch(patch_ep)],
            l2: None,
        },
    )
    .unwrap();
    assert!(check_invariants(&doc_kept, &doc_after, Some(17_321)).ok);
    let r_after = render(&doc_after).unwrap();
    assert_eq!(
        r_before
            .beats
            .iter()
            .filter(|b| b.at_us < 2_000_000)
            .map(|b| b.at_us)
            .collect::<Vec<_>>(),
        r_after
            .beats
            .iter()
            .filter(|b| b.at_us < 2_000_000)
            .map(|b| b.at_us)
            .collect::<Vec<_>>()
    );
    assert_eq!(
        r_before
            .beats
            .iter()
            .filter(|b| b.at_us >= 5_000_000)
            .map(|b| b.at_us)
            .collect::<Vec<_>>(),
        r_after
            .beats
            .iter()
            .filter(|b| b.at_us >= 5_000_000)
            .map(|b| b.at_us)
            .collect::<Vec<_>>()
    );
}

#[test]
fn test_torture_cross_boundary_anticipation_motif_and_tuplet() {
    let ep = PulseEpoch {
        id: "ep_x".into(),
        range_us: (0, 16_000_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Pchip, Some(true)),
            kf(qi(16), eu(8_000_000), InterpMode::Pchip, Some(true)),
            kf(qi(32), eu(16_000_000), InterpMode::Linear, None),
        ],
        gauge: gauge_4_4(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    };
    let mut motifs = BTreeMap::new();
    motifs.insert(
        "m_3_2".into(),
        MotifDef {
            id: "m_3_2".into(),
            length_q: q(3, 2),
            lead_in_q: Rational::ZERO,
            events: vec![me_hit(qi(0), Salience::Accent)],
        },
    );
    let mut doc = RhythmGrammarV2::new(16_000_000);
    doc.base_timeline = vec![TimelineElement::PulseEpoch(ep)];
    doc.base_l2 = BaseL2 {
        sources: BTreeMap::new(),
        time_fields: vec![TimeFieldSpan {
            id: "tf_t".into(),
            epoch_id: "ep_x".into(),
            q_start: qi(28),
            q_end: qi(32),
            q_origin: qi(28),
            divisions: vec![],
            swing: None,
            span_tuplets: vec![SpanTupletSpec {
                span_beats: qi(4),
                count: 3,
                emit_ticks: true,
            }],
        }],
        motifs,
        instances: vec![MotifInstance {
            id: "mi_t".into(),
            epoch_id: "ep_x".into(),
            motif_id: "m_3_2".into(),
            q_start: qi(0),
            q_end: qi(12),
            layer: VoiceLayer::Accent,
            q_origin: qi(0),
            ..Default::default()
        }],
        sparse_events: vec![
            SparseRhythmEvent {
                id: "sp_ant".into(),
                epoch_id: "ep_x".into(),
                q: q(31, 2),
                layer: VoiceLayer::Accent,
                salience: Salience::Accent,
                articulation: Articulation::Anticipate,
                resolves_beat_q: Some(qi(16)),
                resolves_epoch_id: None,
                weight: None,
                offset_us: 0,
                ..Default::default()
            },
            SparseRhythmEvent {
                id: "sp_rst".into(),
                epoch_id: "ep_x".into(),
                q: qi(16),
                layer: VoiceLayer::Pulse,
                salience: Salience::Normal,
                articulation: Articulation::Rest,
                resolves_beat_q: None,
                resolves_epoch_id: None,
                weight: None,
                offset_us: 0,
                ..Default::default()
            },
        ],
    };

    let kdoc = apply_keep(
        &doc,
        "kp_ant",
        (8_000_000, 10_000_000),
        &[KeepLayer::Beats, KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let kdoc = apply_keep(
        &kdoc,
        "kp_mot",
        (2_250_000, 4_250_000),
        &[KeepLayer::Beats, KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let kdoc = apply_keep(
        &kdoc,
        "kp_tup",
        (14_500_000, 15_500_000),
        &[KeepLayer::Beats, KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();

    let mut mutated = kdoc.clone();
    mutated.base_l2.sparse_events.clear();
    mutated.base_l2.time_fields.clear();
    if let TimelineElement::PulseEpoch(ref mut mep) = mutated.base_timeline[0] {
        mep.keyframes[0].at_us = eu(120_000);
        mep.range_us = (120_000, 16_000_000);
    }
    assert!(check_invariants(&kdoc, &mutated, Some(17_321)).ok);
    let r_after = render(&mutated).unwrap();
    let b16 = r_after.beats.iter().find(|b| b.at_us == 8_000_000).unwrap();
    assert_eq!(b16.realization, Realization::Virtual);
    assert_eq!(b16.displaced_by_q, Some(q(31, 2)));
}

#[test]
fn test_torture_bug_a_scale_2_1_even_5_8() {
    let ep = PulseEpoch {
        id: "ep_5_8".into(),
        range_us: (0, 20_000_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Linear, None),
            kf(qi(50), eu(20_000_000), InterpMode::Linear, None),
        ],
        gauge: EpochGauge {
            scale: qi(2),
            phase_offset: Rational::ZERO,
            meter: Some(MeterSpec {
                numerator: 5,
                denominator: 8,
            }),
            downbeat_mod_q: Some(0),
        },
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    };
    let mut doc = RhythmGrammarV2::new(20_000_000);
    doc.base_timeline = vec![TimelineElement::PulseEpoch(ep)];
    let rend = render(&doc).unwrap();
    assert_eq!(rend.beats.len(), 100);
    assert_eq!(rend.beats.last().unwrap().q, 99);
    assert_eq!(rend.beats.last().unwrap().at_us, 19_800_000);
    assert_eq!(
        rend.beats
            .iter()
            .filter(|b| b.downbeat == Some(true))
            .count(),
        20
    );
}

fn run_bug_e_trailing_test(bpm_num: i64, bpm_den: i64, n_beats: i64) {
    let period = Frac128::new(60_000_000 * i128::from(bpm_den), i128::from(bpm_num));
    let t0 = Frac128::from_int(1_234_567);
    let t_end = t0 + Frac128::from_int(n_beats) * period;
    let ep = PulseEpoch {
        id: "ep_exact".into(),
        range_us: (t0.floor_half_up(), t_end.floor_half_up()),
        keyframes: vec![
            kf(
                qi(0),
                ExactUs::from_frac_bounded(t0).unwrap(),
                InterpMode::Linear,
                None,
            ),
            kf(
                qi(n_beats),
                ExactUs::from_frac_bounded(t_end).unwrap(),
                InterpMode::Linear,
                None,
            ),
        ],
        gauge: EpochGauge::default(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    };
    let mut doc = RhythmGrammarV2::new(t_end.floor_half_up() + 1_000_000);
    doc.base_timeline = vec![TimelineElement::PulseEpoch(ep)];
    doc.base_l2.time_fields.push(TimeFieldSpan {
        id: "tf_all".into(),
        epoch_id: "ep_exact".into(),
        q_start: qi(n_beats - 1),
        q_end: qi(n_beats),
        q_origin: qi(n_beats - 1),
        divisions: vec![4],
        swing: None,
        span_tuplets: vec![],
    });
    let rend = render(&doc).unwrap();
    assert_eq!(rend.beats.len() as i64, n_beats);
    for b in &rend.beats {
        assert_eq!(
            b.at_us,
            (t0 + Frac128::from_int(b.q) * period).floor_half_up()
        );
    }
    for ev in &rend.rhythm_events {
        assert_eq!(ev.at_us, (t0 + ev.q.to_frac128() * period).floor_half_up());
    }
}

#[test]
fn test_torture_bug_e_non_integer_tempo_124_1_bpm() {
    run_bug_e_trailing_test(1241, 10, 32);
}

#[test]
fn test_torture_bug_e_non_integer_tempo_170_bpm() {
    run_bug_e_trailing_test(170, 1, 64);
}

fn run_p8_shift_all_primitives(delta_us: i64) {
    let ep = PulseEpoch {
        id: "ep_full".into(),
        range_us: (100_000, 4_750_000),
        keyframes: vec![
            BeatKeyframe {
                q_ref: qi(0),
                at_us: ExactUs::new(100_000 * 17 + 3, 17).unwrap(),
                hold_us: 0,
                interp_to_next: InterpMode::Pchip,
                downbeat: None,
            },
            BeatKeyframe {
                q_ref: qi(4),
                at_us: ExactUs::new(2_100_000 * 17 - 2, 17).unwrap(),
                hold_us: 650_000,
                interp_to_next: InterpMode::Pchip,
                downbeat: None,
            },
            BeatKeyframe {
                q_ref: qi(8),
                at_us: ExactUs::new(4_750_000 * 17 + 1, 17).unwrap(),
                hold_us: 0,
                interp_to_next: InterpMode::Linear,
                downbeat: None,
            },
        ],
        gauge: EpochGauge::default(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    };
    let mut motifs = BTreeMap::new();
    motifs.insert(
        "m_g".into(),
        MotifDef {
            id: "m_g".into(),
            length_q: qi(2),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Accent),
                me_hit(q(3, 4), Salience::Normal),
            ],
        },
    );
    let mut doc = RhythmGrammarV2::new(6_000_000);
    doc.base_timeline = vec![
        TimelineElement::PulseEpoch(ep),
        TimelineElement::BreakSpan(BreakSpan {
            id: "brk".into(),
            range_us: (4_750_000, 5_500_000),
        }),
        TimelineElement::StandaloneBeat(StandaloneBeat {
            id: "sb_coda".into(),
            at_us: 5_500_000,
            hold_us: 0,
            downbeat: Some(true),
        }),
    ];
    doc.base_l2 = BaseL2 {
        sources: BTreeMap::new(),
        time_fields: vec![
            TimeFieldSpan {
                id: "tf_sw".into(),
                epoch_id: "ep_full".into(),
                q_start: qi(0),
                q_end: qi(4),
                q_origin: qi(0),
                divisions: vec![],
                swing: Some(SwingSpec {
                    grid_div: 1,
                    ratio: q(31, 50),
                }),
                span_tuplets: vec![],
            },
            TimeFieldSpan {
                id: "tf_tu".into(),
                epoch_id: "ep_full".into(),
                q_start: qi(4),
                q_end: qi(8),
                q_origin: qi(4),
                divisions: vec![],
                swing: None,
                span_tuplets: vec![SpanTupletSpec {
                    span_beats: qi(4),
                    count: 3,
                    emit_ticks: true,
                }],
            },
        ],
        motifs,
        instances: vec![MotifInstance {
            id: "mi_g".into(),
            epoch_id: "ep_full".into(),
            motif_id: "m_g".into(),
            q_start: qi(0),
            q_end: qi(8),
            layer: VoiceLayer::Pulse,
            q_origin: qi(0),
            ..Default::default()
        }],
        sparse_events: vec![],
    };
    doc.point_locks = PointLocks {
        free_pins: vec![FreePinLock {
            beat_id: "b0".into(),
            at_us: 100_000,
        }],
        cue_snaps: vec![CueSnapLock {
            beat_id: "bs".into(),
            at_us: 5_500_000,
            role: "transient".into(),
        }],
        unbeats: vec![UnbeatLock {
            unbeat_id: "ub".into(),
            at_us: 5_000_000,
            hard_radius_us: 35_000,
        }],
        clamped_boundaries_us: vec![],
    };
    let kept = apply_keep(
        &doc,
        "kp_1",
        (100_000, 2_100_000),
        &[KeepLayer::Beats, KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let inv = check_invariants(&kept, &kept, Some(delta_us));
    assert!(inv.ok, "P8 failed for {delta_us}: {:?}", inv.violations);
}

#[test]
fn test_torture_p8_global_shift_17321() {
    run_p8_shift_all_primitives(17_321);
}

#[test]
fn test_torture_p8_global_shift_1000003() {
    run_p8_shift_all_primitives(1_000_003);
}

#[test]
fn test_torture_p8_global_shift_neg777() {
    run_p8_shift_all_primitives(-777);
}

#[test]
fn test_torture_p3_p5_standalone_fermata_phase_reset_null_meter_and_bug_c() {
    let ep1 = PulseEpoch {
        id: "ep_ferm".into(),
        range_us: (0, 3_650_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Linear, None),
            BeatKeyframe {
                q_ref: qi(2),
                at_us: eu(1_000_000),
                hold_us: 650_000,
                interp_to_next: InterpMode::Linear,
                downbeat: None,
            },
            kf(qi(6), eu(3_650_000), InterpMode::Linear, None),
        ],
        gauge: EpochGauge::default(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    };
    let ep2 = PulseEpoch {
        id: "ep_reset".into(),
        range_us: (3_900_000, 5_900_000),
        keyframes: vec![
            kf(qi(0), eu(3_900_000), InterpMode::Linear, None),
            kf(qi(4), eu(5_900_000), InterpMode::Linear, None),
        ],
        gauge: EpochGauge::default(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::PhaseReset,
    };
    let mut doc = RhythmGrammarV2::new(7_500_000);
    doc.base_timeline = vec![
        TimelineElement::PulseEpoch(ep1),
        TimelineElement::BreakSpan(BreakSpan {
            id: "brk1".into(),
            range_us: (3_650_000, 3_900_000),
        }),
        TimelineElement::PulseEpoch(ep2),
        TimelineElement::BreakSpan(BreakSpan {
            id: "brk2".into(),
            range_us: (5_900_000, 7_000_000),
        }),
        TimelineElement::StandaloneBeat(StandaloneBeat {
            id: "sb_end".into(),
            at_us: 7_000_000,
            hold_us: 0,
            downbeat: None,
        }),
    ];
    doc.base_l2.time_fields = vec![
        TimeFieldSpan {
            id: "tf_f".into(),
            epoch_id: "ep_ferm".into(),
            q_start: qi(0),
            q_end: qi(6),
            q_origin: qi(0),
            divisions: vec![4],
            swing: None,
            span_tuplets: vec![],
        },
        TimeFieldSpan {
            id: "tf_d7".into(),
            epoch_id: "ep_reset".into(),
            q_start: qi(0),
            q_end: qi(2),
            q_origin: qi(0),
            divisions: vec![7],
            swing: None,
            span_tuplets: vec![],
        },
    ];
    doc.point_locks = PointLocks {
        free_pins: vec![FreePinLock {
            beat_id: "sb".into(),
            at_us: 7_000_000,
        }],
        cue_snaps: vec![],
        unbeats: vec![UnbeatLock {
            unbeat_id: "ub_brk".into(),
            at_us: 6_500_000,
            hard_radius_us: 35_000,
        }],
        clamped_boundaries_us: vec![],
    };
    let rend = render(&doc).unwrap();
    assert!(rend.beats.iter().all(|b| b.downbeat.is_none()));
    assert!(
        rend.beats
            .iter()
            .any(|b| b.is_standalone && b.at_us == 7_000_000)
    );
    assert!(
        !rend
            .rhythm_events
            .iter()
            .any(|e| (1_000_000..=1_650_000).contains(&e.at_us))
    );
    let b7 = rend
        .l2_badges
        .iter()
        .find(|b| b.source_id == "tf_d7")
        .unwrap();
    assert_eq!(classify_visual_tier(b7), "odd_tuplet");
    assert!(
        project_audition_clicks(&rend, ClickMode::BeatsSub)
            .iter()
            .any(|c| c.timbre == "sub_odd_tuplet")
    );
    assert_eq!(canonical_signature(&doc, None).len(), 16);
}

// ===========================================================================
// 3. Schema Subtraction + Wave 3 Adversarial Probes P01-P16 (Tests 23-38)
// ===========================================================================

#[test]
fn test_schema_subtraction_delta() {
    let tw_val = serde_json::to_value(TimeWindow::new(100, 200)).unwrap();
    let tw_keys: HashSet<_> = tw_val.as_object().unwrap().keys().cloned().collect();
    assert_eq!(
        tw_keys,
        ["startUs".to_string(), "endUs".to_string()]
            .into_iter()
            .collect()
    );
    assert!(
        serde_json::from_str::<MotifInstance>(
            r#"{"id":"m","epochId":"e","motifId":"md","qStart":0,"qEnd":4,"swingOverride":{"gridDiv":1,"ratio":0.6}}"#
        )
        .is_err(),
        "Deleted MotifInstance.swingOverride must be rejected"
    );
    assert!(
        serde_json::from_str::<MotifInstance>(
            r#"{"id":"m","epochId":"e","motifId":"md","qStart":0,"qEnd":4,"overrides":[]}"#
        )
        .is_err(),
        "Deleted MotifInstance.overrides must be rejected"
    );
}

#[test]
fn test_p01_keep_beats_then_c5_replace_preserves_l2_via_frozen_curves() {
    let doc0 = make_carbon_base_doc();
    let doc_kept = apply_keep(
        &doc0,
        "kp_beats",
        (2_000_000, 6_000_000),
        &[KeepLayer::Beats],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let ev_before: Vec<_> = render(&doc_kept)
        .unwrap()
        .rhythm_events
        .into_iter()
        .filter(|e| (2_000_000..=6_000_000).contains(&e.at_us))
        .map(|e| (e.at_us, e.q, e.layer, e.kind, e.salience))
        .collect();
    let doc_after = splice_c5_patch(
        &doc_kept,
        (0, 10_000_000),
        C5Patch {
            timeline: vec![TimelineElement::PulseEpoch(PulseEpoch {
                id: "ep_c5_repl".into(),
                range_us: (0, 10_000_000),
                keyframes: vec![
                    kf(qi(0), eu(0), InterpMode::Linear, Some(true)),
                    kf(qi(25), eu(10_000_000), InterpMode::Linear, None),
                ],
                gauge: gauge_4_4(),
                end_inclusive: false,
                regime: Regime::Auto,
                junction_from_prev: Junction::SongStart,
            })],
            l2: None,
        },
    )
    .unwrap();
    assert!(check_invariants(&doc_kept, &doc_after, Some(17_321)).ok);
    let r_after = render(&doc_after).unwrap();
    let ev_after: Vec<_> = r_after
        .rhythm_events
        .iter()
        .filter(|e| (2_000_000..=6_000_000).contains(&e.at_us))
        .map(|e| (e.at_us, e.q, e.layer, e.kind.clone(), e.salience))
        .collect();
    assert_eq!(ev_after.len(), 15);
    assert_eq!(ev_after, ev_before);
    assert!(
        !r_after
            .rhythm_events
            .iter()
            .any(|e| e.epoch_id == "ep_0" && (e.at_us < 2_000_000 || e.at_us > 6_000_000))
    );
}

#[test]
fn test_p02_c5_mid_epoch_split_preserves_out_of_scope_right_flank_l2_and_masks() {
    let doc0 = make_carbon_base_doc();
    let r0 = render(&doc0).unwrap();
    let right_before: Vec<_> = r0
        .rhythm_events
        .iter()
        .filter(|e| e.at_us >= 6_000_000)
        .map(|e| (e.at_us, e.q, e.layer, e.kind.clone(), e.salience))
        .collect();
    let doc1 = splice_c5_patch(
        &doc0,
        (2_000_000, 6_000_000),
        C5Patch {
            timeline: vec![TimelineElement::PulseEpoch(PulseEpoch {
                id: "ep_mid".into(),
                range_us: (2_000_000, 6_000_000),
                keyframes: vec![
                    kf(qi(0), eu(2_000_000), InterpMode::Linear, None),
                    kf(qi(8), eu(6_000_000), InterpMode::Linear, None),
                ],
                gauge: gauge_4_4(),
                end_inclusive: false,
                regime: Regime::Auto,
                junction_from_prev: Junction::Continuous,
            })],
            l2: None,
        },
    )
    .unwrap();
    let r1 = render(&doc1).unwrap();
    let right_after: Vec<_> = r1
        .rhythm_events
        .iter()
        .filter(|e| e.at_us >= 6_000_000)
        .map(|e| (e.at_us, e.q, e.layer, e.kind.clone(), e.salience))
        .collect();
    assert_eq!(right_after.len(), 14);
    assert_eq!(right_after, right_before);
    let b8m = r1.beats.iter().find(|b| b.at_us == 8_000_000).unwrap();
    assert_eq!(b8m.realization, Realization::Virtual);
    assert_eq!(b8m.p_anchored, 0.10);
}

#[test]
fn test_p03_c5_pchip_stencil_never_resurrects_ghost_ticks_in_break_span() {
    let doc0 = make_pchip_rubato_doc();
    let doc_c5 = splice_c5_patch(
        &doc0,
        (5_000_000, 8_000_000),
        C5Patch {
            timeline: vec![TimelineElement::BreakSpan(BreakSpan {
                id: "brk_tail".into(),
                range_us: (5_000_000, 8_000_000),
            })],
            l2: None,
        },
    )
    .unwrap();
    let r_before = render(&doc_c5).unwrap();
    let mut doc_unclipped = doc_c5;
    doc_unclipped.base_l2.time_fields = vec![TimeFieldSpan {
        id: "tf_sub".into(),
        epoch_id: "ep_rubato".into(),
        q_start: qi(0),
        q_end: qi(16),
        q_origin: qi(0),
        divisions: vec![2],
        swing: None,
        span_tuplets: vec![],
    }];
    doc_unclipped.base_l2.instances.clear();
    let r_before_no_inst = render(&doc_unclipped).unwrap();
    let doc_kept = apply_keep(
        &doc_unclipped,
        "kp_straddle",
        (4_500_000, 7_500_000),
        &[KeepLayer::Beats],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let r_after = render(&doc_kept).unwrap();
    assert!(r_after.rhythm_events.iter().all(|e| e.at_us < 5_000_000));
    assert_eq!(r_after.rhythm_events, r_before_no_inst.rhythm_events);
    assert_eq!(r_after.beats, r_before.beats);
}

#[test]
fn test_p04_keep_overlay_masks_break_ranges_and_l2_badges() {
    let doc0 = make_carbon_base_doc();
    let badges_before = render(&doc0).unwrap().l2_badges;
    let k1 = apply_keep(
        &doc0,
        "kp_pulse",
        (2_000_000, 6_000_000),
        &[KeepLayer::Beats, KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    assert_eq!(render(&k1).unwrap().l2_badges, badges_before);

    let k1_brk = splice_c5_patch(
        &k1,
        (0, 10_000_000),
        C5Patch {
            timeline: vec![TimelineElement::BreakSpan(BreakSpan {
                id: "brk_all".into(),
                range_us: (0, 10_000_000),
            })],
            l2: None,
        },
    )
    .unwrap();
    let r_k1_brk = render(&k1_brk).unwrap();
    assert_eq!(
        r_k1_brk.break_ranges_us,
        vec![(0, 2_000_000), (6_000_001, 10_000_000)]
    );

    let k1_reopen = reopen_keep(
        &k1_brk,
        (3_000_000, 5_000_000),
        &[KeepLayer::Beats, KeepLayer::Micro],
    );
    let r_reopen = render(&k1_reopen).unwrap();
    assert_eq!(
        r_reopen.break_ranges_us,
        vec![
            (0, 2_000_000),
            (3_000_000, 5_000_001),
            (6_000_001, 10_000_000)
        ]
    );
    assert!(
        r_reopen
            .l2_badges
            .iter()
            .all(|b| b.range_us.1 <= 3_000_000 || b.range_us.0 > 5_000_000)
    );
}

#[test]
fn test_p05_closed_integer_time_window_eliminates_zombie_overlays() {
    let doc0 = make_carbon_base_doc();
    let k = apply_keep(
        &doc0,
        "kp_z",
        (1_000_000, 1_000_001),
        &[KeepLayer::Beats, KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let k = reopen_keep(&k, (0, 1_000_000), &[KeepLayer::Beats, KeepLayer::Micro]);
    assert_eq!(
        k.overlays[0].frozen_beats.as_ref().unwrap().windows,
        vec![TimeWindow::new(1_000_001, 1_000_001)]
    );
    let k = reopen_keep(
        &k,
        (1_000_001, 10_000_000),
        &[KeepLayer::Beats, KeepLayer::Micro],
    );
    assert!(k.overlays.is_empty());
}

#[test]
fn test_p06_validator_and_check_invariants_reject_all_physical_and_keep_violations() {
    let mut doc0 = make_carbon_base_doc();
    doc0.point_locks = PointLocks {
        free_pins: vec![FreePinLock {
            beat_id: "pin_0".into(),
            at_us: 0,
        }],
        cue_snaps: vec![],
        unbeats: vec![UnbeatLock {
            unbeat_id: "ub_1".into(),
            at_us: 250_000,
            hard_radius_us: 35_000,
        }],
        clamped_boundaries_us: vec![],
    };
    let k = apply_keep(
        &doc0,
        "kp_mid",
        (2_000_000, 4_000_000),
        &[KeepLayer::Beats, KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();

    let mut collide = k.clone();
    collide.point_locks = PointLocks::default();
    collide.base_timeline = vec![
        TimelineElement::PulseEpoch(PulseEpoch {
            id: "ep_col".into(),
            range_us: (499_999, 2_000_000),
            keyframes: vec![
                kf(qi(0), eu(499_999), InterpMode::Linear, None),
                kf(qi(3), eu(1_999_999), InterpMode::Linear, None),
            ],
            gauge: EpochGauge::default(),
            end_inclusive: true,
            regime: Regime::Auto,
            junction_from_prev: Junction::SongStart,
        }),
        TimelineElement::PulseEpoch(PulseEpoch {
            id: "ep_tail".into(),
            range_us: (4_500_000, 10_000_000),
            keyframes: vec![
                kf(qi(0), eu(4_500_000), InterpMode::Linear, None),
                kf(qi(11), eu(10_000_000), InterpMode::Linear, None),
            ],
            gauge: EpochGauge::default(),
            end_inclusive: false,
            regime: Regime::Auto,
            junction_from_prev: Junction::PostBreak,
        }),
    ];
    collide.base_l2 = BaseL2::default();
    assert!(
        validate(&collide)
            .iter()
            .any(|e| e.contains("below minimum 50000 us"))
    );

    let mut mut_hold = k.clone();
    mut_hold.overlays[0].frozen_beats.as_mut().unwrap().beats[0].hold_us = 500_000;
    let inv_hold = check_invariants(&k, &mut_hold, Some(17_321));
    assert!(
        !inv_hold.ok
            && inv_hold
                .violations
                .iter()
                .any(|v| v.kind == "keep_beats_violation")
    );

    let mut pchip_bad = RhythmGrammarV2::new(16_000_000);
    pchip_bad.base_timeline = vec![TimelineElement::PulseEpoch(PulseEpoch {
        id: "ep_pb".into(),
        range_us: (0, 15_920_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Pchip, None),
            kf(qi(4), eu(7_600_000), InterpMode::Pchip, None),
            kf(qi(8), eu(8_320_000), InterpMode::Pchip, None),
            kf(qi(12), eu(15_920_000), InterpMode::Linear, None),
        ],
        gauge: EpochGauge::default(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    })];
    assert!(
        validate(&pchip_bad)
            .iter()
            .any(|e| e.contains("PCHIP instantaneous period"))
    );
}

#[test]
fn test_p07_r2_beats_keep_to_r3_micro_keep_preserves_virtual_realization_and_pre_l2_panchored() {
    let mut doc_r1 = RhythmGrammarV2::new(8_000_000);
    doc_r1.base_timeline = vec![TimelineElement::PulseEpoch(PulseEpoch {
        id: "ep_gt14".into(),
        range_us: (0, 8_000_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Linear, Some(true)),
            kf(qi(16), eu(8_000_000), InterpMode::Linear, None),
        ],
        gauge: gauge_4_4(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    })];
    doc_r1.observation_masks = vec![BeatObservationMask {
        epoch_id: "ep_gt14".into(),
        q: 8,
        p_anchored: 0.840,
        dominant_channel: "low_body".into(),
    }];
    let mut doc_r2 = apply_keep(
        &doc_r1,
        "kp_r2_beats",
        (0, 8_000_000),
        &[KeepLayer::Beats],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    doc_r2.base_l2.sparse_events = vec![
        SparseRhythmEvent {
            id: "sp_ant".into(),
            epoch_id: "ep_gt14".into(),
            q: q(15, 2),
            layer: VoiceLayer::Accent,
            salience: Salience::Accent,
            articulation: Articulation::Anticipate,
            resolves_beat_q: Some(qi(8)),
            resolves_epoch_id: None,
            weight: None,
            offset_us: 0,
            ..Default::default()
        },
        SparseRhythmEvent {
            id: "sp_rst".into(),
            epoch_id: "ep_gt14".into(),
            q: qi(8),
            layer: VoiceLayer::Pulse,
            salience: Salience::Normal,
            articulation: Articulation::Rest,
            resolves_beat_q: None,
            resolves_epoch_id: None,
            weight: None,
            offset_us: 0,
            ..Default::default()
        },
    ];
    let doc_r3 = apply_keep(
        &doc_r2,
        "kp_r3_micro",
        (0, 8_000_000),
        &[KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let r3 = render(&doc_r3).unwrap();
    let b8 = r3.beats.iter().find(|b| b.q == 8).unwrap();
    assert_eq!(b8.realization, Realization::Virtual);
    assert_eq!(b8.displaced_by_q, Some(q(15, 2)));
    assert_eq!(b8.p_anchored, 0.840);
    assert_eq!(b8.dominant_channel, "low_body");

    let mut reopened = reopen_keep(&doc_r3, (0, 8_000_000), &[KeepLayer::Micro]);
    reopened.base_l2.sparse_events.clear();
    let b8_after = render(&reopened)
        .unwrap()
        .beats
        .into_iter()
        .find(|b| b.q == 8)
        .unwrap();
    assert_eq!(b8_after.realization, Realization::Anchored);
    assert_eq!(b8_after.dominant_channel, "low_body");
}

#[test]
fn test_p08_narrowest_wins_swing_override_and_straight_fill() {
    let mut motifs = BTreeMap::new();
    motifs.insert(
        "m_8th".into(),
        MotifDef {
            id: "m_8th".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![me_hit(q(1, 2), Salience::Accent)],
        },
    );
    let mut doc = RhythmGrammarV2::new(8_000_000);
    doc.base_timeline = vec![TimelineElement::PulseEpoch(PulseEpoch {
        id: "ep_sw".into(),
        range_us: (0, 8_000_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Linear, None),
            kf(qi(16), eu(8_000_000), InterpMode::Linear, None),
        ],
        gauge: EpochGauge::default(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    })];
    doc.base_l2 = BaseL2 {
        sources: BTreeMap::new(),
        time_fields: vec![
            TimeFieldSpan {
                id: "tf_epoch_60".into(),
                epoch_id: "ep_sw".into(),
                q_start: qi(0),
                q_end: qi(16),
                q_origin: qi(0),
                divisions: vec![],
                swing: Some(SwingSpec {
                    grid_div: 1,
                    ratio: q(3, 5),
                }),
                span_tuplets: vec![],
            },
            TimeFieldSpan {
                id: "tf_straight_fill".into(),
                epoch_id: "ep_sw".into(),
                q_start: qi(4),
                q_end: qi(8),
                q_origin: qi(4),
                divisions: vec![2],
                swing: Some(SwingSpec {
                    grid_div: 1,
                    ratio: q(1, 2),
                }),
                span_tuplets: vec![],
            },
            TimeFieldSpan {
                id: "tf_heavy_shuffle".into(),
                epoch_id: "ep_sw".into(),
                q_start: qi(12),
                q_end: qi(16),
                q_origin: qi(12),
                divisions: vec![],
                swing: Some(SwingSpec {
                    grid_div: 1,
                    ratio: q(67, 100),
                }),
                span_tuplets: vec![],
            },
        ],
        motifs,
        instances: vec![MotifInstance {
            id: "mi_all".into(),
            epoch_id: "ep_sw".into(),
            motif_id: "m_8th".into(),
            q_start: qi(0),
            q_end: qi(16),
            layer: VoiceLayer::Pulse,
            q_origin: qi(0),
            ..Default::default()
        }],
        sparse_events: vec![],
    };
    let rend = render(&doc).unwrap();
    let q45: HashSet<i64> = rend
        .rhythm_events
        .iter()
        .filter(|e| e.q == q(9, 2))
        .map(|e| e.at_us)
        .collect();
    assert_eq!(q45, [2_250_000].into_iter().collect());
    assert_eq!(
        rend.rhythm_events
            .iter()
            .filter(|e| e.q == q(25, 2))
            .map(|e| e.at_us)
            .collect::<Vec<_>>(),
        vec![6_335_000]
    );
    assert_eq!(
        rend.rhythm_events
            .iter()
            .filter(|e| e.q == q(1, 2))
            .map(|e| e.at_us)
            .collect::<Vec<_>>(),
        vec![300_000]
    );
}

#[test]
fn test_p09_binary_swing_leaves_triplets_and_odd_tuplets_unwarped() {
    let mut motifs = BTreeMap::new();
    motifs.insert(
        "m_trip".into(),
        MotifDef {
            id: "m_trip".into(),
            length_q: qi(1),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(q(1, 3), Salience::Accent),
                me_hit(q(2, 3), Salience::Normal),
            ],
        },
    );
    let mut doc = RhythmGrammarV2::new(2_000_000);
    doc.base_timeline = vec![TimelineElement::PulseEpoch(PulseEpoch {
        id: "ep_sw3".into(),
        range_us: (0, 2_000_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Linear, None),
            kf(qi(4), eu(2_000_000), InterpMode::Linear, None),
        ],
        gauge: EpochGauge::default(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    })];
    doc.base_l2 = BaseL2 {
        sources: BTreeMap::new(),
        time_fields: vec![
            TimeFieldSpan {
                id: "tf_sw".into(),
                epoch_id: "ep_sw3".into(),
                q_start: qi(0),
                q_end: qi(4),
                q_origin: qi(0),
                divisions: vec![],
                swing: Some(SwingSpec {
                    grid_div: 1,
                    ratio: q(3, 5),
                }),
                span_tuplets: vec![],
            },
            TimeFieldSpan {
                id: "tf_d3".into(),
                epoch_id: "ep_sw3".into(),
                q_start: qi(0),
                q_end: qi(1),
                q_origin: qi(0),
                divisions: vec![3],
                swing: None,
                span_tuplets: vec![],
            },
            TimeFieldSpan {
                id: "tf_st3".into(),
                epoch_id: "ep_sw3".into(),
                q_start: qi(0),
                q_end: qi(1),
                q_origin: qi(0),
                divisions: vec![],
                swing: None,
                span_tuplets: vec![SpanTupletSpec {
                    span_beats: qi(1),
                    count: 3,
                    emit_ticks: true,
                }],
            },
        ],
        motifs,
        instances: vec![MotifInstance {
            id: "mi_trip".into(),
            epoch_id: "ep_sw3".into(),
            motif_id: "m_trip".into(),
            q_start: qi(0),
            q_end: qi(1),
            layer: VoiceLayer::Pulse,
            q_origin: qi(0),
            ..Default::default()
        }],
        sparse_events: vec![],
    };
    let rend = render(&doc).unwrap();
    let by_kind: HashMap<(String, Rational), i64> = rend
        .rhythm_events
        .into_iter()
        .map(|e| ((e.kind, e.q), e.at_us))
        .collect();
    assert_eq!(by_kind[&("tuplet_3_1".into(), q(1, 3))], 166_667);
    assert_eq!(by_kind[&("sub_1_3".into(), q(1, 3))], 166_667);
    assert_eq!(by_kind[&("rhythm".into(), q(1, 3))], 166_667);
    assert_eq!(by_kind[&("tuplet_3_1".into(), q(2, 3))], 333_333);
    assert_eq!(by_kind[&("sub_1_3".into(), q(2, 3))], 333_333);
    assert_eq!(by_kind[&("rhythm".into(), q(2, 3))], 333_333);
}

#[test]
fn test_p10_cross_epoch_lead_in_and_anticipation_resolution() {
    let mut motifs = BTreeMap::new();
    motifs.insert(
        "m_ant".into(),
        MotifDef {
            id: "m_ant".into(),
            length_q: qi(4),
            lead_in_q: q(-1, 2),
            events: vec![
                MotifEvent {
                    dq: q(-1, 2),
                    salience: Salience::Accent,
                    articulation: Articulation::Anticipate,
                    resolves_dq: Some(qi(0)),
                    weight: None,
                    offset_us: 0,
                },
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
    let mut doc = RhythmGrammarV2::new(4_000_000);
    doc.base_timeline = vec![
        TimelineElement::PulseEpoch(PulseEpoch {
            id: "ep_0".into(),
            range_us: (0, 2_000_000),
            keyframes: vec![
                kf(qi(0), eu(0), InterpMode::Linear, Some(true)),
                kf(qi(4), eu(2_000_000), InterpMode::Linear, None),
            ],
            gauge: EpochGauge::default(),
            end_inclusive: false,
            regime: Regime::Auto,
            junction_from_prev: Junction::SongStart,
        }),
        TimelineElement::PulseEpoch(PulseEpoch {
            id: "ep_1".into(),
            range_us: (2_000_000, 4_000_000),
            keyframes: vec![
                kf(qi(0), eu(2_000_000), InterpMode::Linear, Some(true)),
                kf(qi(4), eu(4_000_000), InterpMode::Linear, None),
            ],
            gauge: EpochGauge::default(),
            end_inclusive: false,
            regime: Regime::Auto,
            junction_from_prev: Junction::Continuous,
        }),
    ];
    doc.base_l2.motifs = motifs.clone();
    doc.base_l2.instances.push(MotifInstance {
        id: "mi_ep1".into(),
        epoch_id: "ep_1".into(),
        motif_id: "m_ant".into(),
        q_start: qi(0),
        q_end: qi(2),
        layer: VoiceLayer::Pulse,
        q_origin: qi(0),
        ..Default::default()
    });
    let rend = render(&doc).unwrap();
    let ant = rend
        .rhythm_events
        .iter()
        .find(|e| e.articulation == Articulation::Anticipate)
        .unwrap();
    assert_eq!(ant.at_us, 1_750_000);
    assert_eq!(ant.resolves_epoch_id.as_deref(), Some("ep_1"));
    let ep1_b0 = rend
        .beats
        .iter()
        .find(|b| b.epoch_id == "ep_1" && b.q == 0)
        .unwrap();
    assert_eq!(ep1_b0.realization, Realization::Virtual);
    assert_eq!(ep1_b0.displaced_by_q, Some(q(-1, 2)));

    // song_start skips cycle 0 unpaired rest
    let mut doc_start = RhythmGrammarV2::new(4_000_000);
    doc_start.base_timeline = vec![TimelineElement::PulseEpoch(PulseEpoch {
        id: "ep_s".into(),
        range_us: (0, 4_000_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Linear, Some(true)),
            kf(qi(8), eu(4_000_000), InterpMode::Linear, None),
        ],
        gauge: EpochGauge::default(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    })];
    doc_start.base_l2.motifs = motifs;
    doc_start.base_l2.instances.push(MotifInstance {
        id: "mi_s".into(),
        epoch_id: "ep_s".into(),
        motif_id: "m_ant".into(),
        q_start: qi(0),
        q_end: qi(8),
        layer: VoiceLayer::Pulse,
        q_origin: qi(0),
        ..Default::default()
    });
    let rs = render(&doc_start).unwrap();
    assert_eq!(
        rs.beats.iter().find(|b| b.q == 0).unwrap().realization,
        Realization::Anchored
    );
    assert_eq!(
        rs.beats.iter().find(|b| b.q == 4).unwrap().realization,
        Realization::Virtual
    );
}

#[test]
fn test_p11_sparse_override_precedence_mute_and_uniform_wire_defaults() {
    let mut doc = make_carbon_base_doc();
    doc.base_l2.sparse_events = vec![
        SparseRhythmEvent {
            id: "sp_ant".into(),
            epoch_id: "ep_0".into(),
            q: q(15, 2),
            layer: VoiceLayer::Accent,
            salience: Salience::Accent,
            articulation: Articulation::Anticipate,
            resolves_beat_q: Some(qi(8)),
            resolves_epoch_id: None,
            weight: None,
            offset_us: 0,
            ..Default::default()
        },
        SparseRhythmEvent {
            id: "sp_rst".into(),
            epoch_id: "ep_0".into(),
            q: qi(8),
            layer: VoiceLayer::Pulse,
            salience: Salience::Normal,
            articulation: Articulation::Rest,
            resolves_beat_q: None,
            resolves_epoch_id: None,
            weight: None,
            offset_us: 0,
            ..Default::default()
        },
        SparseRhythmEvent {
            id: "sp_mut".into(),
            epoch_id: "ep_0".into(),
            q: qi(4),
            layer: VoiceLayer::Pulse,
            salience: Salience::Normal,
            articulation: Articulation::Mute,
            resolves_beat_q: None,
            resolves_epoch_id: None,
            weight: None,
            offset_us: 0,
            ..Default::default()
        },
    ];
    let rend = render(&doc).unwrap();
    assert_eq!(
        rend.beats.iter().find(|b| b.q == 8).unwrap().realization,
        Realization::Virtual
    );
    assert_eq!(
        rend.beats.iter().find(|b| b.q == 4).unwrap().realization,
        Realization::Anchored
    );
    let wire_rst = serde_json::to_value(&doc.base_l2.sparse_events[1]).unwrap();
    assert!(wire_rst.get("layer").is_none());
    assert!(wire_rst.get("salience").is_none());
}

#[test]
fn test_p12_offset_us_containment_click_dedup_and_validation() {
    let doc0 = make_carbon_base_doc();
    let k = apply_keep(
        &doc0,
        "kp_m",
        (2_000_000, 4_000_000),
        &[KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let mut mut_out = k.clone();
    mut_out.base_l2.motifs.insert(
        "m_4".into(),
        MotifDef {
            id: "m_4".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![MotifEvent {
                dq: qi(0),
                salience: Salience::Accent,
                articulation: Articulation::Hit,
                resolves_dq: None,
                weight: None,
                offset_us: -5_000,
            }],
        },
    );
    let q4_evs: Vec<_> = render_unchecked(&mut_out)
        .rhythm_events
        .into_iter()
        .filter(|e| e.q == qi(4))
        .map(|e| (e.at_us, e.source_id))
        .collect();
    assert_eq!(q4_evs, vec![(2_000_000, "mi_0".into())]);

    let mut flam_doc = doc0.clone();
    flam_doc.base_l2.motifs.insert(
        "m_4".into(),
        MotifDef {
            id: "m_4".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![MotifEvent {
                dq: qi(0),
                salience: Salience::Accent,
                articulation: Articulation::Hit,
                resolves_dq: None,
                weight: None,
                offset_us: 500,
            }],
        },
    );
    let clicks_near_2m: Vec<_> =
        project_audition_clicks(&render(&flam_doc).unwrap(), ClickMode::BeatsSub)
            .into_iter()
            .filter(|c| (1_998_000..=2_002_000).contains(&c.at_us))
            .collect();
    assert_eq!(clicks_near_2m.len(), 1);

    let mut neg_doc = doc0;
    neg_doc.base_l2.sparse_events.push(SparseRhythmEvent {
        id: "sp_neg".into(),
        epoch_id: "ep_0".into(),
        q: qi(0),
        layer: VoiceLayer::Pulse,
        salience: Salience::Normal,
        articulation: Articulation::Hit,
        resolves_beat_q: None,
        resolves_epoch_id: None,
        weight: None,
        offset_us: -500_000,
        ..Default::default()
    });
    let neg_errs = validate(&neg_doc);
    assert!(neg_errs.iter().any(|e| e.contains("offsetUs")));
    assert!(neg_errs.iter().any(|e| e.contains("outside [0,")));
}

#[test]
fn test_p13_rest_invariant_signatures_audible_onbeat_salience_and_gt_lint() {
    let ep = PulseEpoch {
        id: "ep".into(),
        range_us: (0, 2_000_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Linear, Some(true)),
            kf(qi(4), eu(2_000_000), InterpMode::Linear, None),
        ],
        gauge: gauge_4_4(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    };
    let mut d1 = RhythmGrammarV2::new(2_000_000);
    d1.base_timeline = vec![TimelineElement::PulseEpoch(ep.clone())];
    d1.observation_masks = vec![BeatObservationMask {
        epoch_id: "ep".into(),
        q: 1,
        p_anchored: 0.10,
        dominant_channel: "transient_sharp".into(),
    }];
    let mut d2 = d1.clone();
    d2.base_l2.sparse_events.push(SparseRhythmEvent {
        id: "s".into(),
        epoch_id: "ep".into(),
        q: qi(1),
        layer: VoiceLayer::Pulse,
        salience: Salience::Normal,
        articulation: Articulation::Rest,
        resolves_beat_q: None,
        resolves_epoch_id: None,
        weight: None,
        offset_us: 0,
        ..Default::default()
    });
    let mut d3 = d1.clone();
    d3.base_l2.sparse_events.push(SparseRhythmEvent {
        id: "s".into(),
        epoch_id: "ep".into(),
        q: q(1, 2),
        layer: VoiceLayer::Pulse,
        salience: Salience::Normal,
        articulation: Articulation::Rest,
        resolves_beat_q: None,
        resolves_epoch_id: None,
        weight: None,
        offset_us: 0,
        ..Default::default()
    });
    assert_eq!(
        canonical_signature(&d1, None),
        canonical_signature(&d2, None)
    );
    assert_eq!(
        canonical_signature(&d2, None),
        canonical_signature(&d3, None)
    );

    for (sal, wt, exp_timbre, exp_gain) in [
        (Salience::Accent, 1.25, "accent", 1.25),
        (Salience::Normal, 0.72, "beat", 0.90),
        (Salience::Ghost, 0.40, "beat", 0.40),
    ] {
        let mut motifs = BTreeMap::new();
        motifs.insert(
            "m".into(),
            MotifDef {
                id: "m".into(),
                length_q: qi(4),
                lead_in_q: Rational::ZERO,
                events: (0..4)
                    .map(|i| MotifEvent {
                        dq: qi(i),
                        salience: sal,
                        articulation: Articulation::Hit,
                        resolves_dq: None,
                        weight: Some(wt),
                        offset_us: 0,
                    })
                    .collect(),
            },
        );
        let mut dm = RhythmGrammarV2::new(2_000_000);
        dm.base_timeline = vec![TimelineElement::PulseEpoch(ep.clone())];
        dm.base_l2.motifs = motifs;
        dm.base_l2.instances.push(MotifInstance {
            id: "mi".into(),
            epoch_id: "ep".into(),
            motif_id: "m".into(),
            q_start: qi(0),
            q_end: qi(4),
            layer: VoiceLayer::Pulse,
            q_origin: qi(0),
            ..Default::default()
        });
        let clicks: HashMap<i64, _> =
            project_audition_clicks(&render(&dm).unwrap(), ClickMode::BeatsSub)
                .into_iter()
                .map(|c| (c.at_us, c))
                .collect();
        assert_eq!(clicks[&500_000].timbre, exp_timbre);
        assert_eq!(clicks[&500_000].gain, exp_gain);
        if sal == Salience::Accent {
            assert!(lint_gt_l2(&dm).iter().any(|w| w.contains("over-stamping")));
        }
    }
}

#[test]
fn test_p14_bounded_exact_us_and_rational_swing_no_i128_or_js_overflow() {
    let kf0 =
        ExactUs::from_frac_bounded(Frac128::from_int(109_127_098) + Frac128::new(315_730, 999_983))
            .unwrap();
    let kf1 =
        ExactUs::from_frac_bounded(Frac128::from_int(115_356_607) - Frac128::new(487_547, 999_979))
            .unwrap();
    assert!(kf0.den() <= MAX_EXACT_US_DEN && kf1.den() <= MAX_EXACT_US_DEN);
    let kf_re = ExactUs::from_frac_bounded(
        kf0.to_frac128() + Frac128::new(7, 19) * (kf1.to_frac128() - kf0.to_frac128()),
    )
    .unwrap();
    assert!(kf_re.den() <= MAX_EXACT_US_DEN && kf_re.num().abs() <= JS_MAX_SAFE_INT);
    let gs_ratio = Rational::from_f64_bounded(0.6180339887498949).unwrap();
    assert!(gs_ratio.den() <= MAX_Q_DEN);

    let mut bad_doc = RhythmGrammarV2::new(2_000_000);
    bad_doc.base_timeline = vec![TimelineElement::PulseEpoch(PulseEpoch {
        id: "ep_bad".into(),
        range_us: (0, 2_000_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Linear, None),
            kf(
                qi(4),
                ExactUs::new_raw(2_000_000 * 999_983 + 1, 999_983).unwrap(),
                InterpMode::Linear,
                None,
            ),
        ],
        gauge: EpochGauge::default(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    })];
    assert!(
        validate(&bad_doc)
            .iter()
            .any(|e| e.contains("exceeds bound"))
    );
}

#[test]
fn test_p16_repeated_c5_cuts_allocate_unique_ids_and_preserve_pchip_beats() {
    let ep = PulseEpoch {
        id: "ep_pchip".into(),
        range_us: (0, 12_000_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Pchip, Some(true)),
            kf(qi(4), eu(2_100_000), InterpMode::Pchip, Some(true)),
            kf(qi(8), eu(3_900_000), InterpMode::Pchip, Some(true)),
            kf(qi(12), eu(6_200_000), InterpMode::Pchip, Some(true)),
            kf(qi(16), eu(8_050_000), InterpMode::Pchip, Some(true)),
            kf(qi(20), eu(10_150_000), InterpMode::Pchip, Some(true)),
            kf(qi(24), eu(12_000_000), InterpMode::Linear, Some(true)),
        ],
        gauge: gauge_4_4(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    };
    let mut d0 = RhythmGrammarV2::new(12_000_000);
    d0.base_timeline = vec![TimelineElement::PulseEpoch(ep)];
    let r0 = render(&d0).unwrap();

    let d1 = splice_c5_patch(
        &d0,
        (2_000_000, 4_000_000),
        C5Patch {
            timeline: vec![TimelineElement::PulseEpoch(PulseEpoch {
                id: "ep_c1".into(),
                range_us: (2_000_000, 4_000_000),
                keyframes: vec![
                    kf(qi(0), eu(2_000_000), InterpMode::Linear, None),
                    kf(qi(5), eu(4_000_000), InterpMode::Linear, None),
                ],
                gauge: EpochGauge::default(),
                end_inclusive: false,
                regime: Regime::Auto,
                junction_from_prev: Junction::Continuous,
            })],
            l2: None,
        },
    )
    .unwrap();
    let d2 = splice_c5_patch(
        &d1,
        (800_000, 1_500_000),
        C5Patch {
            timeline: vec![TimelineElement::PulseEpoch(PulseEpoch {
                id: "ep_c2".into(),
                range_us: (800_000, 1_500_000),
                keyframes: vec![
                    kf(qi(0), eu(800_000), InterpMode::Linear, None),
                    kf(qi(2), eu(1_500_000), InterpMode::Linear, None),
                ],
                gauge: EpochGauge::default(),
                end_inclusive: false,
                regime: Regime::Auto,
                junction_from_prev: Junction::Continuous,
            })],
            l2: None,
        },
    )
    .unwrap();
    let ids: Vec<_> = d2.base_timeline.iter().map(TimelineElement::id).collect();
    assert_eq!(ids.len(), ids.iter().collect::<HashSet<_>>().len());
    let r2 = render(&d2).unwrap();
    let orig_surv: Vec<_> = r0
        .beats
        .iter()
        .filter(|b| {
            b.at_us < 800_000 || (1_500_000..2_000_000).contains(&b.at_us) || b.at_us >= 4_000_000
        })
        .map(|b| b.at_us)
        .collect();
    let after_surv: Vec<_> = r2
        .beats
        .iter()
        .filter(|b| {
            b.at_us < 800_000 || (1_500_000..2_000_000).contains(&b.at_us) || b.at_us >= 4_000_000
        })
        .map(|b| b.at_us)
        .collect();
    assert_eq!(orig_surv.len(), 18);
    assert_eq!(after_surv, orig_surv);
}

// ===========================================================================
// 4. Wave 5 Second-Order Adversarial Probes & Caveats R01-R04 (Tests 39-45)
// ===========================================================================

#[test]
fn test_s01a_r01_c5_right_flank_keep_beats_straddle() {
    let ep0 = PulseEpoch {
        id: "ep_0".into(),
        range_us: (0, 10_000_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Linear, Some(true)),
            kf(qi(20), eu(10_000_000), InterpMode::Linear, None),
        ],
        gauge: gauge_4_4(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    };
    let mut motifs = BTreeMap::new();
    motifs.insert(
        "m_4".into(),
        MotifDef {
            id: "m_4".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Accent),
                me_hit(q(3, 2), Salience::Normal),
                me_hit(qi(3), Salience::Ghost),
            ],
        },
    );
    let mut doc_a = RhythmGrammarV2::new(10_000_000);
    doc_a.base_timeline = vec![TimelineElement::PulseEpoch(ep0)];
    doc_a.base_l2 = BaseL2 {
        sources: BTreeMap::new(),
        time_fields: vec![TimeFieldSpan {
            id: "tf_tup".into(),
            epoch_id: "ep_0".into(),
            q_start: qi(0),
            q_end: qi(20),
            q_origin: qi(0),
            divisions: vec![],
            swing: None,
            span_tuplets: vec![SpanTupletSpec {
                span_beats: qi(4),
                count: 3,
                emit_ticks: true,
            }],
        }],
        motifs,
        instances: vec![MotifInstance {
            id: "mi_0".into(),
            epoch_id: "ep_0".into(),
            motif_id: "m_4".into(),
            q_start: qi(0),
            q_end: qi(20),
            layer: VoiceLayer::Pulse,
            q_origin: qi(0),
            ..Default::default()
        }],
        sparse_events: vec![SparseRhythmEvent {
            id: "sp_75m".into(),
            epoch_id: "ep_0".into(),
            q: qi(15),
            layer: VoiceLayer::Accent,
            salience: Salience::Accent,
            articulation: Articulation::Hit,
            resolves_beat_q: None,
            resolves_epoch_id: None,
            weight: None,
            offset_us: 0,
            ..Default::default()
        }],
    };
    let doc_kept = apply_keep(
        &doc_a,
        "kp_straddle_shi",
        (5_500_000, 8_000_000),
        &[KeepLayer::Beats],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let r_before = render(&doc_kept).unwrap();
    let ev_7m_8m_before: Vec<_> = r_before
        .rhythm_events
        .iter()
        .filter(|e| (7_000_000..=8_000_000).contains(&e.at_us))
        .map(|e| (e.at_us, e.kind.clone(), e.layer, e.q))
        .collect();
    assert_eq!(ev_7m_8m_before.len(), 4);

    let doc_after = splice_c5_patch(
        &doc_kept,
        (3_000_000, 7_000_000),
        C5Patch {
            timeline: vec![TimelineElement::PulseEpoch(PulseEpoch {
                id: "ep_c5".into(),
                range_us: (3_000_000, 7_000_000),
                keyframes: vec![
                    kf(qi(0), eu(3_000_000), InterpMode::Linear, None),
                    kf(qi(10), eu(7_000_000), InterpMode::Linear, None),
                ],
                gauge: gauge_4_4(),
                end_inclusive: false,
                regime: Regime::Auto,
                junction_from_prev: Junction::Continuous,
            })],
            l2: None,
        },
    )
    .unwrap();
    assert!(check_invariants(&doc_kept, &doc_after, Some(17_321)).ok);
    let r_after = render(&doc_after).unwrap();
    let ev_7m_8m_after: Vec<_> = r_after
        .rhythm_events
        .iter()
        .filter(|e| (7_000_000..=8_000_000).contains(&e.at_us))
        .map(|e| (e.at_us, e.kind.clone(), e.layer, e.q))
        .collect();
    assert_eq!(ev_7m_8m_after, ev_7m_8m_before);
}

#[test]
fn test_s01b_r02_c5_split_stencil_leadin_and_break_junction() {
    let ep0 = PulseEpoch {
        id: "ep_0".into(),
        range_us: (0, 10_000_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Linear, Some(true)),
            kf(qi(20), eu(10_000_000), InterpMode::Linear, None),
        ],
        gauge: gauge_4_4(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    };
    let mut motifs = BTreeMap::new();
    motifs.insert(
        "m_ant".into(),
        MotifDef {
            id: "m_ant".into(),
            length_q: qi(4),
            lead_in_q: q(-1, 2),
            events: vec![
                MotifEvent {
                    dq: q(-1, 2),
                    salience: Salience::Accent,
                    articulation: Articulation::Anticipate,
                    resolves_dq: Some(qi(0)),
                    weight: None,
                    offset_us: 0,
                },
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
    let mut doc_b = RhythmGrammarV2::new(10_000_000);
    doc_b.base_timeline = vec![TimelineElement::PulseEpoch(ep0)];
    doc_b.base_l2 = BaseL2 {
        sources: BTreeMap::new(),
        time_fields: vec![],
        motifs,
        instances: vec![MotifInstance {
            id: "mi_ant".into(),
            epoch_id: "ep_0".into(),
            motif_id: "m_ant".into(),
            q_start: qi(0),
            q_end: qi(20),
            layer: VoiceLayer::Pulse,
            q_origin: qi(0),
            ..Default::default()
        }],
        sparse_events: vec![],
    };

    let doc_b_brk = splice_c5_patch(
        &doc_b,
        (2_000_000, 6_000_000),
        C5Patch {
            timeline: vec![TimelineElement::BreakSpan(BreakSpan {
                id: "brk_c5".into(),
                range_us: (2_000_000, 6_000_000),
            })],
            l2: None,
        },
    )
    .unwrap();
    let right_ep = doc_b_brk
        .base_timeline
        .iter()
        .find_map(|el| match el {
            TimelineElement::PulseEpoch(ep) if ep.range_us.0 == 6_000_000 => Some(ep),
            _ => None,
        })
        .unwrap();
    assert_eq!(right_ep.junction_from_prev, Junction::PostBreak);
    let r_b_brk = render(&doc_b_brk).unwrap();
    assert_eq!(
        r_b_brk
            .beats
            .iter()
            .find(|b| b.at_us == 6_000_000)
            .unwrap()
            .realization,
        Realization::Anchored
    );

    let mut patch_motifs = BTreeMap::new();
    patch_motifs.insert(
        "m_str".into(),
        MotifDef {
            id: "m_str".into(),
            length_q: qi(4),
            lead_in_q: Rational::ZERO,
            events: vec![
                me_hit(qi(0), Salience::Normal),
                me_hit(qi(2), Salience::Normal),
            ],
        },
    );
    let doc_b_cont = splice_c5_patch(
        &doc_b,
        (2_000_000, 6_000_000),
        C5Patch {
            timeline: vec![TimelineElement::PulseEpoch(PulseEpoch {
                id: "ep_patch".into(),
                range_us: (2_000_000, 6_000_000),
                keyframes: vec![
                    kf(qi(0), eu(2_000_000), InterpMode::Linear, Some(true)),
                    kf(qi(8), eu(6_000_000), InterpMode::Linear, None),
                ],
                gauge: gauge_4_4(),
                end_inclusive: false,
                regime: Regime::Auto,
                junction_from_prev: Junction::Continuous,
            })],
            l2: Some(BaseL2 {
                sources: BTreeMap::new(),
                time_fields: vec![],
                motifs: patch_motifs,
                instances: vec![MotifInstance {
                    id: "mi_patch_str".into(),
                    epoch_id: "ep_patch".into(),
                    motif_id: "m_str".into(),
                    q_start: qi(0),
                    q_end: qi(8),
                    layer: VoiceLayer::Pulse,
                    q_origin: qi(0),
                    ..Default::default()
                }],
                sparse_events: vec![],
            }),
        },
    )
    .unwrap();
    let r_b_cont = render(&doc_b_cont).unwrap();
    let ant_1750 = r_b_cont
        .rhythm_events
        .iter()
        .find(|e| e.at_us == 1_750_000 && e.articulation == Articulation::Anticipate)
        .unwrap();
    assert_eq!(ant_1750.resolves_epoch_id.as_deref(), Some("ep_patch"));
    let ant_5750 = r_b_cont
        .rhythm_events
        .iter()
        .find(|e| e.at_us == 5_750_000 && e.articulation == Articulation::Anticipate)
        .unwrap();
    assert_eq!(ant_5750.resolves_epoch_id.as_deref(), Some("ep_0_R"));
    let b_6m = r_b_cont
        .beats
        .iter()
        .find(|b| b.at_us == 6_000_000)
        .unwrap();
    assert_eq!(b_6m.realization, Realization::Virtual);
    assert_eq!(b_6m.displaced_by_q, Some(q(23, 2)));
}

#[test]
fn test_s02a_r02_cross_scale_continuous_junction_leadin_and_displaced_q() {
    let mut motifs = BTreeMap::new();
    motifs.insert(
        "m_ant".into(),
        MotifDef {
            id: "m_ant".into(),
            length_q: qi(4),
            lead_in_q: q(-1, 2),
            events: vec![
                MotifEvent {
                    dq: q(-1, 2),
                    salience: Salience::Accent,
                    articulation: Articulation::Anticipate,
                    resolves_dq: Some(qi(0)),
                    weight: None,
                    offset_us: 0,
                },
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

    let mut d12 = RhythmGrammarV2::new(8_000_000);
    d12.base_timeline = vec![
        TimelineElement::PulseEpoch(PulseEpoch {
            id: "ep_half".into(),
            range_us: (0, 4_000_000),
            keyframes: vec![
                kf(qi(0), eu(0), InterpMode::Linear, Some(true)),
                kf(qi(8), eu(4_000_000), InterpMode::Linear, None),
            ],
            gauge: EpochGauge {
                scale: q(1, 2),
                phase_offset: Rational::ZERO,
                meter: None,
                downbeat_mod_q: None,
            },
            end_inclusive: false,
            regime: Regime::Auto,
            junction_from_prev: Junction::SongStart,
        }),
        TimelineElement::PulseEpoch(PulseEpoch {
            id: "ep_unit".into(),
            range_us: (4_000_000, 8_000_000),
            keyframes: vec![
                kf(qi(0), eu(4_000_000), InterpMode::Linear, Some(true)),
                kf(qi(8), eu(8_000_000), InterpMode::Linear, None),
            ],
            gauge: EpochGauge::default(),
            end_inclusive: false,
            regime: Regime::Auto,
            junction_from_prev: Junction::Continuous,
        }),
    ];
    d12.base_l2.motifs = motifs.clone();
    d12.base_l2.instances.push(MotifInstance {
        id: "mi_u".into(),
        epoch_id: "ep_unit".into(),
        motif_id: "m_ant".into(),
        q_start: qi(0),
        q_end: qi(4),
        layer: VoiceLayer::Pulse,
        q_origin: qi(0),
        ..Default::default()
    });
    assert_eq!(
        render(&d12)
            .unwrap()
            .rhythm_events
            .iter()
            .find(|e| e.articulation == Articulation::Anticipate)
            .unwrap()
            .at_us,
        3_750_000
    );

    let mut d21 = RhythmGrammarV2::new(8_000_000);
    d21.base_timeline = vec![
        TimelineElement::PulseEpoch(PulseEpoch {
            id: "ep_dbl".into(),
            range_us: (0, 4_000_000),
            keyframes: vec![
                kf(qi(0), eu(0), InterpMode::Linear, Some(true)),
                kf(qi(10), eu(4_000_000), InterpMode::Linear, None),
            ],
            gauge: EpochGauge {
                scale: qi(2),
                phase_offset: Rational::ZERO,
                meter: None,
                downbeat_mod_q: None,
            },
            end_inclusive: false,
            regime: Regime::Auto,
            junction_from_prev: Junction::SongStart,
        }),
        TimelineElement::PulseEpoch(PulseEpoch {
            id: "ep_u2".into(),
            range_us: (4_000_000, 8_000_000),
            keyframes: vec![
                kf(qi(0), eu(4_000_000), InterpMode::Linear, Some(true)),
                kf(qi(10), eu(8_000_000), InterpMode::Linear, None),
            ],
            gauge: EpochGauge::default(),
            end_inclusive: false,
            regime: Regime::Auto,
            junction_from_prev: Junction::Continuous,
        }),
    ];
    let mut d21_motif = d21.clone();
    d21_motif.base_l2.motifs = motifs;
    d21_motif.base_l2.instances.push(MotifInstance {
        id: "mi_u2".into(),
        epoch_id: "ep_u2".into(),
        motif_id: "m_ant".into(),
        q_start: qi(0),
        q_end: qi(4),
        layer: VoiceLayer::Pulse,
        q_origin: qi(0),
        ..Default::default()
    });
    assert_eq!(
        render(&d21_motif)
            .unwrap()
            .rhythm_events
            .iter()
            .find(|e| e.articulation == Articulation::Anticipate)
            .unwrap()
            .at_us,
        3_800_000
    );

    d21.base_l2.sparse_events = vec![
        SparseRhythmEvent {
            id: "sp_x_21".into(),
            epoch_id: "ep_dbl".into(),
            q: qi(19),
            layer: VoiceLayer::Accent,
            salience: Salience::Accent,
            articulation: Articulation::Anticipate,
            resolves_beat_q: Some(qi(0)),
            resolves_epoch_id: Some("ep_u2".into()),
            weight: None,
            offset_us: 0,
            ..Default::default()
        },
        SparseRhythmEvent {
            id: "sp_r_21".into(),
            epoch_id: "ep_u2".into(),
            q: qi(0),
            layer: VoiceLayer::Pulse,
            salience: Salience::Normal,
            articulation: Articulation::Rest,
            resolves_beat_q: None,
            resolves_epoch_id: None,
            weight: None,
            offset_us: 0,
            ..Default::default()
        },
    ];
    let b0_u2 = render(&d21)
        .unwrap()
        .beats
        .into_iter()
        .find(|b| b.epoch_id == "ep_u2" && b.q == 0)
        .unwrap();
    assert_eq!(b0_u2.displaced_by_q, Some(q(-1, 2)));
}

#[test]
fn test_s02b_r02_prev_ep_under_keep_beats_replaced_by_c5() {
    let mut motifs = BTreeMap::new();
    motifs.insert(
        "m_ant".into(),
        MotifDef {
            id: "m_ant".into(),
            length_q: qi(4),
            lead_in_q: q(-1, 2),
            events: vec![
                MotifEvent {
                    dq: q(-1, 2),
                    salience: Salience::Accent,
                    articulation: Articulation::Anticipate,
                    resolves_dq: Some(qi(0)),
                    weight: None,
                    offset_us: 0,
                },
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
    let mut dk0 = RhythmGrammarV2::new(4_000_000);
    dk0.base_timeline = vec![
        TimelineElement::PulseEpoch(PulseEpoch {
            id: "ep_0".into(),
            range_us: (0, 2_000_000),
            keyframes: vec![
                kf(qi(0), eu(0), InterpMode::Linear, Some(true)),
                kf(qi(4), eu(2_000_000), InterpMode::Linear, None),
            ],
            gauge: EpochGauge::default(),
            end_inclusive: false,
            regime: Regime::Auto,
            junction_from_prev: Junction::SongStart,
        }),
        TimelineElement::PulseEpoch(PulseEpoch {
            id: "ep_1".into(),
            range_us: (2_000_000, 4_000_000),
            keyframes: vec![
                kf(qi(0), eu(2_000_000), InterpMode::Linear, Some(true)),
                kf(qi(4), eu(4_000_000), InterpMode::Linear, None),
            ],
            gauge: EpochGauge::default(),
            end_inclusive: false,
            regime: Regime::Auto,
            junction_from_prev: Junction::Continuous,
        }),
    ];
    dk0.base_l2.motifs = motifs;
    dk0.base_l2.instances.push(MotifInstance {
        id: "mi_ep1".into(),
        epoch_id: "ep_1".into(),
        motif_id: "m_ant".into(),
        q_start: qi(0),
        q_end: qi(4),
        layer: VoiceLayer::Pulse,
        q_origin: qi(0),
        ..Default::default()
    });
    let dk_kept = apply_keep(
        &dk0,
        "kp_prev_beats",
        (0, 2_000_000),
        &[KeepLayer::Beats],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let dk_after = splice_c5_patch(
        &dk_kept,
        (0, 2_000_000),
        C5Patch {
            timeline: vec![TimelineElement::PulseEpoch(PulseEpoch {
                id: "ep_c5_5".into(),
                range_us: (0, 2_000_000),
                keyframes: vec![
                    kf(qi(0), eu(0), InterpMode::Linear, Some(true)),
                    kf(qi(5), eu(2_000_000), InterpMode::Linear, None),
                ],
                gauge: EpochGauge::default(),
                end_inclusive: false,
                regime: Regime::Auto,
                junction_from_prev: Junction::SongStart,
            })],
            l2: None,
        },
    )
    .unwrap();
    let r = render(&dk_after).unwrap();
    assert!(
        r.rhythm_events
            .iter()
            .any(|e| e.articulation == Articulation::Anticipate && e.at_us == 1_750_000)
    );
    let ep1_b0 = r.beats.iter().find(|b| b.at_us == 2_000_000).unwrap();
    assert_eq!(ep1_b0.realization, Realization::Virtual);
    assert_eq!(ep1_b0.displaced_by_q, Some(q(-1, 2)));
}

#[test]
fn test_s03a_f09_bounded_rational_wire_precision_bounds() {
    let val = ExactUs::from_f64_bounded(109_127_098.31573114).unwrap();
    assert!(val.den() <= MAX_EXACT_US_DEN);
    assert!(val.num().abs() <= JS_MAX_SAFE_INT);
    let wire = serde_json::to_string(&val).unwrap();
    let rt: ExactUs = serde_json::from_str(&wire).unwrap();
    assert_eq!(rt, val);
    assert_eq!(
        val.to_frac128().to_f64().to_bits(),
        ((val.num() as f64) / f64::from(val.den())).to_bits()
    );
}

#[test]
fn test_s03b_r03_wire_roundtrip_overlay_defaults_no_break_leak() {
    let mut motifs = BTreeMap::new();
    motifs.insert(
        "m_hit".into(),
        MotifDef {
            id: "m_hit".into(),
            length_q: qi(2),
            lead_in_q: Rational::ZERO,
            events: vec![me_hit(qi(0), Salience::Accent)],
        },
    );
    let mut hitl_doc = RhythmGrammarV2::new(4_000_000);
    hitl_doc.base_timeline = vec![
        TimelineElement::PulseEpoch(PulseEpoch {
            id: "ep_half_open".into(),
            range_us: (0, 2_000_000),
            keyframes: vec![
                kf(qi(0), eu(0), InterpMode::Linear, Some(true)),
                kf(qi(4), eu(2_000_000), InterpMode::Linear, None),
            ],
            gauge: EpochGauge::default(),
            end_inclusive: false,
            regime: Regime::Auto,
            junction_from_prev: Junction::SongStart,
        }),
        TimelineElement::BreakSpan(BreakSpan {
            id: "brk_tail".into(),
            range_us: (2_000_000, 4_000_000),
        }),
    ];
    hitl_doc.base_l2 = BaseL2 {
        sources: BTreeMap::new(),
        time_fields: vec![TimeFieldSpan {
            id: "tf_sw".into(),
            epoch_id: "ep_half_open".into(),
            q_start: qi(0),
            q_end: qi(4),
            q_origin: qi(0),
            divisions: vec![],
            swing: Some(SwingSpec {
                grid_div: 1,
                ratio: q(1, 2),
            }),
            span_tuplets: vec![],
        }],
        motifs,
        instances: vec![MotifInstance {
            id: "mi_h".into(),
            epoch_id: "ep_half_open".into(),
            motif_id: "m_hit".into(),
            q_start: qi(0),
            q_end: qi(5),
            layer: VoiceLayer::Pulse,
            q_origin: qi(0),
            ..Default::default()
        }],
        sparse_events: vec![SparseRhythmEvent {
            id: "sp_rst_acc".into(),
            epoch_id: "ep_half_open".into(),
            q: qi(2),
            layer: VoiceLayer::Pulse,
            salience: Salience::Accent,
            articulation: Articulation::Rest,
            resolves_beat_q: None,
            resolves_epoch_id: None,
            weight: None,
            offset_us: 0,
            ..Default::default()
        }],
    };
    let hitl_kept = apply_keep(
        &hitl_doc,
        "kp_b",
        (0, 3_000_000),
        &[KeepLayer::Beats],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let hitl_kept = apply_keep(
        &hitl_kept,
        "kp_m",
        (0, 1_500_000),
        &[KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();

    let wire_str = serde_json::to_string(&hitl_kept).unwrap();
    let hitl_rt: RhythmGrammarV2 = serde_json::from_str(&wire_str).unwrap();
    assert_eq!(hitl_rt, hitl_kept);
    assert!(!hitl_rt.overlays[0].frozen_beats.as_ref().unwrap().curves[0].end_inclusive);
    assert_eq!(
        hitl_rt.overlays[1].frozen_micro.as_ref().unwrap().badges[0].layer,
        Some(VoiceLayer::Pulse)
    );
    assert_eq!(hitl_rt.base_l2.sparse_events[0].salience, Salience::Accent);
    let r_rt = render(&hitl_rt).unwrap();
    assert!(r_rt.rhythm_events.iter().all(|e| e.at_us < 2_000_000));
}

#[test]
fn test_r04_reopen_keep_non_destructive_and_seed_base_from_keep() {
    let doc0 = make_carbon_base_doc();
    let locked = apply_keep(
        &doc0,
        "kp_lock",
        (2_000_000, 6_000_000),
        &[KeepLayer::Beats, KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let wiped = splice_c5_patch(
        &locked,
        (0, 10_000_000),
        C5Patch {
            timeline: vec![TimelineElement::BreakSpan(BreakSpan {
                id: "brk_wiped".into(),
                range_us: (0, 10_000_000),
            })],
            l2: None,
        },
    )
    .unwrap();
    // Pure non-destructive reopen_keep leaves Base as brk_wiped (matching kernel.qnt:applyReopenKeepStrip)
    let pure_reopened = reopen_keep(
        &wiped,
        (2_000_000, 6_000_000),
        &[KeepLayer::Beats, KeepLayer::Micro],
    );
    assert!(render(&pure_reopened).unwrap().beats.is_empty());

    // Composable seed_base_from_keep + reopen_keep materializes the frozen slice before reopening
    let r_locked = render(&wiped).unwrap();
    let seeded = seed_base_from_keep(
        &wiped,
        (2_000_000, 6_000_000),
        &[KeepLayer::Beats, KeepLayer::Micro],
    );
    let reopened = reopen_keep(
        &seeded,
        (2_000_000, 6_000_000),
        &[KeepLayer::Beats, KeepLayer::Micro],
    );
    assert!(reopened.overlays.is_empty());
    assert!(validate(&reopened).is_empty());
    let r_seeded_reopened = render(&reopened).unwrap();
    assert_eq!(
        r_seeded_reopened
            .beats
            .iter()
            .map(|b| (
                b.at_us,
                b.downbeat,
                b.realization,
                b.dominant_channel.clone()
            ))
            .collect::<Vec<_>>(),
        r_locked
            .beats
            .iter()
            .map(|b| (
                b.at_us,
                b.downbeat,
                b.realization,
                b.dominant_channel.clone()
            ))
            .collect::<Vec<_>>()
    );
}

// ===========================================================================
// 5. Wave 7 Adversarial Audit Regression Tests (`W7-F01` through `W7-F05`)
// ===========================================================================

#[test]
fn test_w7_f01_ap06b_left_flank_epoch_id_isolation_preserves_displaced_q_and_kept_l2_across_second_c5()
 {
    let mut motifs = BTreeMap::new();
    motifs.insert(
        "m_ant".into(),
        MotifDef {
            id: "m_ant".into(),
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
                me_hit(qi(2), Salience::Normal),
                MotifEvent {
                    dq: q(7, 2),
                    salience: Salience::Accent,
                    articulation: Articulation::Anticipate,
                    resolves_dq: Some(qi(4)),
                    weight: None,
                    offset_us: 0,
                },
            ],
        },
    );
    let mut doc = RhythmGrammarV2::new(10_000_000);
    doc.base_timeline = vec![TimelineElement::PulseEpoch(PulseEpoch {
        id: "ep_0".into(),
        range_us: (0, 10_000_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Linear, Some(true)),
            kf(qi(20), eu(10_000_000), InterpMode::Linear, None),
        ],
        gauge: gauge_4_4(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    })];
    doc.base_l2 = BaseL2 {
        sources: BTreeMap::new(),
        time_fields: vec![],
        motifs,
        instances: vec![MotifInstance {
            id: "mi_0".into(),
            epoch_id: "ep_0".into(),
            motif_id: "m_ant".into(),
            q_start: qi(0),
            q_end: qi(20),
            layer: VoiceLayer::Pulse,
            q_origin: qi(0),
            ..Default::default()
        }],
        sparse_events: vec![],
    };

    let kept = apply_keep(
        &doc,
        "kp_mid",
        (5_500_000, 8_000_000),
        &[KeepLayer::Beats],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let r_pre = render(&kept).unwrap();
    let b6m_pre = r_pre.beats.iter().find(|b| b.at_us == 6_000_000).unwrap();
    assert_eq!(b6m_pre.displaced_by_q, Some(q(23, 2)));
    let ev_kept_pre: Vec<i64> = r_pre
        .rhythm_events
        .iter()
        .filter(|e| (5_500_000..=8_000_000).contains(&e.at_us))
        .map(|e| e.at_us)
        .collect();

    let cut1 = splice_c5_patch(
        &kept,
        (3_000_000, 7_000_000),
        C5Patch {
            timeline: vec![TimelineElement::PulseEpoch(PulseEpoch {
                id: "ep_c5_1".into(),
                range_us: (3_000_000, 7_000_000),
                keyframes: vec![
                    kf(qi(0), eu(3_000_000), InterpMode::Linear, None),
                    kf(qi(8), eu(7_000_000), InterpMode::Linear, None),
                ],
                gauge: EpochGauge::default(),
                end_inclusive: false,
                regime: Regime::Auto,
                junction_from_prev: Junction::Continuous,
            })],
            l2: None,
        },
    )
    .unwrap();
    let r_cut1 = render(&cut1).unwrap();
    let b6m_cut1 = r_cut1.beats.iter().find(|b| b.at_us == 6_000_000).unwrap();
    assert_eq!(b6m_cut1.displaced_by_q, Some(q(23, 2)));

    let cut2 = splice_c5_patch(
        &cut1,
        (0, 3_000_000),
        C5Patch {
            timeline: vec![TimelineElement::PulseEpoch(PulseEpoch {
                id: "ep_c5_2".into(),
                range_us: (0, 3_000_000),
                keyframes: vec![
                    kf(qi(0), eu(0), InterpMode::Linear, None),
                    kf(qi(6), eu(3_000_000), InterpMode::Linear, None),
                ],
                gauge: EpochGauge::default(),
                end_inclusive: false,
                regime: Regime::Auto,
                junction_from_prev: Junction::SongStart,
            })],
            l2: None,
        },
    )
    .unwrap();
    assert!(check_invariants(&kept, &cut2, Some(17_321)).ok);
    let r_cut2 = render(&cut2).unwrap();
    let ev_kept_cut2: Vec<i64> = r_cut2
        .rhythm_events
        .iter()
        .filter(|e| (5_500_000..=8_000_000).contains(&e.at_us))
        .map(|e| e.at_us)
        .collect();
    assert_eq!(ev_kept_cut2, ev_kept_pre);
}

#[test]
fn test_w7_f02_ap09bc_seed_base_from_keep_multi_epoch_interior_downbeat_and_micro_offset() {
    // 1. Multi-epoch Keep(beats) + interior keyframe downbeat preservation (AP09b)
    let mut doc_2ep = RhythmGrammarV2::new(8_000_000);
    doc_2ep.base_timeline = vec![
        TimelineElement::PulseEpoch(PulseEpoch {
            id: "ep_0".into(),
            range_us: (0, 4_000_000),
            keyframes: vec![
                kf(qi(0), eu(0), InterpMode::Linear, Some(true)),
                kf(qi(6), eu(3_000_000), InterpMode::Linear, Some(true)),
                kf(qi(8), eu(4_000_000), InterpMode::Linear, None),
            ],
            gauge: EpochGauge::default(),
            end_inclusive: false,
            regime: Regime::Auto,
            junction_from_prev: Junction::SongStart,
        }),
        TimelineElement::PulseEpoch(PulseEpoch {
            id: "ep_1".into(),
            range_us: (4_000_000, 8_000_000),
            keyframes: vec![
                kf(qi(0), eu(4_000_000), InterpMode::Linear, Some(true)),
                kf(qi(8), eu(8_000_000), InterpMode::Linear, None),
            ],
            gauge: EpochGauge::default(),
            end_inclusive: false,
            regime: Regime::Auto,
            junction_from_prev: Junction::Continuous,
        }),
    ];
    let kept_2ep = apply_keep(
        &doc_2ep,
        "kp_bridge",
        (2_000_000, 6_000_000),
        &[KeepLayer::Beats],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let expected_beats: Vec<(i64, Option<bool>)> = render(&kept_2ep)
        .unwrap()
        .beats
        .into_iter()
        .filter(|b| (2_000_000..=6_000_000).contains(&b.at_us))
        .map(|b| (b.at_us, b.downbeat))
        .collect();
    assert_eq!(expected_beats.len(), 9);

    let c5_2ep = splice_c5_patch(
        &kept_2ep,
        (2_000_000, 6_000_000),
        C5Patch {
            timeline: vec![TimelineElement::BreakSpan(BreakSpan {
                id: "brk_under".into(),
                range_us: (2_000_000, 6_000_000),
            })],
            l2: None,
        },
    )
    .unwrap();
    let seeded_2ep = seed_base_from_keep(&c5_2ep, (2_000_000, 6_000_000), &[KeepLayer::Beats]);
    let reopened_2ep = reopen_keep(&seeded_2ep, (2_000_000, 6_000_000), &[KeepLayer::Beats]);
    let actual_beats: Vec<(i64, Option<bool>)> = render(&reopened_2ep)
        .unwrap()
        .beats
        .into_iter()
        .filter(|b| (2_000_000..=6_000_000).contains(&b.at_us))
        .map(|b| (b.at_us, b.downbeat))
        .collect();
    assert_eq!(actual_beats, expected_beats);

    // 2. Micro offsetUs preservation without ghost duplicate (AP09c), both with surviving BaseL2 and wiped BaseL2
    let mut doc_off = RhythmGrammarV2::new(4_000_000);
    doc_off.base_timeline = vec![TimelineElement::PulseEpoch(PulseEpoch {
        id: "ep_0".into(),
        range_us: (0, 4_000_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Linear, None),
            kf(qi(8), eu(4_000_000), InterpMode::Linear, None),
        ],
        gauge: EpochGauge::default(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    })];
    doc_off.base_l2.sparse_events.push(SparseRhythmEvent {
        id: "sp_off".into(),
        epoch_id: "ep_0".into(),
        q: qi(2),
        layer: VoiceLayer::Pulse,
        salience: Salience::Normal,
        articulation: Articulation::Hit,
        resolves_beat_q: None,
        resolves_epoch_id: None,
        weight: None,
        offset_us: 15_000,
        ..Default::default()
    });
    let kept_off = apply_keep(
        &doc_off,
        "kp_off",
        (500_000, 2_500_000),
        &[KeepLayer::Beats, KeepLayer::Micro],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let c5_off = splice_c5_patch(
        &kept_off,
        (500_000, 2_500_000),
        C5Patch {
            timeline: vec![TimelineElement::PulseEpoch(PulseEpoch {
                id: "ep_new".into(),
                range_us: (500_000, 2_500_000),
                keyframes: vec![
                    kf(qi(0), eu(500_000), InterpMode::Linear, None),
                    kf(qi(4), eu(2_500_000), InterpMode::Linear, None),
                ],
                gauge: EpochGauge::default(),
                end_inclusive: false,
                regime: Regime::Auto,
                junction_from_prev: Junction::Continuous,
            })],
            l2: None,
        },
    )
    .unwrap();

    for clear_l2 in [false, true] {
        let mut candidate = c5_off.clone();
        if clear_l2 {
            candidate.base_l2.sparse_events.clear();
        }
        let seeded = seed_base_from_keep(
            &candidate,
            (500_000, 2_500_000),
            &[KeepLayer::Beats, KeepLayer::Micro],
        );
        let reopened = reopen_keep(
            &seeded,
            (500_000, 2_500_000),
            &[KeepLayer::Beats, KeepLayer::Micro],
        );
        let evs: Vec<i64> = render(&reopened)
            .unwrap()
            .rhythm_events
            .into_iter()
            .map(|e| e.at_us)
            .collect();
        assert_eq!(evs, vec![1_015_000], "clear_l2={clear_l2}");
    }
}

#[test]
fn test_w7_f03_ap04_ap05_zero_scale_malformed_migrate_and_dos_loop_bombs_never_panic_or_hang() {
    // AP04a: FrozenCurveSegment.gauge.scale = 0
    let zero_scale_ov: RhythmGrammarV2 = serde_json::from_str(
        r#"{
            "version": "rhythm-grammar-ir.v2",
            "durationUs": 4000000,
            "overlays": [{
                "id": "kp_bad",
                "rangeUs": [0, 2000000],
                "frozenBeats": {
                    "windows": [{"startUs": 0, "endUs": 2000000}],
                    "curves": [{
                        "epochId": "ep_ghost",
                        "gauge": {"scale": 0},
                        "qRef0": 0, "qRef1": 4,
                        "atUs0": 0, "atUs1": 2000000,
                        "clipRangeUs": [0, 2000000]
                    }]
                }
            }],
            "baseL2": {"sparseEvents": [{"id": "sp_boom", "epochId": "ep_ghost", "q": 1}]}
        }"#,
    )
    .unwrap();
    let errs_ov = validate(&zero_scale_ov);
    assert!(!errs_ov.is_empty());
    assert_eq!(canonical_signature(&zero_scale_ov, None).len(), 16);

    // AP04d: PulseEpoch.gauge.scale = 0 passed directly to canonical_signature / render_unchecked
    let zero_scale_ep: RhythmGrammarV2 = serde_json::from_str(
        r#"{
            "version": "rhythm-grammar-ir.v2",
            "durationUs": 2000000,
            "baseTimeline": [{
                "kind": "pulse_epoch", "id": "ep0", "rangeUs": [0, 2000000],
                "gauge": {"scale": 0},
                "keyframes": [{"qRef": 0, "atUs": 0}, {"qRef": 4, "atUs": 2000000}]
            }],
            "baseL2": {"sparseEvents": [{"id": "sp0", "epochId": "ep0", "q": 1}]}
        }"#,
    )
    .unwrap();
    assert!(!validate(&zero_scale_ep).is_empty());
    assert_eq!(canonical_signature(&zero_scale_ep, None).len(), 16);

    // AP04b/c & AP05d: Malformed v1 migrate inputs return clean Err, never panic or loop
    assert!(
        migrate_v1_to_v2(
            r#"{"durationUs":1000000,"l1Timeline":[{"kind":"break_span","id":"b0","rangeUs":[]}]}"#,
            true
        )
        .is_err()
    );
    assert!(
        migrate_v1_to_v2(
            r#"{"durationUs":2000000,"l1Timeline":[{"kind":"pulse_epoch","id":"ep0","rangeUs":[0,2000000],"keyframes":[{"qRef":0,"atUs":0},{"qRef":4,"atUs":2000000}]}],"l2MicroSpans":[{"id":"ms0","epochId":"ep0","qStart":0,"qEnd":4,"grouping":{"baseDivision":0,"steps":[1]}}]}"#,
            true
        )
        .is_err()
    );
    assert!(
        migrate_v1_to_v2(
            r#"{"durationUs":2000000,"l1Timeline":[{"kind":"pulse_epoch","id":"ep0","rangeUs":[0,2000000],"tailBeatSpanUs":0,"keyframes":[{"qRef":0,"atUs":0,"interpToNext":"pchip"},{"qRef":2,"atUs":1000000,"interpToNext":"pchip"},{"qRef":3,"atUs":1500000}]}]}"#,
            true
        )
        .is_err()
    );
    assert!(
        migrate_v1_to_v2(
            r#"{"durationUs":2000000,"l1Timeline":[{"kind":"pulse_epoch","id":"ep0","rangeUs":[0,2000000],"keyframes":[{"qRef":0,"atUs":0},{"qRef":4,"atUs":2000000}]}],"l2MicroSpans":[{"id":"ms0","epochId":"ep0","qStart":0,"qEnd":4,"grouping":{"baseDivision":1,"steps":[0],"activeStepMask":[false]}}]}"#,
            true
        )
        .is_err()
    );

    // AP05a: MotifInstance qEnd = 200_000 on 4-beat epoch finishes instantaneously
    let dos_motif: RhythmGrammarV2 = serde_json::from_str(
        r#"{
            "version": "rhythm-grammar-ir.v2",
            "durationUs": 2000000,
            "baseTimeline": [{
                "kind": "pulse_epoch", "id": "ep_0", "rangeUs": [0, 2000000],
                "keyframes": [{"qRef": 0, "atUs": 0}, {"qRef": 4, "atUs": 2000000}]
            }],
            "baseL2": {
                "motifs": {"m_dos": {"id": "m_dos", "lengthQ": {"num": 1, "den": 10000}, "events": []}},
                "instances": [{"id": "mi_dos", "epochId": "ep_0", "motifId": "m_dos", "qStart": 0, "qEnd": 200000}]
            }
        }"#,
    )
    .unwrap();
    assert!(validate(&dos_motif).is_empty());

    // AP05b: SpanTupletSpec.count = 500_000_000 & divisions > 96 rejected cleanly without hanging
    let dos_tuplet: RhythmGrammarV2 = serde_json::from_str(
        r#"{
            "version": "rhythm-grammar-ir.v2",
            "durationUs": 2000000,
            "baseTimeline": [{
                "kind": "pulse_epoch", "id": "ep_0", "rangeUs": [0, 2000000],
                "keyframes": [{"qRef": 0, "atUs": 0}, {"qRef": 4, "atUs": 2000000}]
            }],
            "baseL2": {
                "timeFields": [{
                    "id": "tf_dos", "epochId": "ep_0", "qStart": 100, "qEnd": 101,
                    "divisions": [100000],
                    "spanTuplets": [{"spanBeats": 1, "count": 500000000}]
                }]
            }
        }"#,
    )
    .unwrap();
    assert!(validate(&dos_tuplet).len() >= 2);
    assert!(render_unchecked(&dos_tuplet).rhythm_events.is_empty());

    // AP05c: Invalid-tempo PCHIP stencil with qRef = 500_000_000 rejected cleanly without hanging
    let dos_pchip: RhythmGrammarV2 = serde_json::from_str(
        r#"{
            "version": "rhythm-grammar-ir.v2",
            "durationUs": 3000000,
            "baseTimeline": [{
                "kind": "pulse_epoch", "id": "ep_0", "rangeUs": [500000, 2000000],
                "keyframes": [
                    {"qRef": 0, "atUs": 0, "interpToNext": "pchip"},
                    {"qRef": 500000000, "atUs": 2000000, "interpToNext": "pchip"},
                    {"qRef": 500000001, "atUs": 2500000}
                ]
            }]
        }"#,
    )
    .unwrap();
    assert!(!validate(&dos_pchip).is_empty());
}

#[test]
fn test_w7_f04_ap03_i64_min_max_overflow_bypasses_rejected_cleanly() {
    let mut base = RhythmGrammarV2::new(2_000_000);
    base.base_timeline = vec![TimelineElement::PulseEpoch(PulseEpoch {
        id: "ep_0".into(),
        range_us: (0, 2_000_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Linear, None),
            kf(qi(4), eu(2_000_000), InterpMode::Linear, None),
        ],
        gauge: EpochGauge::default(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    })];

    // AP03a: offsetUs = i64::MIN triggers offsetUs bound error without debug panic or wraparound
    let mut doc_off = base.clone();
    doc_off.base_l2.sparse_events.push(SparseRhythmEvent {
        id: "sp_min".into(),
        epoch_id: "ep_0".into(),
        q: qi(1),
        layer: VoiceLayer::Pulse,
        salience: Salience::Normal,
        articulation: Articulation::Hit,
        resolves_beat_q: None,
        resolves_epoch_id: None,
        weight: None,
        offset_us: i64::MIN,
        ..Default::default()
    });
    let errs_off = validate(&doc_off);
    assert!(errs_off.iter().any(|e| e.contains("offsetUs")));

    // AP03b: StandaloneBeat.holdUs = i64::MAX rejected without wrapping negative
    let mut doc_hold = RhythmGrammarV2::new(10_000_000);
    doc_hold.base_timeline = vec![TimelineElement::StandaloneBeat(StandaloneBeat {
        id: "sb_overflow".into(),
        at_us: 1_000_000,
        hold_us: i64::MAX,
        downbeat: None,
    })];
    let errs_hold = validate(&doc_hold);
    assert!(errs_hold.iter().any(|e| e.contains("holdUs")));

    // AP03c: Rational numerator i64::MIN on resolvesBeatQ & ExactUs atUs = i64::MIN rejected
    let mut doc_qmin = base.clone();
    doc_qmin.base_l2.sparse_events.push(SparseRhythmEvent {
        id: "sp_qmin".into(),
        epoch_id: "ep_0".into(),
        q: qi(1),
        layer: VoiceLayer::Pulse,
        salience: Salience::Normal,
        articulation: Articulation::Hit,
        resolves_beat_q: Some(Rational::from_int(i64::MIN)),
        resolves_epoch_id: None,
        weight: None,
        offset_us: 0,
        ..Default::default()
    });
    assert!(
        validate(&doc_qmin)
            .iter()
            .any(|e| e.contains("MAX_SAFE_INTEGER"))
    );

    let mut doc_atus_min = base.clone();
    if let TimelineElement::PulseEpoch(ref mut ep) = doc_atus_min.base_timeline[0] {
        ep.keyframes[0].at_us = ExactUs::from_int(i64::MIN);
    }
    assert!(
        validate(&doc_atus_min)
            .iter()
            .any(|e| e.contains("MAX_SAFE_INTEGER"))
    );

    // AP03d: shift_ir(i64::MAX) saturates non-negative and fails validate() cleanly
    let shifted = shift_ir(&base, i64::MAX);
    assert_eq!(shifted.duration_us, i64::MAX);
    assert!(!validate(&shifted).is_empty());
}

#[test]
fn test_w7_f05_ap07b_masked_break_span_under_keep_beats_preserves_continuous_cross_boundary_lead_in()
 {
    let mut motifs = BTreeMap::new();
    motifs.insert(
        "m_ant".into(),
        MotifDef {
            id: "m_ant".into(),
            length_q: qi(4),
            lead_in_q: q(-1, 2),
            events: vec![
                MotifEvent {
                    dq: q(-1, 2),
                    salience: Salience::Accent,
                    articulation: Articulation::Anticipate,
                    resolves_dq: Some(qi(0)),
                    weight: None,
                    offset_us: 0,
                },
                MotifEvent {
                    dq: qi(0),
                    salience: Salience::Normal,
                    articulation: Articulation::Rest,
                    resolves_dq: None,
                    weight: None,
                    offset_us: 0,
                },
            ],
        },
    );
    let mut doc = RhythmGrammarV2::new(4_000_000);
    doc.base_timeline = vec![TimelineElement::PulseEpoch(PulseEpoch {
        id: "ep_0".into(),
        range_us: (0, 4_000_000),
        keyframes: vec![
            kf(qi(0), eu(0), InterpMode::Linear, Some(true)),
            kf(qi(8), eu(4_000_000), InterpMode::Linear, None),
        ],
        gauge: EpochGauge::default(),
        end_inclusive: false,
        regime: Regime::Auto,
        junction_from_prev: Junction::SongStart,
    })];
    doc.base_l2 = BaseL2 {
        sources: BTreeMap::new(),
        time_fields: vec![],
        motifs,
        instances: vec![MotifInstance {
            id: "mi_0".into(),
            epoch_id: "ep_0".into(),
            motif_id: "m_ant".into(),
            q_start: qi(0),
            q_end: qi(8),
            layer: VoiceLayer::Pulse,
            q_origin: qi(0),
            ..Default::default()
        }],
        sparse_events: vec![],
    };

    let kept = apply_keep(
        &doc,
        "kp_0_2m",
        (0, 2_000_000),
        &[KeepLayer::Beats],
        KeepStage::HumanAccepted,
    )
    .unwrap();
    let patched = splice_c5_patch(
        &kept,
        (0, 2_000_000),
        C5Patch {
            timeline: vec![TimelineElement::BreakSpan(BreakSpan {
                id: "brk_masked".into(),
                range_us: (0, 2_000_000),
            })],
            l2: None,
        },
    )
    .unwrap();
    let rend = render(&patched).unwrap();
    assert!(rend.break_ranges_us.is_empty());
    let ants: Vec<i64> = rend
        .rhythm_events
        .iter()
        .filter(|e| e.articulation == Articulation::Anticipate)
        .map(|e| e.at_us)
        .collect();
    assert_eq!(ants, vec![1_750_000, 3_750_000]);
}
