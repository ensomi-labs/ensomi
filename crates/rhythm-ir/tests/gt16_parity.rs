// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

//! Full 16-GT (`15` Neon batch GTs + `song8`) lossless migration, metadata, precision, `P8` shift,
//! GT L2 lint, and exact `serde_json` round-trip (`from_wire(to_wire(doc)) == doc`) integration suite.

use ensomi_rhythm_ir::*;
use serde_json::Value;
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

const BATCH_DIR: &str = "/Users/l/ensomi/ensomi-model/artifacts/rhythm-gt-batch-20261214";
const SONG8_META: &str = "/Users/l/ensomi/ensomi-model/artifacts/tempo-walkthrough-rhythm-v2-20261216/.ensomi-tempo/sessions/08-weyheyhey-i-m-your-daddy-extended-edition-blu-d7167c46/meta.json";

struct GtTrack {
    track_id: String,
    doc: Value,
    rendered: Value,
}

fn load_all_16_gts() -> Option<Vec<GtTrack>> {
    let batch_path = Path::new(BATCH_DIR);
    let song8_path = Path::new(SONG8_META);
    if !batch_path.is_dir() || !song8_path.is_file() {
        return None;
    }
    let mut tracks = Vec::with_capacity(16);

    let s8_meta: Value =
        serde_json::from_str(&fs::read_to_string(song8_path).expect("read song8")).unwrap();
    tracks.push(GtTrack {
        track_id: "song8".to_string(),
        doc: s8_meta["seedDoc"].clone(),
        rendered: s8_meta["seedRendered"].clone(),
    });

    let mut entries: Vec<_> = fs::read_dir(batch_path)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.path().is_dir())
        .collect();
    entries.sort_by_key(|e| e.file_name());

    for entry in entries {
        let dir = entry.path();
        let doc_p = dir.join("grammar_doc.json");
        let rend_p = dir.join("rendered_gt.json");
        if doc_p.is_file() && rend_p.is_file() {
            tracks.push(GtTrack {
                track_id: entry.file_name().to_string_lossy().to_string(),
                doc: serde_json::from_str(&fs::read_to_string(&doc_p).unwrap()).unwrap(),
                rendered: serde_json::from_str(&fs::read_to_string(&rend_p).unwrap()).unwrap(),
            });
        }
    }
    Some(tracks)
}

fn scan_wire_bounds(node: &Value, js_unsafe: &mut usize, max_den: &mut u64, ulp_diffs: &mut usize) {
    match node {
        Value::Number(n) => {
            if let Some(i) = n.as_i64()
                && i.abs() > JS_MAX_SAFE_INT
            {
                *js_unsafe += 1;
            }
        }
        Value::Array(arr) => {
            for x in arr {
                scan_wire_bounds(x, js_unsafe, max_den, ulp_diffs);
            }
        }
        Value::Object(map) => {
            if map.len() == 2
                && let (Some(n), Some(d)) = (
                    map.get("num").and_then(Value::as_i64),
                    map.get("den").and_then(Value::as_u64),
                )
            {
                *max_den = (*max_den).max(d);
                let exact = Frac128::new(i128::from(n), i128::from(d)).to_f64();
                let direct = (n as f64) / (d as f64);
                if exact.to_bits() != direct.to_bits() {
                    *ulp_diffs += 1;
                }
            }
            for v in map.values() {
                scan_wire_bounds(v, js_unsafe, max_den, ulp_diffs);
            }
        }
        _ => {}
    }
}

#[test]
fn test_all_16_real_gts_v1_to_v2_lossless_parity_wire_identity_and_lint() {
    let Some(tracks) = load_all_16_gts() else {
        eprintln!("Skipping 16-GT integration test (GT artifact paths absent)");
        return;
    };
    assert_eq!(tracks.len(), 16);

    let mut total_beats = 0usize;
    let mut total_unique_micro = 0usize;
    let mut total_raw_active_micro = 0usize;
    let mut total_buge_fixes = 0usize;
    let mut total_b01_flam_fixes = 0usize;
    let mut overstamped_tracks = Vec::new();
    let mut pickup_flagged_tracks = Vec::new();

    let b01_flam_ghosts: BTreeSet<i64> = [37_580_273, 70_307_545, 81_216_636].into_iter().collect();

    for tr in &tracks {
        let tid = &tr.track_id;
        let v2_doc = migrate_v1_value_to_v2(&tr.doc, true)
            .unwrap_or_else(|e| panic!("{tid} migration failed: {e}"));
        let errs = validate(&v2_doc);
        assert!(errs.is_empty(), "{tid} validation errors: {errs:?}");

        // Exact wire round-trip identity (`R03`) + JS/i64/f64 precision bounds (`P14` / `S03a`)
        let wire_json = serde_json::to_string(&v2_doc).unwrap();
        let wire_val: Value = serde_json::from_str(&wire_json).unwrap();
        let mut js_unsafe = 0usize;
        let mut max_den = 0u64;
        let mut ulp_diffs = 0usize;
        scan_wire_bounds(&wire_val, &mut js_unsafe, &mut max_den, &mut ulp_diffs);
        assert_eq!(js_unsafe, 0, "{tid} had JS unsafe ints");
        assert!(max_den <= u64::from(MAX_EXACT_US_DEN));
        assert_eq!(ulp_diffs, 0, "{tid} had f64 ULP diffs");

        let v2_rt: RhythmGrammarV2 = serde_json::from_str(&wire_json).unwrap();
        assert_eq!(v2_rt, v2_doc, "{tid} failed exact round-trip doc equality");

        let v2_rend = render(&v2_doc).unwrap();
        let v2_rend_rt = render(&v2_rt).unwrap();
        assert_eq!(v2_rend_rt, v2_rend, "{tid} round-trip render mismatch");

        let v1_beats = tr.rendered["beats"].as_array().unwrap();
        assert_eq!(v2_rend.beats.len(), v1_beats.len(), "{tid} beat count diff");
        for (b1, b2) in v1_beats.iter().zip(v2_rend.beats.iter()) {
            assert_eq!(b2.at_us, b1["atUs"].as_i64().unwrap(), "{tid} beat atUs");
            assert_eq!(
                b2.downbeat,
                b1.get("downbeat").and_then(Value::as_bool),
                "{tid} downbeat"
            );
            let exp_real = if b1.get("realization").and_then(Value::as_str) == Some("virtual") {
                Realization::Virtual
            } else {
                Realization::Anchored
            };
            assert_eq!(b2.realization, exp_real, "{tid} realization");
            assert_eq!(
                b2.hold_us,
                b1.get("holdUs").and_then(Value::as_i64).unwrap_or(0),
                "{tid} holdUs"
            );
            let exp_pa = b1.get("pAnchored").and_then(Value::as_f64).unwrap_or(1.0);
            assert!(
                (b2.p_anchored - exp_pa).abs() < 1e-9,
                "{tid} pAnchored mismatch"
            );
            let exp_dom = b1
                .get("dominantChannel")
                .and_then(Value::as_str)
                .unwrap_or("transient_sharp");
            assert_eq!(
                b2.dominant_channel, exp_dom,
                "{tid} dominantChannel clobbered"
            );
        }
        total_beats += v2_rend.beats.len();

        let active_v2: Vec<_> = v2_rend
            .rhythm_events
            .iter()
            .filter(|e| !matches!(e.articulation, Articulation::Rest | Articulation::Mute))
            .collect();
        total_raw_active_micro += active_v2.len();

        let v1_mt_set: BTreeSet<i64> = tr.rendered["microEvents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["atUs"].as_i64().unwrap())
            .collect();
        let v2_mt: Vec<i64> = active_v2
            .iter()
            .map(|e| e.at_us)
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();

        let v1_mt_clean: Vec<i64> = if tid == "b01" {
            assert!(b01_flam_ghosts.is_subset(&v1_mt_set));
            total_b01_flam_fixes += b01_flam_ghosts.len();
            v1_mt_set
                .into_iter()
                .filter(|t| !b01_flam_ghosts.contains(t))
                .collect()
        } else {
            v1_mt_set.into_iter().collect()
        };

        assert_eq!(v2_mt.len(), v1_mt_clean.len(), "{tid} unique micro count");
        let max_diff = v1_mt_clean
            .iter()
            .zip(v2_mt.iter())
            .map(|(a, b)| (a - b).abs())
            .max()
            .unwrap_or(0);
        assert!(max_diff <= 1, "{tid} micro diff > 1 us: {max_diff}");
        total_unique_micro += v2_mt.len();
        total_buge_fixes += v1_mt_clean
            .iter()
            .zip(v2_mt.iter())
            .filter(|(a, b)| (*a - *b).abs() == 1)
            .count();

        let inv = check_invariants(&v2_doc, &v2_doc, Some(17_321));
        assert!(inv.ok, "{tid} P8 shift failed: {:?}", inv.violations);

        let lint_warnings = lint_gt_l2(&v2_doc);
        if lint_warnings.iter().any(|w| w.contains("over-stamping")) {
            overstamped_tracks.push(tid.clone());
        }
        if lint_warnings
            .iter()
            .any(|w| w.contains("Pre-beat ghost pickup"))
        {
            pickup_flagged_tracks.push(tid.clone());
        }
    }

    assert_eq!(total_beats, 5_774);
    assert_eq!(total_raw_active_micro, 11_349);
    assert_eq!(total_unique_micro, 10_981);
    assert_eq!(total_b01_flam_fixes, 3);
    assert_eq!(total_buge_fixes, 26);
    assert_eq!(overstamped_tracks.len(), 6);
    assert_eq!(pickup_flagged_tracks.len(), 5);
}
