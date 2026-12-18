// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

//! PyO3 Python extension module `ensomi_rhythm_ir` for `rhythm-grammar-ir.v2`.

use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use rhythm_ir_core::{
    BaseL2, C5Patch, ClickMode, KeepLayer, KeepStage, L2Badge, RenderedGrammarV2, RhythmGrammarV2,
    TimelineElement, apply_keep_unchecked, canonical_signature as core_canonical_signature,
    check_invariants as core_check_invariants, classify_visual_tier as core_classify_visual_tier,
    derive_composite_grooves as core_derive_composite_grooves,
    derive_variation_graph as core_derive_variation_graph, lint_gt_l2 as core_lint_gt_l2,
    migrate_v1_to_v2 as core_migrate_v1_to_v2,
    project_audition_clicks as core_project_audition_clicks,
    relabel_sound_id as core_relabel_sound_id, render as core_render,
    render_unchecked as core_render_unchecked, reopen_keep as core_reopen_keep,
    seed_base_from_keep as core_seed_base_from_keep, shift_ir as core_shift_ir,
    splice_c5_patch_unchecked, validate as core_validate, validate_cnf as core_validate_cnf,
};

fn py_err(msg: impl Into<String>) -> PyErr {
    PyValueError::new_err(msg.into())
}

fn parse_doc(doc_json: &str) -> PyResult<RhythmGrammarV2> {
    serde_json::from_str(doc_json).map_err(|e| py_err(format!("Invalid IR v2 JSON: {e}")))
}

fn parse_layers(layers: Option<Vec<String>>) -> PyResult<Vec<KeepLayer>> {
    let Some(list) = layers else {
        return Ok(vec![KeepLayer::Beats, KeepLayer::Micro]);
    };
    let mut out = Vec::with_capacity(list.len());
    for item in list {
        match item.as_str() {
            "beats" => out.push(KeepLayer::Beats),
            "micro" => out.push(KeepLayer::Micro),
            other => return Err(py_err(format!("Invalid KeepLayer '{other}'"))),
        }
    }
    Ok(out)
}

fn parse_stage(stage: Option<&str>) -> PyResult<KeepStage> {
    match stage {
        None | Some("human_accepted") => Ok(KeepStage::HumanAccepted),
        Some("harness_verified") => Ok(KeepStage::HarnessVerified),
        Some(other) => Err(py_err(format!("Invalid KeepStage '{other}'"))),
    }
}

#[pyfunction]
fn validate(doc_json: &str) -> PyResult<Vec<String>> {
    let doc = parse_doc(doc_json)?;
    Ok(core_validate(&doc))
}

#[pyfunction]
#[pyo3(signature = (doc_json, unchecked = false))]
fn render(doc_json: &str, unchecked: bool) -> PyResult<String> {
    let doc = parse_doc(doc_json)?;
    let rend = if unchecked {
        core_render_unchecked(&doc)
    } else {
        core_render(&doc).map_err(|errs| py_err(errs.join("; ")))?
    };
    serde_json::to_string(&rend).map_err(|e| py_err(e.to_string()))
}

#[pyfunction]
#[pyo3(signature = (doc_json, keep_id, range_us, layers = None, stage = None, validate_after = false))]
fn apply_keep(
    doc_json: &str,
    keep_id: &str,
    range_us: (i64, i64),
    layers: Option<Vec<String>>,
    stage: Option<&str>,
    validate_after: bool,
) -> PyResult<String> {
    let doc = parse_doc(doc_json)?;
    let kl = parse_layers(layers)?;
    let st = parse_stage(stage)?;
    let next = apply_keep_unchecked(&doc, keep_id, range_us, &kl, st);
    if validate_after {
        let errs = core_validate(&next);
        if !errs.is_empty() {
            return Err(py_err(errs.join("; ")));
        }
    }
    serde_json::to_string(&next).map_err(|e| py_err(e.to_string()))
}

#[pyfunction]
#[pyo3(signature = (doc_json, sub_range_us, layers = None))]
fn reopen_keep(
    doc_json: &str,
    sub_range_us: (i64, i64),
    layers: Option<Vec<String>>,
) -> PyResult<String> {
    let doc = parse_doc(doc_json)?;
    let kl = parse_layers(layers)?;
    let next = core_reopen_keep(&doc, sub_range_us, &kl);
    serde_json::to_string(&next).map_err(|e| py_err(e.to_string()))
}

#[pyfunction]
#[pyo3(signature = (doc_json, sub_range_us, layers = None))]
fn seed_base_from_keep(
    doc_json: &str,
    sub_range_us: (i64, i64),
    layers: Option<Vec<String>>,
) -> PyResult<String> {
    let doc = parse_doc(doc_json)?;
    let kl = parse_layers(layers)?;
    let next = core_seed_base_from_keep(&doc, sub_range_us, &kl);
    serde_json::to_string(&next).map_err(|e| py_err(e.to_string()))
}

#[pyfunction]
#[pyo3(signature = (doc_json, scope_us, patch_timeline_json, patch_l2_json = None, validate_after = false))]
fn splice_c5_patch(
    doc_json: &str,
    scope_us: (i64, i64),
    patch_timeline_json: &str,
    patch_l2_json: Option<&str>,
    validate_after: bool,
) -> PyResult<String> {
    let doc = parse_doc(doc_json)?;
    let timeline: Vec<TimelineElement> = serde_json::from_str(patch_timeline_json)
        .map_err(|e| py_err(format!("Invalid patch_timeline JSON: {e}")))?;
    let l2: Option<BaseL2> = patch_l2_json
        .map(|s| serde_json::from_str(s).map_err(|e| py_err(format!("Invalid patch_l2 JSON: {e}"))))
        .transpose()?;
    let next = splice_c5_patch_unchecked(&doc, scope_us, C5Patch { timeline, l2 });
    if validate_after {
        let errs = core_validate(&next);
        if !errs.is_empty() {
            return Err(py_err(errs.join("; ")));
        }
    }
    serde_json::to_string(&next).map_err(|e| py_err(e.to_string()))
}

#[pyfunction]
fn shift_ir(doc_json: &str, delta_us: i64) -> PyResult<String> {
    let doc = parse_doc(doc_json)?;
    let next = core_shift_ir(&doc, delta_us);
    serde_json::to_string(&next).map_err(|e| py_err(e.to_string()))
}

#[pyfunction]
#[pyo3(signature = (before_json, after_json, check_shift_us = Some(17_321)))]
fn check_invariants(
    before_json: &str,
    after_json: &str,
    check_shift_us: Option<i64>,
) -> PyResult<String> {
    let before = parse_doc(before_json)?;
    let after = parse_doc(after_json)?;
    let report = core_check_invariants(&before, &after, check_shift_us);
    serde_json::to_string(&report).map_err(|e| py_err(e.to_string()))
}

#[pyfunction]
#[pyo3(signature = (doc_json, scope_us = None))]
fn canonical_signature(doc_json: &str, scope_us: Option<(i64, i64)>) -> PyResult<String> {
    let doc = parse_doc(doc_json)?;
    Ok(core_canonical_signature(&doc, scope_us))
}

#[pyfunction]
#[pyo3(signature = (rendered_json, mode = "beats_sub"))]
fn project_audition_clicks(rendered_json: &str, mode: &str) -> PyResult<String> {
    let rendered: RenderedGrammarV2 = serde_json::from_str(rendered_json)
        .map_err(|e| py_err(format!("Invalid RenderedGrammarV2 JSON: {e}")))?;
    let cm = match mode {
        "beats_sub" => ClickMode::BeatsSub,
        "beats" => ClickMode::Beats,
        other => return Err(py_err(format!("Invalid click_mode '{other}'"))),
    };
    let clicks = core_project_audition_clicks(&rendered, cm);
    serde_json::to_string(&clicks).map_err(|e| py_err(e.to_string()))
}

#[pyfunction]
fn classify_visual_tier(badge_json: &str) -> PyResult<String> {
    let badge: L2Badge = serde_json::from_str(badge_json)
        .map_err(|e| py_err(format!("Invalid L2Badge JSON: {e}")))?;
    Ok(core_classify_visual_tier(&badge).to_string())
}

#[pyfunction]
fn lint_gt_l2(doc_json: &str) -> PyResult<Vec<String>> {
    let doc = parse_doc(doc_json)?;
    Ok(core_lint_gt_l2(&doc))
}

#[pyfunction]
#[pyo3(signature = (v1_json, factor_motifs = true))]
fn migrate_v1_to_v2(v1_json: &str, factor_motifs: bool) -> PyResult<String> {
    let doc = core_migrate_v1_to_v2(v1_json, factor_motifs).map_err(py_err)?;
    serde_json::to_string(&doc).map_err(|e| py_err(e.to_string()))
}

#[pyfunction]
fn validate_cnf(doc_json: &str) -> PyResult<Vec<String>> {
    Ok(core_validate_cnf(&parse_doc(doc_json)?))
}

#[pyfunction]
fn derive_composite_grooves(doc_json: &str) -> PyResult<String> {
    serde_json::to_string(&core_derive_composite_grooves(&parse_doc(doc_json)?))
        .map_err(|e| py_err(e.to_string()))
}

#[pyfunction]
fn derive_variation_graph(doc_json: &str) -> PyResult<String> {
    serde_json::to_string(&core_derive_variation_graph(&parse_doc(doc_json)?))
        .map_err(|e| py_err(e.to_string()))
}

#[pyfunction]
fn relabel_sound_id(doc_json: &str, from_id: &str, to_id: &str) -> PyResult<String> {
    let next = core_relabel_sound_id(&parse_doc(doc_json)?, from_id, to_id).map_err(py_err)?;
    serde_json::to_string(&next).map_err(|e| py_err(e.to_string()))
}

#[pymodule]
fn ensomi_rhythm_ir(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(validate, m)?)?;
    m.add_function(wrap_pyfunction!(validate_cnf, m)?)?;
    m.add_function(wrap_pyfunction!(render, m)?)?;
    m.add_function(wrap_pyfunction!(apply_keep, m)?)?;
    m.add_function(wrap_pyfunction!(reopen_keep, m)?)?;
    m.add_function(wrap_pyfunction!(seed_base_from_keep, m)?)?;
    m.add_function(wrap_pyfunction!(splice_c5_patch, m)?)?;
    m.add_function(wrap_pyfunction!(shift_ir, m)?)?;
    m.add_function(wrap_pyfunction!(relabel_sound_id, m)?)?;
    m.add_function(wrap_pyfunction!(check_invariants, m)?)?;
    m.add_function(wrap_pyfunction!(canonical_signature, m)?)?;
    m.add_function(wrap_pyfunction!(project_audition_clicks, m)?)?;
    m.add_function(wrap_pyfunction!(classify_visual_tier, m)?)?;
    m.add_function(wrap_pyfunction!(lint_gt_l2, m)?)?;
    m.add_function(wrap_pyfunction!(migrate_v1_to_v2, m)?)?;
    m.add_function(wrap_pyfunction!(derive_composite_grooves, m)?)?;
    m.add_function(wrap_pyfunction!(derive_variation_graph, m)?)?;
    Ok(())
}
