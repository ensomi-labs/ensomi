// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

//! `proptest` randomized property fuzzing (`256` cases per property) verifying:
//! 1. `P8` global shift invariance (`0 µs` drift across arbitrary multi-epoch PCHIP/linear/L2/Keep/C5 docs),
//! 2. `P7` `KeepOverlay` `0 µs` invariance under arbitrary exterior keyframe drags & `C5` bounded-scope patches,
//! 3. `serde_json` wire round-trip bijection `from_wire(to_wire(doc)) == doc` & render idempotence,
//! 4. Bounded rational invariants (`|num| <= 2^53 - 1`, `den <= 100_000` / `10_000`, zero panics).

use ensomi_rhythm_ir::*;
use proptest::prelude::*;
use std::collections::BTreeMap;

fn arb_interp() -> impl Strategy<Value = InterpMode> {
    prop_oneof![Just(InterpMode::Linear), Just(InterpMode::Pchip)]
}

fn arb_salience() -> impl Strategy<Value = Salience> {
    prop_oneof![
        Just(Salience::Accent),
        Just(Salience::Normal),
        Just(Salience::Ghost),
    ]
}

fn arb_layer() -> impl Strategy<Value = VoiceLayer> {
    prop_oneof![
        Just(VoiceLayer::Pulse),
        Just(VoiceLayer::Accent),
        Just(VoiceLayer::Counter),
    ]
}

fn arb_keep_layers() -> impl Strategy<Value = Vec<KeepLayer>> {
    prop_oneof![
        Just(vec![KeepLayer::Beats]),
        Just(vec![KeepLayer::Micro]),
        Just(vec![KeepLayer::Beats, KeepLayer::Micro]),
    ]
}

/// Generates a physically valid multi-epoch `RhythmGrammarV2` document with PCHIP/linear curves,
/// fractional `ExactUs` knots, breaks, standalone beats, swing, tuplets, motifs, sparse overrides,
/// and observation masks.
fn arb_valid_doc() -> impl Strategy<Value = RhythmGrammarV2> {
    (
        prop::collection::vec(
            (350_000i64..700_000i64, -400i64..400i64, arb_interp()),
            3..7,
        ),
        250_000i64..600_000i64,
        prop::collection::vec((360_000i64..680_000i64, arb_interp()), 2..5),
        50i64..68i64,
        2usize..=5usize,
        arb_salience(),
        arb_layer(),
        -15_000i64..15_000i64,
    )
        .prop_map(
            |(ep1_segs, brk_dur, ep2_segs, swing_pct, div, sal, layer, off_us)| {
                let mut cur_t = 100_000i64;
                let mut cur_q = 0i64;
                let mut kfs1 = Vec::with_capacity(ep1_segs.len() + 1);
                for (i, &(period_us, sub_num, interp)) in ep1_segs.iter().enumerate() {
                    let at_us = ExactUs::from_frac_bounded(
                        Frac128::from_int(cur_t) + Frac128::new(i128::from(sub_num), 1_000),
                    )
                    .unwrap();
                    kfs1.push(BeatKeyframe {
                        q_ref: Rational::from_int(cur_q),
                        at_us,
                        hold_us: 0,
                        interp_to_next: interp,
                        downbeat: if i == 0 { Some(true) } else { None },
                    });
                    cur_q += 4;
                    cur_t += 4 * period_us;
                }
                let ep1_end = cur_t;
                kfs1.push(BeatKeyframe {
                    q_ref: Rational::from_int(cur_q),
                    at_us: ExactUs::from_int(ep1_end),
                    hold_us: 0,
                    interp_to_next: InterpMode::Linear,
                    downbeat: None,
                });

                let brk_end = ep1_end + brk_dur;
                let mut cur_t2 = brk_end;
                let mut cur_q2 = 0i64;
                let mut kfs2 = Vec::with_capacity(ep2_segs.len() + 1);
                for (i, &(period_us, interp)) in ep2_segs.iter().enumerate() {
                    kfs2.push(BeatKeyframe {
                        q_ref: Rational::from_int(cur_q2),
                        at_us: ExactUs::from_int(cur_t2),
                        hold_us: 0,
                        interp_to_next: interp,
                        downbeat: if i == 0 { Some(true) } else { None },
                    });
                    cur_q2 += 4;
                    cur_t2 += 4 * period_us;
                }
                let ep2_end = cur_t2;
                kfs2.push(BeatKeyframe {
                    q_ref: Rational::from_int(cur_q2),
                    at_us: ExactUs::from_int(ep2_end),
                    hold_us: 0,
                    interp_to_next: InterpMode::Linear,
                    downbeat: None,
                });

                let sb_us = ep2_end + 300_000;
                let dur = sb_us + 400_000;

                let mut motifs = BTreeMap::new();
                motifs.insert(
                    "m_0".into(),
                    MotifDef {
                        id: "m_0".into(),
                        length_q: Rational::from_int(4),
                        lead_in_q: Rational::ZERO,
                        events: vec![
                            MotifEvent {
                                dq: Rational::from_int(0),
                                salience: Salience::Accent,
                                articulation: Articulation::Hit,
                                resolves_dq: None,
                                weight: Some(1.05),
                                offset_us: 0,
                            },
                            MotifEvent {
                                dq: Rational::new(3, 2).unwrap(),
                                salience: sal,
                                articulation: Articulation::Anticipate,
                                resolves_dq: Some(Rational::from_int(2)),
                                weight: None,
                                offset_us: off_us,
                            },
                            MotifEvent {
                                dq: Rational::from_int(2),
                                salience: Salience::Normal,
                                articulation: Articulation::Rest,
                                resolves_dq: None,
                                weight: None,
                                offset_us: 0,
                            },
                        ],
                    },
                );

                let mut doc = RhythmGrammarV2::new(dur);
                doc.base_timeline = vec![
                    TimelineElement::PulseEpoch(PulseEpoch {
                        id: "ep_1".into(),
                        range_us: (100_000, ep1_end),
                        keyframes: kfs1,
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
                    }),
                    TimelineElement::BreakSpan(BreakSpan {
                        id: "brk_1".into(),
                        range_us: (ep1_end, brk_end),
                    }),
                    TimelineElement::PulseEpoch(PulseEpoch {
                        id: "ep_2".into(),
                        range_us: (brk_end, ep2_end),
                        keyframes: kfs2,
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
                        junction_from_prev: Junction::PostBreak,
                    }),
                    TimelineElement::StandaloneBeat(StandaloneBeat {
                        id: "sb_1".into(),
                        at_us: sb_us,
                        hold_us: 0,
                        downbeat: Some(true),
                    }),
                ];
                doc.base_l2 = BaseL2 {
                    time_fields: vec![
                        TimeFieldSpan {
                            id: "tf_sw".into(),
                            epoch_id: "ep_1".into(),
                            q_start: Rational::from_int(0),
                            q_end: Rational::from_int(cur_q),
                            q_origin: Rational::from_int(0),
                            divisions: vec![div as i64],
                            swing: Some(SwingSpec {
                                grid_div: 1,
                                ratio: Rational::new(swing_pct, 100).unwrap(),
                            }),
                            span_tuplets: vec![],
                        },
                        TimeFieldSpan {
                            id: "tf_tup".into(),
                            epoch_id: "ep_2".into(),
                            q_start: Rational::from_int(0),
                            q_end: Rational::from_int(cur_q2),
                            q_origin: Rational::from_int(0),
                            divisions: vec![],
                            swing: None,
                            span_tuplets: vec![SpanTupletSpec {
                                span_beats: Rational::from_int(4),
                                count: 3,
                                emit_ticks: true,
                            }],
                        },
                    ],
                    motifs,
                    instances: vec![MotifInstance {
                        id: "mi_1".into(),
                        epoch_id: "ep_1".into(),
                        motif_id: "m_0".into(),
                        q_start: Rational::from_int(0),
                        q_end: Rational::from_int(cur_q),
                        layer: VoiceLayer::Pulse,
                        q_origin: Rational::from_int(0),
                    }],
                    sparse_events: vec![SparseRhythmEvent {
                        id: "sp_1".into(),
                        epoch_id: "ep_2".into(),
                        q: Rational::new(3, 2).unwrap(),
                        layer,
                        salience: sal,
                        articulation: Articulation::Hit,
                        resolves_beat_q: None,
                        resolves_epoch_id: None,
                        weight: Some(0.88),
                        offset_us: 0,
                    }],
                };
                doc.observation_masks = vec![BeatObservationMask {
                    epoch_id: "ep_1".into(),
                    q: 1,
                    p_anchored: 0.91,
                    dominant_channel: "low_body".into(),
                }];
                doc
            },
        )
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn prop_p8_global_shift_invariance_with_overlays(
        doc in arb_valid_doc(),
        keep_frac_lo in 0.10f64..0.45f64,
        keep_frac_hi in 0.50f64..0.85f64,
        layers in arb_keep_layers(),
        delta_us in -95_000i64..2_500_000i64,
    ) {
        prop_assert!(validate(&doc).is_empty());
        let lo = ((doc.duration_us as f64) * keep_frac_lo) as i64;
        let hi = ((doc.duration_us as f64) * keep_frac_hi) as i64;
        let kept = apply_keep(&doc, "kp_prop", (lo, hi), &layers, KeepStage::HumanAccepted).unwrap();
        let report = check_invariants(&kept, &kept, Some(delta_us));
        prop_assert!(report.ok, "P8 shift drift: {:?}", report.violations);
    }

    #[test]
    fn prop_p7_keep_zero_us_invariance_under_exterior_drag_and_c5(
        doc in arb_valid_doc(),
        layers in arb_keep_layers(),
        ext_drag_us in -40_000i64..40_000i64,
        c5_beats in 3i64..6i64,
    ) {
        let ep1_end = match &doc.base_timeline[0] {
            TimelineElement::PulseEpoch(ep) => ep.range_us.1,
            _ => unreachable!(),
        };
        let k_lo = 100_000 + (ep1_end - 100_000) / 3;
        let k_hi = 100_000 + 2 * (ep1_end - 100_000) / 3;
        let kept = apply_keep(&doc, "kp_p7", (k_lo, k_hi), &layers, KeepStage::HumanAccepted).unwrap();

        // 1. Exterior keyframe drag at song start (well outside [k_lo, k_hi])
        let mut dragged = kept.clone();
        if let TimelineElement::PulseEpoch(ref mut ep) = dragged.base_timeline[0] {
            let new_t0 = (100_000 + ext_drag_us).max(10_000);
            ep.keyframes[0].at_us = ExactUs::from_int(new_t0);
            ep.range_us.0 = new_t0;
        }
        if validate(&dragged).is_empty() {
            let rep = check_invariants(&kept, &dragged, None);
            prop_assert!(rep.ok, "P7 drag violation: {:?}", rep.violations);
        }

        // 2. Overlapping C5 splice across [k_hi - 200_000, ep1_end)
        let s_lo = (k_hi - 200_000).max(k_lo + 100_000);
        let s_hi = ep1_end;
        if s_hi - s_lo >= c5_beats * 250_000 {
            let patched = splice_c5_patch_unchecked(
                &kept,
                (s_lo, s_hi),
                C5Patch {
                    timeline: vec![TimelineElement::PulseEpoch(PulseEpoch {
                        id: "ep_c5_prop".into(),
                        range_us: (s_lo, s_hi),
                        keyframes: vec![
                            BeatKeyframe {
                                q_ref: Rational::ZERO,
                                at_us: ExactUs::from_int(s_lo),
                                hold_us: 0,
                                interp_to_next: InterpMode::Linear,
                                downbeat: None,
                            },
                            BeatKeyframe {
                                q_ref: Rational::from_int(c5_beats),
                                at_us: ExactUs::from_int(s_hi),
                                hold_us: 0,
                                interp_to_next: InterpMode::Linear,
                                downbeat: None,
                            },
                        ],
                        gauge: EpochGauge::default(),
                        end_inclusive: false,
                        regime: Regime::Auto,
                        junction_from_prev: Junction::Continuous,
                    })],
                    l2: None,
                },
            );
            // Check Keep projection invariance directly even before collision filtering
            let br = render_unchecked(&kept);
            let ar = render_unchecked(&patched);
            if layers.contains(&KeepLayer::Beats) {
                let bb: Vec<_> = br.beats.iter().filter(|b| k_lo <= b.at_us && b.at_us <= k_hi).map(|b| (b.at_us, b.hold_us, b.downbeat)).collect();
                let ab: Vec<_> = ar.beats.iter().filter(|b| k_lo <= b.at_us && b.at_us <= k_hi).map(|b| (b.at_us, b.hold_us, b.downbeat)).collect();
                prop_assert_eq!(bb, ab);
            }
            if layers.contains(&KeepLayer::Micro) {
                let bm: Vec<_> = br.rhythm_events.iter().filter(|e| k_lo <= e.at_us && e.at_us <= k_hi).map(|e| (e.at_us, e.layer, &e.kind, e.salience, e.articulation)).collect();
                let am: Vec<_> = ar.rhythm_events.iter().filter(|e| k_lo <= e.at_us && e.at_us <= k_hi).map(|e| (e.at_us, e.layer, &e.kind, e.salience, e.articulation)).collect();
                prop_assert_eq!(bm, am);
            }
        }
    }

    #[test]
    fn prop_serde_json_roundtrip_identity_and_render_idempotence(
        doc in arb_valid_doc(),
        layers in arb_keep_layers(),
        reopen_hole in any::<bool>(),
    ) {
        let lo = doc.duration_us / 5;
        let hi = 4 * doc.duration_us / 5;
        let mut cur = apply_keep(&doc, "kp_rt", (lo, hi), &layers, KeepStage::HarnessVerified).unwrap();
        if reopen_hole {
            cur = reopen_keep(&cur, (2 * doc.duration_us / 5, 3 * doc.duration_us / 5), &layers);
        }
        let json1 = serde_json::to_string(&cur).unwrap();
        let decoded: RhythmGrammarV2 = serde_json::from_str(&json1).unwrap();
        prop_assert_eq!(&decoded, &cur, "R03 exact struct round-trip mismatch");
        let json2 = serde_json::to_string(&decoded).unwrap();
        prop_assert_eq!(json2, json1, "Canonical wire JSON idempotence mismatch");
        prop_assert_eq!(render(&decoded).unwrap(), render(&cur).unwrap());
    }

    #[test]
    fn prop_bounded_rational_invariants_and_zero_panics(
        n1 in -1_000_000_000i64..1_000_000_000i64,
        d1 in 1i64..2_000_000i64,
        n2 in -1_000_000i64..1_000_000i64,
        d2 in 1i64..50_000i64,
        f_val in -1.0e9f64..1.0e9f64,
    ) {
        let eu1 = ExactUs::new(n1, d1).unwrap();
        prop_assert!(eu1.den() >= 1 && eu1.den() <= MAX_EXACT_US_DEN);
        prop_assert!(eu1.num().abs() <= JS_MAX_SAFE_INT);

        let q1 = Rational::new(n2, d2).unwrap();
        prop_assert!(q1.den() >= 1 && q1.den() <= MAX_Q_DEN);
        prop_assert!(q1.num().abs() <= JS_MAX_SAFE_INT);

        let eu_f = ExactUs::from_f64_bounded(f_val).unwrap();
        prop_assert!(eu_f.den() >= 1 && eu_f.den() <= MAX_EXACT_US_DEN);
        prop_assert!(eu_f.num().abs() <= JS_MAX_SAFE_INT);
        prop_assert!((eu_f.to_f64() - f_val).abs() <= 1e-4);

        let sum = eu1.to_frac128() + q1.to_frac128();
        let prod = eu1.to_frac128() * q1.to_frac128();
        let _ = sum.floor_half_up();
        let _ = prod.floor_half_up();
    }
}
