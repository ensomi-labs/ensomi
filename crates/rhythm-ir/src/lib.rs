// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

#![forbid(unsafe_code)]

//! Pure deterministic Rust single-kernel engine for `rhythm-grammar-ir.v2` (Spec Revision 2).

pub mod audition;
pub mod curve;
pub mod derive;
pub mod migrate;
pub mod overlay;
pub mod rational;
pub mod render;
pub mod sha256;
pub mod types;
pub mod validate;

pub use audition::{classify_visual_tier, project_audition_clicks};
pub use curve::{
    active_epoch_q_bounds, active_swing, build_swing_index, compute_epoch_segments,
    effective_swing, eval_epoch_segs_us, eval_segment_us, exact_hermite_deriv_bounds, pchip_slopes,
    swing_warp_frac, time_to_q_bounds_on_segs,
};
pub use derive::{canonicalize_l2, derive_composite_grooves, derive_variation_graph, validate_cnf};
pub use migrate::{migrate_v1_to_v2, migrate_v1_value_to_v2};
pub use overlay::{
    apply_keep_unchecked, relabel_sound_id, reopen_keep, seed_base_from_keep, shift_ir,
    splice_c5_patch_unchecked,
};
pub use rational::{
    DEFAULT_SR, ExactUs, Frac128, JS_MAX_SAFE_INT, MAX_EXACT_US_DEN, MAX_Q_DEN, Rational,
    floor_half_up_f64, us_to_sample,
};
pub use render::render_unchecked;
pub use sha256::{sha256, sha256_hex16};
pub use types::*;
pub use validate::{
    canonical_signature, check_invariants, lint_gt_l2, validate, validate_and_render,
};

/// Validates `doc` and renders `RenderedGrammarV2` in a single pass. Returns validation errors if invalid.
pub fn render(doc: &RhythmGrammarV2) -> Result<RenderedGrammarV2, Vec<String>> {
    validate_and_render(doc)
}

/// Applies a non-destructive `KeepOverlay` snapshot over closed `[lo, hi]` and validates the result.
pub fn apply_keep(
    doc: &RhythmGrammarV2,
    keep_id: &str,
    range_us: (i64, i64),
    layers: &[KeepLayer],
    stage: KeepStage,
) -> Result<RhythmGrammarV2, Vec<String>> {
    let next = apply_keep_unchecked(doc, keep_id, range_us, layers, stage);
    let errs = validate(&next);
    if !errs.is_empty() {
        return Err(errs);
    }
    Ok(next)
}

/// Applies a bounded-scope `C5` patch on `[s_lo, s_hi)` without mutating `overlays`, and validates.
pub fn splice_c5_patch(
    doc: &RhythmGrammarV2,
    scope_us: (i64, i64),
    patch: C5Patch,
) -> Result<RhythmGrammarV2, Vec<String>> {
    let next = splice_c5_patch_unchecked(doc, scope_us, patch);
    let errs = validate(&next);
    if !errs.is_empty() {
        return Err(errs);
    }
    Ok(next)
}
