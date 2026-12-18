// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

//! WebAssembly JSON wire binding for `ensomi-rhythm-ir` (`rhythm-grammar-ir.v2`).

use ensomi_rhythm_ir::{
    BaseL2, C5Patch, ClickMode, JS_MAX_SAFE_INT, KeepLayer, KeepStage, L2Badge, RenderedGrammarV2,
    RhythmGrammarV2, TimelineElement, apply_keep as core_apply_keep, apply_keep_unchecked,
    canonical_signature as core_canonical_signature, check_invariants as core_check_invariants,
    classify_visual_tier as core_classify_visual_tier,
    derive_composite_grooves as core_derive_composite_grooves,
    derive_variation_graph as core_derive_variation_graph, lint_gt_l2 as core_lint_gt_l2,
    migrate_v1_to_v2 as core_migrate_v1_to_v2,
    project_audition_clicks as core_project_audition_clicks,
    relabel_sound_id as core_relabel_sound_id, render as core_render,
    render_unchecked as core_render_unchecked, reopen_keep as core_reopen_keep,
    seed_base_from_keep as core_seed_base_from_keep, shift_ir as core_shift_ir,
    splice_c5_patch as core_splice_c5_patch, splice_c5_patch_unchecked, validate as core_validate,
    validate_cnf as core_validate_cnf,
};
use wasm_bindgen::prelude::*;

fn err(msg: impl AsRef<str>) -> JsError {
    JsError::new(msg.as_ref())
}

fn to_safe_i64(v: f64, label: &str) -> Result<i64, JsError> {
    if !v.is_finite() || v.fract() != 0.0 || v.abs() > (JS_MAX_SAFE_INT as f64) {
        return Err(err(format!(
            "{label} must be an exact safe integer within +-2^53-1, got {v}"
        )));
    }
    Ok(v as i64)
}

fn parse_doc(doc_json: &str) -> Result<RhythmGrammarV2, JsError> {
    serde_json::from_str(doc_json).map_err(|e| err(format!("Invalid IR v2 JSON: {e}")))
}

fn parse_layers(layers_json: &str) -> Result<Vec<KeepLayer>, JsError> {
    if layers_json.trim().is_empty() {
        return Ok(vec![KeepLayer::Beats, KeepLayer::Micro]);
    }
    serde_json::from_str(layers_json).map_err(|e| err(format!("Invalid KeepLayer[] JSON: {e}")))
}

fn parse_stage(stage: Option<String>) -> Result<KeepStage, JsError> {
    match stage.as_deref() {
        None | Some("human_accepted") => Ok(KeepStage::HumanAccepted),
        Some("harness_verified") => Ok(KeepStage::HarnessVerified),
        Some(other) => Err(err(format!("Invalid KeepStage '{other}'"))),
    }
}

fn parse_click_mode(mode: Option<String>) -> Result<ClickMode, JsError> {
    match mode.as_deref() {
        None | Some("beats_sub") => Ok(ClickMode::BeatsSub),
        Some("beats") => Ok(ClickMode::Beats),
        Some(other) => Err(err(format!("Invalid ClickMode '{other}'"))),
    }
}

#[wasm_bindgen]
pub fn validate(doc_json: &str) -> Result<String, JsError> {
    let doc = parse_doc(doc_json)?;
    let errs = core_validate(&doc);
    serde_json::to_string(&errs).map_err(|e| err(e.to_string()))
}

#[wasm_bindgen]
pub fn render(doc_json: &str) -> Result<String, JsError> {
    let doc = parse_doc(doc_json)?;
    let rend = core_render(&doc).map_err(|errs| err(errs.join("; ")))?;
    serde_json::to_string(&rend).map_err(|e| err(e.to_string()))
}

#[wasm_bindgen(js_name = renderUnchecked)]
pub fn render_unchecked(doc_json: &str) -> Result<String, JsError> {
    let doc = parse_doc(doc_json)?;
    let rend = core_render_unchecked(&doc);
    serde_json::to_string(&rend).map_err(|e| err(e.to_string()))
}

#[wasm_bindgen(js_name = applyKeep)]
pub fn apply_keep(
    doc_json: &str,
    keep_id: &str,
    start_us: f64,
    end_us: f64,
    layers_json: &str,
    stage: Option<String>,
) -> Result<String, JsError> {
    let doc = parse_doc(doc_json)?;
    let lo = to_safe_i64(start_us, "startUs")?;
    let hi = to_safe_i64(end_us, "endUs")?;
    let layers = parse_layers(layers_json)?;
    let st = parse_stage(stage)?;
    let next = core_apply_keep(&doc, keep_id, (lo, hi), &layers, st)
        .map_err(|errs| err(errs.join("; ")))?;
    serde_json::to_string(&next).map_err(|e| err(e.to_string()))
}

#[wasm_bindgen(js_name = applyKeepUnchecked)]
pub fn apply_keep_unchecked_wasm(
    doc_json: &str,
    keep_id: &str,
    start_us: f64,
    end_us: f64,
    layers_json: &str,
    stage: Option<String>,
) -> Result<String, JsError> {
    let doc = parse_doc(doc_json)?;
    let lo = to_safe_i64(start_us, "startUs")?;
    let hi = to_safe_i64(end_us, "endUs")?;
    let layers = parse_layers(layers_json)?;
    let st = parse_stage(stage)?;
    let next = apply_keep_unchecked(&doc, keep_id, (lo, hi), &layers, st);
    serde_json::to_string(&next).map_err(|e| err(e.to_string()))
}

#[wasm_bindgen(js_name = reopenKeep)]
pub fn reopen_keep(
    doc_json: &str,
    start_us: f64,
    end_us: f64,
    layers_json: &str,
) -> Result<String, JsError> {
    let doc = parse_doc(doc_json)?;
    let lo = to_safe_i64(start_us, "startUs")?;
    let hi = to_safe_i64(end_us, "endUs")?;
    let layers = parse_layers(layers_json)?;
    let next = core_reopen_keep(&doc, (lo, hi), &layers);
    serde_json::to_string(&next).map_err(|e| err(e.to_string()))
}

#[wasm_bindgen(js_name = seedBaseFromKeep)]
pub fn seed_base_from_keep(
    doc_json: &str,
    start_us: f64,
    end_us: f64,
    layers_json: &str,
) -> Result<String, JsError> {
    let doc = parse_doc(doc_json)?;
    let lo = to_safe_i64(start_us, "startUs")?;
    let hi = to_safe_i64(end_us, "endUs")?;
    let layers = parse_layers(layers_json)?;
    let next = core_seed_base_from_keep(&doc, (lo, hi), &layers);
    serde_json::to_string(&next).map_err(|e| err(e.to_string()))
}

#[wasm_bindgen(js_name = spliceC5Patch)]
pub fn splice_c5_patch(
    doc_json: &str,
    start_us: f64,
    end_us: f64,
    patch_json: &str,
) -> Result<String, JsError> {
    let doc = parse_doc(doc_json)?;
    let lo = to_safe_i64(start_us, "startUs")?;
    let hi = to_safe_i64(end_us, "endUs")?;
    let patch = parse_c5_patch(patch_json)?;
    let next = core_splice_c5_patch(&doc, (lo, hi), patch).map_err(|errs| err(errs.join("; ")))?;
    serde_json::to_string(&next).map_err(|e| err(e.to_string()))
}

#[wasm_bindgen(js_name = spliceC5PatchUnchecked)]
pub fn splice_c5_patch_unchecked_wasm(
    doc_json: &str,
    start_us: f64,
    end_us: f64,
    patch_json: &str,
) -> Result<String, JsError> {
    let doc = parse_doc(doc_json)?;
    let lo = to_safe_i64(start_us, "startUs")?;
    let hi = to_safe_i64(end_us, "endUs")?;
    let patch = parse_c5_patch(patch_json)?;
    let next = splice_c5_patch_unchecked(&doc, (lo, hi), patch);
    serde_json::to_string(&next).map_err(|e| err(e.to_string()))
}

fn parse_c5_patch(patch_json: &str) -> Result<C5Patch, JsError> {
    if let Ok(p) = serde_json::from_str::<C5Patch>(patch_json) {
        Ok(p)
    } else {
        let tl: Vec<TimelineElement> = serde_json::from_str(patch_json)
            .map_err(|e| err(format!("Invalid C5Patch JSON: {e}")))?;
        Ok(C5Patch {
            timeline: tl,
            l2: None::<BaseL2>,
        })
    }
}

#[wasm_bindgen(js_name = shiftIr)]
pub fn shift_ir(doc_json: &str, delta_us: f64) -> Result<String, JsError> {
    let doc = parse_doc(doc_json)?;
    let delta = to_safe_i64(delta_us, "deltaUs")?;
    let next = core_shift_ir(&doc, delta);
    serde_json::to_string(&next).map_err(|e| err(e.to_string()))
}

#[wasm_bindgen(js_name = checkInvariants)]
pub fn check_invariants(
    before_json: &str,
    after_json: &str,
    shift_us: Option<f64>,
) -> Result<String, JsError> {
    let before = parse_doc(before_json)?;
    let after = parse_doc(after_json)?;
    let shift = shift_us.map(|s| to_safe_i64(s, "shiftUs")).transpose()?;
    let report = core_check_invariants(&before, &after, shift);
    serde_json::to_string(&report).map_err(|e| err(e.to_string()))
}

#[wasm_bindgen(js_name = canonicalSignature)]
pub fn canonical_signature(doc_json: &str, scope_json: Option<String>) -> Result<String, JsError> {
    let doc = parse_doc(doc_json)?;
    let scope = match scope_json {
        Some(ref s) if !s.trim().is_empty() => {
            let pair: (i64, i64) =
                serde_json::from_str(s).map_err(|e| err(format!("Invalid scope JSON: {e}")))?;
            Some(pair)
        }
        _ => None,
    };
    Ok(core_canonical_signature(&doc, scope))
}

#[wasm_bindgen(js_name = projectAuditionClicks)]
pub fn project_audition_clicks(
    rendered_json: &str,
    mode: Option<String>,
) -> Result<String, JsError> {
    let rendered: RenderedGrammarV2 = serde_json::from_str(rendered_json)
        .map_err(|e| err(format!("Invalid RenderedGrammarV2 JSON: {e}")))?;
    let cm = parse_click_mode(mode)?;
    let clicks = core_project_audition_clicks(&rendered, cm);
    serde_json::to_string(&clicks).map_err(|e| err(e.to_string()))
}

#[wasm_bindgen(js_name = classifyVisualTier)]
pub fn classify_visual_tier(badge_json: &str) -> Result<String, JsError> {
    let badge: L2Badge =
        serde_json::from_str(badge_json).map_err(|e| err(format!("Invalid L2Badge JSON: {e}")))?;
    Ok(core_classify_visual_tier(&badge).to_string())
}

#[wasm_bindgen(js_name = lintGtL2)]
pub fn lint_gt_l2(doc_json: &str) -> Result<String, JsError> {
    let doc = parse_doc(doc_json)?;
    let warnings = core_lint_gt_l2(&doc);
    serde_json::to_string(&warnings).map_err(|e| err(e.to_string()))
}

#[wasm_bindgen(js_name = migrateV1ToV2)]
pub fn migrate_v1_to_v2(v1_json: &str, factor_motifs: Option<bool>) -> Result<String, JsError> {
    let doc = core_migrate_v1_to_v2(v1_json, factor_motifs.unwrap_or(true)).map_err(err)?;
    serde_json::to_string(&doc).map_err(|e| err(e.to_string()))
}

#[wasm_bindgen(js_name = validateCnf)]
pub fn validate_cnf(doc_json: &str) -> Result<String, JsError> {
    serde_json::to_string(&core_validate_cnf(&parse_doc(doc_json)?)).map_err(|e| err(e.to_string()))
}

#[wasm_bindgen(js_name = deriveCompositeGrooves)]
pub fn derive_composite_grooves(doc_json: &str) -> Result<String, JsError> {
    serde_json::to_string(&core_derive_composite_grooves(&parse_doc(doc_json)?))
        .map_err(|e| err(e.to_string()))
}

#[wasm_bindgen(js_name = deriveVariationGraph)]
pub fn derive_variation_graph(doc_json: &str) -> Result<String, JsError> {
    serde_json::to_string(&core_derive_variation_graph(&parse_doc(doc_json)?))
        .map_err(|e| err(e.to_string()))
}

#[wasm_bindgen(js_name = relabelSoundId)]
pub fn relabel_sound_id(doc_json: &str, from_id: &str, to_id: &str) -> Result<String, JsError> {
    let next = core_relabel_sound_id(&parse_doc(doc_json)?, from_id, to_id).map_err(err)?;
    serde_json::to_string(&next).map_err(|e| err(e.to_string()))
}
