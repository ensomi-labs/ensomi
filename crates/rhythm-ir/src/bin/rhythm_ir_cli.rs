// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

#![forbid(unsafe_code)]

//! Lightweight JSON CLI for `ensomi-rhythm-ir` (`validate`, `render`, `migrate`, `signature`, `lint`, `clicks`, `bench`).

use ensomi_rhythm_ir::{
    BeatKeyframe, C5Patch, ClickMode, EpochGauge, ExactUs, InterpMode, Junction, KeepLayer,
    KeepStage, PulseEpoch, Rational, Regime, RhythmGrammarV2, TimelineElement, apply_keep,
    apply_keep_unchecked, canonical_signature, check_invariants, lint_gt_l2, migrate_v1_to_v2,
    project_audition_clicks, render, render_unchecked, reopen_keep, shift_ir, splice_c5_patch,
    splice_c5_patch_unchecked, validate,
};
use serde::Serialize;
use std::env;
use std::fs;
use std::hint::black_box;
use std::io::{self, Read};
use std::process;
use std::time::Instant;

fn read_input(path: Option<&str>) -> Result<String, String> {
    match path {
        Some("-") | None => {
            let mut buf = String::new();
            io::stdin()
                .read_to_string(&mut buf)
                .map_err(|e| e.to_string())?;
            Ok(buf)
        }
        Some(p) => fs::read_to_string(p).map_err(|e| format!("Failed to read '{p}': {e}")),
    }
}

fn measure_ms<F: FnMut()>(warmup: usize, iters: usize, mut f: F) -> f64 {
    for _ in 0..warmup {
        f();
    }
    let t0 = Instant::now();
    for _ in 0..iters {
        f();
    }
    (t0.elapsed().as_secs_f64() * 1000.0) / (iters as f64)
}

fn run_bench(input: &str, iters: usize) -> Result<String, String> {
    #[derive(Serialize)]
    struct NativeBenchReport {
        iterations: usize,
        track_count: usize,
        in_memory_render_16_gts_ms: f64,
        in_memory_validate_16_gts_ms: f64,
        in_memory_validate_and_render_16_gts_ms: f64,
        in_memory_shift_16_gts_ms: f64,
        in_memory_keep_reopen_c5_shift_16_gts_ms: f64,
        in_memory_keep_inv_shift_render_3step_validated_16_gts_ms: f64,
        in_memory_keep_reopen_c5_shift_5step_validated_16_gts_ms: f64,
        json_wire_render_16_gts_ms: f64,
        json_wire_validate_16_gts_ms: f64,
        json_wire_validate_and_render_16_gts_ms: f64,
        json_wire_keep_reopen_c5_shift_16_gts_ms: f64,
        json_wire_keep_inv_shift_render_3step_validated_16_gts_ms: f64,
        json_wire_keep_reopen_c5_shift_5step_validated_16_gts_ms: f64,
    }

    let raw_jsons: Vec<String> =
        serde_json::from_str(input).map_err(|e| format!("Expected JSON string[]: {e}"))?;
    let docs: Vec<RhythmGrammarV2> = raw_jsons
        .iter()
        .map(|s| serde_json::from_str(s).map_err(|e| e.to_string()))
        .collect::<Result<_, _>>()?;

    type BenchPatchSpec = ((i64, i64), (i64, i64), C5Patch);
    let patches: Vec<BenchPatchSpec> = docs
        .iter()
        .map(|d| {
            let rend = render_unchecked(d);
            let nb = rend.beats.len();
            let i_k_lo = nb / 4;
            let i_k_hi = (3 * nb) / 4;
            let i_h_lo = (45 * nb) / 100;
            let i_h_hi = (55 * nb) / 100;
            let k_lo = rend.beats[i_k_lo].at_us;
            let k_hi = rend.beats[i_k_hi].at_us;
            let h_lo = rend.beats[i_h_lo].at_us;
            let h_hi = rend.beats[i_h_hi].at_us;
            let n_beats = ((i_h_hi - i_h_lo) as i64).max(2);
            let patch = C5Patch {
                timeline: vec![TimelineElement::PulseEpoch(PulseEpoch {
                    id: "ep_bench_c5".to_string(),
                    range_us: (h_lo, h_hi),
                    keyframes: vec![
                        BeatKeyframe {
                            q_ref: Rational::ZERO,
                            at_us: ExactUs::from_int(h_lo),
                            hold_us: 0,
                            interp_to_next: InterpMode::Linear,
                            downbeat: Some(true),
                        },
                        BeatKeyframe {
                            q_ref: Rational::from_int(n_beats),
                            at_us: ExactUs::from_int(h_hi),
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
            };
            ((k_lo, k_hi), (h_lo, h_hi), patch)
        })
        .collect();

    // Sanity-check once that every patched torture document passes full validation cleanly
    let layers = [KeepLayer::Beats, KeepLayer::Micro];
    for (idx, (d, (k_rng, h_rng, patch))) in docs.iter().zip(patches.iter()).enumerate() {
        let k = apply_keep_unchecked(d, "kp_b", *k_rng, &layers, KeepStage::HumanAccepted);
        let r = reopen_keep(&k, (h_rng.0, h_rng.1 - 1), &layers);
        let c = splice_c5_patch_unchecked(&r, *h_rng, patch.clone());
        let errs = validate(&c);
        if !errs.is_empty() {
            return Err(format!(
                "Bench torture doc {idx} failed validation: {}",
                errs.join("; ")
            ));
        }
    }

    let patch_jsons: Vec<String> = patches
        .iter()
        .map(|(_, _, p)| serde_json::to_string(p).unwrap())
        .collect();

    let warmup = 3;

    let in_memory_render_16_gts_ms = measure_ms(warmup, iters, || {
        for d in &docs {
            black_box(render_unchecked(black_box(d)));
        }
    });

    let in_memory_validate_16_gts_ms = measure_ms(warmup, iters, || {
        for d in &docs {
            black_box(validate(black_box(d)));
        }
    });

    let in_memory_validate_and_render_16_gts_ms = measure_ms(warmup, iters, || {
        for d in &docs {
            black_box(render(black_box(d)).unwrap());
        }
    });

    let in_memory_shift_16_gts_ms = measure_ms(warmup, iters, || {
        for d in &docs {
            black_box(shift_ir(black_box(d), 17_321));
        }
    });

    let in_memory_keep_reopen_c5_shift_16_gts_ms = measure_ms(warmup, iters, || {
        for (d, (k_rng, h_rng, patch)) in docs.iter().zip(patches.iter()) {
            let k = apply_keep_unchecked(d, "kp_b", *k_rng, &layers, KeepStage::HumanAccepted);
            let r = reopen_keep(&k, (h_rng.0, h_rng.1 - 1), &layers);
            let c = splice_c5_patch_unchecked(&r, *h_rng, patch.clone());
            let s = shift_ir(&c, 17_321);
            black_box(render_unchecked(&s));
        }
    });

    let in_memory_keep_inv_shift_render_3step_validated_16_gts_ms =
        measure_ms(warmup, iters, || {
            for (d, (k_rng, _, _)) in docs.iter().zip(patches.iter()) {
                let k = apply_keep(d, "kp_b", *k_rng, &layers, KeepStage::HumanAccepted).unwrap();
                let inv = check_invariants(d, &k, None);
                assert!(inv.ok);
                let s = shift_ir(&k, 17_321);
                black_box(render(&s).unwrap());
            }
        });

    let in_memory_keep_reopen_c5_shift_5step_validated_16_gts_ms =
        measure_ms(warmup, iters, || {
            for (d, (k_rng, h_rng, patch)) in docs.iter().zip(patches.iter()) {
                let k = apply_keep(d, "kp_b", *k_rng, &layers, KeepStage::HumanAccepted).unwrap();
                let inv_k = check_invariants(d, &k, None);
                assert!(inv_k.ok);
                let r = reopen_keep(&k, (h_rng.0, h_rng.1 - 1), &layers);
                let c = splice_c5_patch(&r, *h_rng, patch.clone()).unwrap();
                let inv_c = check_invariants(&r, &c, None);
                assert!(inv_c.ok);
                let s = shift_ir(&c, 17_321);
                black_box(render(&s).unwrap());
            }
        });

    let json_wire_render_16_gts_ms = measure_ms(warmup, iters, || {
        for s in &raw_jsons {
            let d: RhythmGrammarV2 = serde_json::from_str(black_box(s)).unwrap();
            let r = render_unchecked(&d);
            black_box(serde_json::to_string(&r).unwrap());
        }
    });

    let json_wire_validate_16_gts_ms = measure_ms(warmup, iters, || {
        for s in &raw_jsons {
            let d: RhythmGrammarV2 = serde_json::from_str(black_box(s)).unwrap();
            let errs = validate(&d);
            black_box(serde_json::to_string(&errs).unwrap());
        }
    });

    let json_wire_validate_and_render_16_gts_ms = measure_ms(warmup, iters, || {
        for s in &raw_jsons {
            let d: RhythmGrammarV2 = serde_json::from_str(black_box(s)).unwrap();
            let r = render(&d).unwrap();
            black_box(serde_json::to_string(&r).unwrap());
        }
    });

    let json_wire_keep_reopen_c5_shift_16_gts_ms = measure_ms(warmup, iters, || {
        for ((s, (k_rng, h_rng, _)), pj) in
            raw_jsons.iter().zip(patches.iter()).zip(patch_jsons.iter())
        {
            let d: RhythmGrammarV2 = serde_json::from_str(black_box(s)).unwrap();
            let k = apply_keep_unchecked(&d, "kp_b", *k_rng, &layers, KeepStage::HumanAccepted);
            let r = reopen_keep(&k, (h_rng.0, h_rng.1 - 1), &layers);
            let p: C5Patch = serde_json::from_str(pj).unwrap();
            let c = splice_c5_patch_unchecked(&r, *h_rng, p);
            let sh = shift_ir(&c, 17_321);
            let rend = render_unchecked(&sh);
            black_box(serde_json::to_string(&rend).unwrap());
        }
    });

    let json_wire_keep_inv_shift_render_3step_validated_16_gts_ms =
        measure_ms(warmup, iters, || {
            for (s, (k_rng, _, _)) in raw_jsons.iter().zip(patches.iter()) {
                let d: RhythmGrammarV2 = serde_json::from_str(black_box(s)).unwrap();
                let k = apply_keep(&d, "kp_b", *k_rng, &layers, KeepStage::HumanAccepted).unwrap();
                let inv = check_invariants(&d, &k, None);
                assert!(inv.ok);
                let sh = shift_ir(&k, 17_321);
                let rend = render(&sh).unwrap();
                black_box(serde_json::to_string(&rend).unwrap());
            }
        });

    let json_wire_keep_reopen_c5_shift_5step_validated_16_gts_ms =
        measure_ms(warmup, iters, || {
            for ((s, (k_rng, h_rng, _)), pj) in
                raw_jsons.iter().zip(patches.iter()).zip(patch_jsons.iter())
            {
                let d: RhythmGrammarV2 = serde_json::from_str(black_box(s)).unwrap();
                let k = apply_keep(&d, "kp_b", *k_rng, &layers, KeepStage::HumanAccepted).unwrap();
                let inv_k = check_invariants(&d, &k, None);
                assert!(inv_k.ok);
                let r = reopen_keep(&k, (h_rng.0, h_rng.1 - 1), &layers);
                let p: C5Patch = serde_json::from_str(pj).unwrap();
                let c = splice_c5_patch(&r, *h_rng, p).unwrap();
                let inv_c = check_invariants(&r, &c, None);
                assert!(inv_c.ok);
                let sh = shift_ir(&c, 17_321);
                let rend = render(&sh).unwrap();
                black_box(serde_json::to_string(&rend).unwrap());
            }
        });

    let report = NativeBenchReport {
        iterations: iters,
        track_count: docs.len(),
        in_memory_render_16_gts_ms,
        in_memory_validate_16_gts_ms,
        in_memory_validate_and_render_16_gts_ms,
        in_memory_shift_16_gts_ms,
        in_memory_keep_reopen_c5_shift_16_gts_ms,
        in_memory_keep_inv_shift_render_3step_validated_16_gts_ms,
        in_memory_keep_reopen_c5_shift_5step_validated_16_gts_ms,
        json_wire_render_16_gts_ms,
        json_wire_validate_16_gts_ms,
        json_wire_validate_and_render_16_gts_ms,
        json_wire_keep_reopen_c5_shift_16_gts_ms,
        json_wire_keep_inv_shift_render_3step_validated_16_gts_ms,
        json_wire_keep_reopen_c5_shift_5step_validated_16_gts_ms,
    };
    serde_json::to_string(&report).map_err(|e| e.to_string())
}

fn run() -> Result<String, String> {
    let args: Vec<String> = env::args().collect();
    let Some(cmd) = args.get(1).map(String::as_str) else {
        return Err(
            "Usage: rhythm-ir-cli <validate|render|migrate|signature|lint|clicks|bench> [input.json]"
                .to_string(),
        );
    };
    let input = read_input(args.get(2).map(String::as_str))?;

    match cmd {
        "validate" => {
            let doc: RhythmGrammarV2 =
                serde_json::from_str(&input).map_err(|e| format!("JSON parse error: {e}"))?;
            let errs = validate(&doc);
            serde_json::to_string(&errs).map_err(|e| e.to_string())
        }
        "render" => {
            let doc: RhythmGrammarV2 =
                serde_json::from_str(&input).map_err(|e| format!("JSON parse error: {e}"))?;
            let rend = render(&doc).map_err(|errs| errs.join("; "))?;
            serde_json::to_string(&rend).map_err(|e| e.to_string())
        }
        "migrate" => {
            let doc = migrate_v1_to_v2(&input, true)?;
            serde_json::to_string(&doc).map_err(|e| e.to_string())
        }
        "signature" => {
            let doc: RhythmGrammarV2 =
                serde_json::from_str(&input).map_err(|e| format!("JSON parse error: {e}"))?;
            Ok(canonical_signature(&doc, None))
        }
        "lint" => {
            let doc: RhythmGrammarV2 =
                serde_json::from_str(&input).map_err(|e| format!("JSON parse error: {e}"))?;
            let warnings = lint_gt_l2(&doc);
            serde_json::to_string(&warnings).map_err(|e| e.to_string())
        }
        "clicks" => {
            let doc: RhythmGrammarV2 =
                serde_json::from_str(&input).map_err(|e| format!("JSON parse error: {e}"))?;
            let rend = render(&doc).map_err(|errs| errs.join("; "))?;
            let clicks = project_audition_clicks(&rend, ClickMode::BeatsSub);
            serde_json::to_string(&clicks).map_err(|e| e.to_string())
        }
        "bench" => {
            let iters = args
                .get(3)
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(20);
            run_bench(&input, iters)
        }
        other => Err(format!("Unknown subcommand '{other}'")),
    }
}

fn main() {
    match run() {
        Ok(out) => println!("{out}"),
        Err(err) => {
            eprintln!("rhythm-ir-cli error: {err}");
            process::exit(1);
        }
    }
}
