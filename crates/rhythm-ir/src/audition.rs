// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

//! Deterministic multi-timbre `P6` audition click projection (`+-2.0 ms` coincidence dedup,
//! audible on-beat `"pulse"` salience) and non-shadowing UI visual tier classification.

use crate::types::{
    Articulation, AuditionClick, BadgeKind, CLICK_COINCIDENCE_US, ClickMode, L2Badge, Realization,
    RenderedBeat, RenderedGrammarV2, Salience, VoiceLayer,
};
use std::collections::BTreeMap;

fn round3(x: f64) -> f64 {
    (x * 1000.0).round_ties_even() / 1000.0
}

pub fn classify_visual_tier(b: &L2Badge) -> &'static str {
    if b.has_tuplet {
        return "tuplet";
    }
    if let Some(sr) = b.swing_ratio
        && (sr - 0.5).abs() > 0.01
    {
        return "swing";
    }
    if b.kind == BadgeKind::Motif {
        return if b.layer == Some(VoiceLayer::Accent) {
            "motif_accent"
        } else {
            "motif"
        };
    }
    if b.divisions
        .iter()
        .any(|&d| (d >= 5 && d % 2 == 1 && d % 3 != 0) || d == 10 || d == 14)
    {
        return "odd_tuplet";
    }
    if b.divisions.iter().any(|&d| d >= 6 && d % 3 == 0) {
        return "triplet_fine";
    }
    if b.divisions.iter().any(|&d| d >= 8) {
        return "fine";
    }
    if b.divisions.contains(&3) {
        "triplet"
    } else {
        "quarter"
    }
}

fn nearest_in(sorted_ts: &[i64], target: i64) -> Option<i64> {
    if sorted_ts.is_empty() {
        return None;
    }
    let idx = sorted_ts.partition_point(|&x| x < target);
    let mut best_t = None;
    let mut best_d = (CLICK_COINCIDENCE_US as u128) + 1;
    for j in [idx.wrapping_sub(1), idx] {
        if j < sorted_ts.len() {
            let d = i128::from(sorted_ts[j]).abs_diff(i128::from(target));
            if d < best_d {
                best_d = d;
                best_t = Some(sorted_ts[j]);
            }
        }
    }
    best_t
}

pub fn project_audition_clicks(
    rendered: &RenderedGrammarV2,
    click_mode: ClickMode,
) -> Vec<AuditionClick> {
    let mut clicks: BTreeMap<i64, AuditionClick> = BTreeMap::new();
    let mut beat_at: BTreeMap<i64, &RenderedBeat> = BTreeMap::new();
    for b in &rendered.beats {
        beat_at.insert(b.at_us, b);
        let (timbre, gain) = if b.downbeat == Some(true) {
            if b.realization == Realization::Virtual {
                ("virtual_downbeat", 0.58)
            } else {
                ("downbeat", 1.0)
            }
        } else if b.realization == Realization::Virtual {
            ("virtual", 0.52)
        } else {
            ("beat", 0.90)
        };
        clicks.insert(
            b.at_us,
            AuditionClick {
                at_us: b.at_us,
                sample: b.sample,
                timbre: timbre.to_string(),
                gain,
            },
        );
    }
    let beat_ts: Vec<i64> = beat_at.keys().copied().collect();

    if click_mode == ClickMode::BeatsSub {
        let mut offbeat_ts: Vec<i64> = Vec::new();
        for ev in &rendered.rhythm_events {
            if matches!(ev.articulation, Articulation::Rest | Articulation::Mute) {
                continue;
            }
            let g = round3(ev.weight.clamp(0.35, 1.25));
            let timbre = if ev.kind == "rhythm" {
                if ev.articulation == Articulation::Anticipate && ev.salience == Salience::Accent {
                    "accent_anticipate"
                } else if ev.salience == Salience::Accent {
                    "accent"
                } else if ev.salience == Salience::Ghost {
                    "rhythm_ghost"
                } else {
                    "rhythm_normal"
                }
            } else if ev.kind.starts_with("tuplet_") {
                if ev.division.is_some_and(|d| d > 0 && d % 3 != 0) {
                    "sub_odd_tuplet"
                } else {
                    "sub_triplet"
                }
            } else if ev
                .division
                .is_some_and(|d| d >= 5 && d % 2 == 1 && d % 3 != 0)
            {
                "sub_odd_tuplet"
            } else if ev.division.is_some_and(|d| d >= 6 && d % 3 == 0) {
                "sub_triplet_fine"
            } else if ev.division.is_some_and(|d| d >= 8) {
                "sub_fine"
            } else if ev.division == Some(3) {
                "sub_triplet"
            } else if ev.division == Some(4) {
                "sub_quarter"
            } else {
                "sub_half"
            };

            if let Some(near_b) = nearest_in(&beat_ts, ev.at_us) {
                let ba = beat_at[&near_b];
                let ex = clicks[&near_b].clone();
                if ba.realization == Realization::Virtual && ev.salience == Salience::Accent {
                    clicks.insert(
                        near_b,
                        AuditionClick {
                            at_us: near_b,
                            sample: ba.sample,
                            timbre: timbre.to_string(),
                            gain: g,
                        },
                    );
                } else if ba.downbeat != Some(true) && ba.realization == Realization::Anchored {
                    if ev.salience == Salience::Accent
                        && matches!(ev.layer, VoiceLayer::Accent | VoiceLayer::Pulse)
                    {
                        let new_g = if ex.timbre == "accent" {
                            ex.gain.max(g)
                        } else {
                            g
                        };
                        clicks.insert(
                            near_b,
                            AuditionClick {
                                at_us: near_b,
                                sample: ba.sample,
                                timbre: "accent".to_string(),
                                gain: new_g,
                            },
                        );
                    } else if ev.layer == VoiceLayer::Pulse
                        && ev.salience == Salience::Ghost
                        && ex.timbre == "beat"
                    {
                        clicks.insert(
                            near_b,
                            AuditionClick {
                                at_us: near_b,
                                sample: ba.sample,
                                timbre: "beat".to_string(),
                                gain: round3(ev.weight.clamp(0.35, 0.60)),
                            },
                        );
                    }
                }
                continue;
            }

            if let Some(near_o) = nearest_in(&offbeat_ts, ev.at_us) {
                let ex = clicks[&near_o].clone();
                if g > ex.gain {
                    clicks.insert(
                        near_o,
                        AuditionClick {
                            at_us: near_o,
                            sample: ex.sample,
                            timbre: timbre.to_string(),
                            gain: g,
                        },
                    );
                }
            } else {
                clicks.insert(
                    ev.at_us,
                    AuditionClick {
                        at_us: ev.at_us,
                        sample: ev.sample,
                        timbre: timbre.to_string(),
                        gain: g,
                    },
                );
                let pos = offbeat_ts.partition_point(|&x| x < ev.at_us);
                offbeat_ts.insert(pos, ev.at_us);
            }
        }
    }

    clicks.into_values().collect()
}
