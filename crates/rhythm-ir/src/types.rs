// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

//! Schema DTOs and exact wire serialization/deserialization for `rhythm-grammar-ir.v2` (Rev 2).
//!
//! Closes Wave 5 Caveat `R03`:
//! - `FrozenCurveSegment.end_inclusive` defaults to `false` (matching `PulseEpoch.end_inclusive`).
//! - `L2Badge.layer` is `Option<VoiceLayer>` (`skip_serializing_if = "Option::is_none"` — never
//!   omits `Some(VoiceLayer::Pulse)`).
//! - `MotifEvent` and `SparseRhythmEvent` omit `salience` only when `salience == Salience::Normal`
//!   (never stripping explicit non-`Normal` salience on `rest`/`mute`), and `TimeFieldSpan` /
//!   `MotifInstance` default `qOrigin = qStart` on deserialization while omitting `qOrigin == qStart`
//!   on wire — guaranteeing exact round-trip identity `from_wire(to_wire(doc)) == doc`.

use crate::rational::{DEFAULT_SR, ExactUs, Rational, us_to_sample};
use serde::ser::SerializeStruct;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::collections::BTreeMap;

pub const IR_V2_VERSION: &str = "rhythm-grammar-ir.v2";
pub const MIN_UNFOLDED_PERIOD_US: i64 = 160_000;
pub const MAX_UNFOLDED_PERIOD_US: i64 = 2_000_000;
pub const MIN_CROSS_KEEP_BEAT_SPACING_US: i64 = 50_000;
pub const MAX_EVENT_OFFSET_US: i64 = 35_000;
pub const CLICK_COINCIDENCE_US: i64 = 2_000;
pub const MAX_L2_DIVISIONS: i64 = 96;

fn default_version() -> String {
    IR_V2_VERSION.to_string()
}

const fn default_sr() -> i64 {
    DEFAULT_SR
}

const fn default_true() -> bool {
    true
}

const fn default_one_i64() -> i64 {
    1
}

const fn default_one_q() -> Rational {
    Rational::ONE
}

fn default_half_q() -> Rational {
    Rational::new_raw(1, 2).expect("1/2 is valid")
}

const fn default_p_anchored() -> f64 {
    1.0
}

const fn default_event_weight() -> f64 {
    0.72
}

fn default_dominant_channel() -> String {
    "transient_sharp".to_string()
}

fn default_cue_role() -> String {
    "transient".to_string()
}

const fn default_unbeat_radius() -> i64 {
    35_000
}

const fn is_false(b: &bool) -> bool {
    !*b
}

const fn is_true(b: &bool) -> bool {
    *b
}

const fn is_zero_i64(v: &i64) -> bool {
    *v == 0
}

fn is_zero_f64(v: &f64) -> bool {
    *v == 0.0 && v.is_sign_positive()
}

fn is_zero_q(v: &Rational) -> bool {
    v.is_zero()
}

fn is_one_q(v: &Rational) -> bool {
    v.is_one()
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default, Serialize, Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum Salience {
    Accent,
    #[default]
    Normal,
    Ghost,
}

impl Salience {
    pub const fn is_normal(&self) -> bool {
        matches!(self, Self::Normal)
    }

    pub const fn priority(self) -> i32 {
        match self {
            Self::Accent => 3,
            Self::Normal => 2,
            Self::Ghost => 1,
        }
    }

    pub const fn default_weight(self) -> f64 {
        match self {
            Self::Accent => 1.0,
            Self::Normal => 0.72,
            Self::Ghost => 0.48,
        }
    }
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default, Serialize, Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum Articulation {
    #[default]
    Hit,
    Anticipate,
    Rest,
    Mute,
}

impl Articulation {
    pub const fn is_hit(&self) -> bool {
        matches!(self, Self::Hit)
    }
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default, Serialize, Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum VoiceLayer {
    #[default]
    Pulse,
    Accent,
    Counter,
}

impl VoiceLayer {
    pub const fn is_pulse(&self) -> bool {
        matches!(self, Self::Pulse)
    }

    pub const fn priority(self) -> i32 {
        match self {
            Self::Accent => 3,
            Self::Pulse => 2,
            Self::Counter => 1,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pulse => "pulse",
            Self::Accent => "accent",
            Self::Counter => "counter",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeepLayer {
    Beats,
    Micro,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeepStage {
    HarnessVerified,
    #[default]
    HumanAccepted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InterpMode {
    #[default]
    Linear,
    Pchip,
}

impl InterpMode {
    pub const fn is_linear(&self) -> bool {
        matches!(self, Self::Linear)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Regime {
    #[default]
    Auto,
    Free,
}

impl Regime {
    pub const fn is_auto(&self) -> bool {
        matches!(self, Self::Auto)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Junction {
    #[default]
    SongStart,
    Continuous,
    PhaseReset,
    PostBreak,
    MetricShift,
}

impl Junction {
    pub const fn is_song_start(&self) -> bool {
        matches!(self, Self::SongStart)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Realization {
    #[default]
    Anchored,
    Virtual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BadgeKind {
    TimeField,
    Motif,
    Sparse,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClickMode {
    Beats,
    #[default]
    BeatsSub,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MeterSpec {
    pub numerator: i64,
    pub denominator: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EpochGauge {
    #[serde(default = "default_one_q", skip_serializing_if = "is_one_q")]
    pub scale: Rational,
    #[serde(default, skip_serializing_if = "is_zero_q")]
    pub phase_offset: Rational,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meter: Option<MeterSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub downbeat_mod_q: Option<i64>,
}

impl Default for EpochGauge {
    fn default() -> Self {
        Self {
            scale: Rational::ONE,
            phase_offset: Rational::ZERO,
            meter: None,
            downbeat_mod_q: None,
        }
    }
}

impl EpochGauge {
    pub fn is_default(&self) -> bool {
        self.scale.is_one()
            && self.phase_offset.is_zero()
            && self.meter.is_none()
            && self.downbeat_mod_q.is_none()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BeatKeyframe {
    pub q_ref: Rational,
    pub at_us: ExactUs,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub hold_us: i64,
    #[serde(default, skip_serializing_if = "InterpMode::is_linear")]
    pub interp_to_next: InterpMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub downbeat: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PulseEpoch {
    pub id: String,
    pub range_us: (i64, i64),
    pub keyframes: Vec<BeatKeyframe>,
    #[serde(default, skip_serializing_if = "EpochGauge::is_default")]
    pub gauge: EpochGauge,
    #[serde(default, skip_serializing_if = "is_false")]
    pub end_inclusive: bool,
    #[serde(default, skip_serializing_if = "Regime::is_auto")]
    pub regime: Regime,
    #[serde(default, skip_serializing_if = "Junction::is_song_start")]
    pub junction_from_prev: Junction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BreakSpan {
    pub id: String,
    pub range_us: (i64, i64),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StandaloneBeat {
    pub id: String,
    pub at_us: i64,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub hold_us: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub downbeat: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum TimelineElement {
    #[serde(rename = "pulse_epoch")]
    PulseEpoch(PulseEpoch),
    #[serde(rename = "break_span")]
    BreakSpan(BreakSpan),
    #[serde(rename = "standalone_beat")]
    StandaloneBeat(StandaloneBeat),
}

impl TimelineElement {
    pub fn id(&self) -> &str {
        match self {
            Self::PulseEpoch(e) => &e.id,
            Self::BreakSpan(b) => &b.id,
            Self::StandaloneBeat(s) => &s.id,
        }
    }

    pub fn sort_start_us(&self) -> i64 {
        match self {
            Self::PulseEpoch(e) => e.range_us.0,
            Self::BreakSpan(b) => b.range_us.0,
            Self::StandaloneBeat(s) => s.at_us,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SwingSpec {
    #[serde(default = "default_one_i64")]
    pub grid_div: i64,
    #[serde(default = "default_half_q")]
    pub ratio: Rational,
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default, Serialize, Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum SwingPolicy {
    #[default]
    Inherit,
    Straight,
    Override(SwingSpec),
}

impl SwingPolicy {
    pub const fn is_inherit(&self) -> bool {
        matches!(self, Self::Inherit)
    }
}

/// Song-local open-vocabulary rhythmic sound class (`D1 = A`: zero hardcoded SoundFont taxonomy).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourcePrototype {
    pub id: String,
    #[serde(default, skip_serializing_if = "VoiceLayer::is_pulse")]
    pub role_layer: VoiceLayer,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub anchor_exemplars_us: Vec<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provenance: Option<String>,
}

impl SourcePrototype {
    pub fn new(id: impl Into<String>, role_layer: VoiceLayer) -> Self {
        Self {
            id: id.into(),
            role_layer,
            ..Self::default()
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SpanTupletSpec {
    pub span_beats: Rational,
    pub count: i64,
    #[serde(default = "default_true", skip_serializing_if = "is_true")]
    pub emit_ticks: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TimeFieldSpan {
    pub id: String,
    pub epoch_id: String,
    pub q_start: Rational,
    pub q_end: Rational,
    pub q_origin: Rational,
    pub divisions: Vec<i64>,
    pub swing: Option<SwingSpec>,
    pub span_tuplets: Vec<SpanTupletSpec>,
}

impl Serialize for TimeFieldSpan {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut count = 4;
        if self.q_origin != self.q_start {
            count += 1;
        }
        if !self.divisions.is_empty() {
            count += 1;
        }
        if self.swing.is_some() {
            count += 1;
        }
        if !self.span_tuplets.is_empty() {
            count += 1;
        }
        let mut st = serializer.serialize_struct("TimeFieldSpan", count)?;
        st.serialize_field("id", &self.id)?;
        st.serialize_field("epochId", &self.epoch_id)?;
        st.serialize_field("qStart", &self.q_start)?;
        st.serialize_field("qEnd", &self.q_end)?;
        if self.q_origin != self.q_start {
            st.serialize_field("qOrigin", &self.q_origin)?;
        }
        if !self.divisions.is_empty() {
            st.serialize_field("divisions", &self.divisions)?;
        }
        if let Some(ref sw) = self.swing {
            st.serialize_field("swing", sw)?;
        }
        if !self.span_tuplets.is_empty() {
            st.serialize_field("spanTuplets", &self.span_tuplets)?;
        }
        st.end()
    }
}

impl<'de> Deserialize<'de> for TimeFieldSpan {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            id: String,
            epoch_id: String,
            q_start: Rational,
            q_end: Rational,
            #[serde(default)]
            q_origin: Option<Rational>,
            #[serde(default)]
            divisions: Vec<i64>,
            #[serde(default)]
            swing: Option<SwingSpec>,
            #[serde(default)]
            span_tuplets: Vec<SpanTupletSpec>,
        }
        let raw = Raw::deserialize(deserializer)?;
        Ok(Self {
            id: raw.id,
            epoch_id: raw.epoch_id,
            q_start: raw.q_start,
            q_end: raw.q_end,
            q_origin: raw.q_origin.unwrap_or(raw.q_start),
            divisions: raw.divisions,
            swing: raw.swing,
            span_tuplets: raw.span_tuplets,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MotifEvent {
    pub dq: Rational,
    #[serde(default, skip_serializing_if = "Salience::is_normal")]
    pub salience: Salience,
    #[serde(default, skip_serializing_if = "Articulation::is_hit")]
    pub articulation: Articulation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolves_dq: Option<Rational>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weight: Option<f64>,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub offset_us: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MotifDef {
    pub id: String,
    pub length_q: Rational,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<MotifEvent>,
    #[serde(default, skip_serializing_if = "is_zero_q")]
    pub lead_in_q: Rational,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct MotifInstance {
    pub id: String,
    pub epoch_id: String,
    pub motif_id: String,
    pub q_start: Rational,
    pub q_end: Rational,
    pub layer: VoiceLayer,
    pub q_origin: Rational,
    pub sound_id: Option<String>,
    pub swing_policy: SwingPolicy,
}

impl Serialize for MotifInstance {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut count = 5;
        if !self.layer.is_pulse() {
            count += 1;
        }
        if self.q_origin != self.q_start {
            count += 1;
        }
        if self.sound_id.is_some() {
            count += 1;
        }
        if !self.swing_policy.is_inherit() {
            count += 1;
        }
        let mut st = serializer.serialize_struct("MotifInstance", count)?;
        st.serialize_field("id", &self.id)?;
        st.serialize_field("epochId", &self.epoch_id)?;
        st.serialize_field("motifId", &self.motif_id)?;
        st.serialize_field("qStart", &self.q_start)?;
        st.serialize_field("qEnd", &self.q_end)?;
        if !self.layer.is_pulse() {
            st.serialize_field("layer", &self.layer)?;
        }
        if self.q_origin != self.q_start {
            st.serialize_field("qOrigin", &self.q_origin)?;
        }
        if let Some(ref sid) = self.sound_id {
            st.serialize_field("soundId", sid)?;
        }
        if !self.swing_policy.is_inherit() {
            st.serialize_field("swingPolicy", &self.swing_policy)?;
        }
        st.end()
    }
}

impl<'de> Deserialize<'de> for MotifInstance {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            id: String,
            epoch_id: String,
            motif_id: String,
            q_start: Rational,
            q_end: Rational,
            #[serde(default)]
            layer: VoiceLayer,
            #[serde(default)]
            q_origin: Option<Rational>,
            #[serde(default)]
            sound_id: Option<String>,
            #[serde(default)]
            swing_policy: SwingPolicy,
        }
        let raw = Raw::deserialize(deserializer)?;
        Ok(Self {
            id: raw.id,
            epoch_id: raw.epoch_id,
            motif_id: raw.motif_id,
            q_start: raw.q_start,
            q_end: raw.q_end,
            layer: raw.layer,
            q_origin: raw.q_origin.unwrap_or(raw.q_start),
            sound_id: raw.sound_id,
            swing_policy: raw.swing_policy,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SparseRhythmEvent {
    pub id: String,
    pub epoch_id: String,
    pub q: Rational,
    #[serde(default, skip_serializing_if = "VoiceLayer::is_pulse")]
    pub layer: VoiceLayer,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sound_id: Option<String>,
    #[serde(default, skip_serializing_if = "SwingPolicy::is_inherit")]
    pub swing_policy: SwingPolicy,
    #[serde(default, skip_serializing_if = "Salience::is_normal")]
    pub salience: Salience,
    #[serde(default, skip_serializing_if = "Articulation::is_hit")]
    pub articulation: Articulation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolves_beat_q: Option<Rational>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolves_epoch_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weight: Option<f64>,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub offset_us: i64,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BaseL2 {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub sources: BTreeMap<String, SourcePrototype>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub time_fields: Vec<TimeFieldSpan>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub motifs: BTreeMap<String, MotifDef>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub instances: Vec<MotifInstance>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sparse_events: Vec<SparseRhythmEvent>,
}

impl BaseL2 {
    pub fn resolve_layer(&self, explicit: VoiceLayer, sound_id: Option<&str>) -> VoiceLayer {
        sound_id
            .and_then(|s| self.sources.get(s))
            .map_or(explicit, |src| src.role_layer)
    }
}

/// Canonical closed integer microsecond interval `[start_us, end_us]` on Z (matches Quint `QSpan`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimeWindow {
    pub start_us: i64,
    pub end_us: i64,
}

impl TimeWindow {
    pub const fn new(start_us: i64, end_us: i64) -> Self {
        Self { start_us, end_us }
    }

    pub const fn is_empty(self) -> bool {
        self.end_us < self.start_us
    }

    pub const fn contains(self, t_us: i64) -> bool {
        self.start_us <= t_us && t_us <= self.end_us
    }

    pub fn subtract(self, sub: Self) -> Vec<Self> {
        if self.is_empty() {
            return Vec::new();
        }
        if sub.is_empty() || sub.end_us < self.start_us || sub.start_us > self.end_us {
            return vec![self];
        }
        let mut out = Vec::with_capacity(2);
        if self.start_us < sub.start_us {
            out.push(Self::new(self.start_us, sub.start_us.saturating_sub(1)));
        }
        if sub.end_us < self.end_us {
            out.push(Self::new(sub.end_us.saturating_add(1), self.end_us));
        }
        out
    }

    pub const fn shifted(self, d: i64) -> Self {
        Self {
            start_us: self.start_us.saturating_add(d),
            end_us: self.end_us.saturating_add(d),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FrozenCurveSegment {
    pub epoch_id: String,
    #[serde(default, skip_serializing_if = "EpochGauge::is_default")]
    pub gauge: EpochGauge,
    pub q_ref0: Rational,
    pub q_ref1: Rational,
    pub at_us0: ExactUs,
    pub at_us1: ExactUs,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub hold_us0: i64,
    #[serde(default, skip_serializing_if = "InterpMode::is_linear")]
    pub interp: InterpMode,
    #[serde(default, skip_serializing_if = "is_zero_f64")]
    pub m0: f64,
    #[serde(default, skip_serializing_if = "is_zero_f64")]
    pub m1: f64,
    #[serde(default)]
    pub clip_range_us: (i64, i64),
    /// R03: Defaults to `false` (matching `PulseEpoch.end_inclusive = false`) so round-trip
    /// deserialization never flips `false -> true` or leaks boundary ticks into a `BreakSpan`.
    #[serde(default, skip_serializing_if = "is_false")]
    pub end_inclusive: bool,
}

impl FrozenCurveSegment {
    pub fn shifted(&self, d: i64) -> Self {
        Self {
            epoch_id: self.epoch_id.clone(),
            gauge: self.gauge.clone(),
            q_ref0: self.q_ref0,
            q_ref1: self.q_ref1,
            at_us0: self.at_us0.shifted(d),
            at_us1: self.at_us1.shifted(d),
            hold_us0: self.hold_us0,
            interp: self.interp,
            m0: self.m0,
            m1: self.m1,
            clip_range_us: (
                self.clip_range_us.0.saturating_add(d),
                self.clip_range_us.1.saturating_add(d),
            ),
            end_inclusive: self.end_inclusive,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RenderedBeat {
    pub epoch_id: String,
    pub q: i64,
    pub at_us: i64,
    pub sample: i64,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub hold_us: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub downbeat: Option<bool>,
    #[serde(default)]
    pub realization: Realization,
    #[serde(default = "default_p_anchored")]
    pub p_anchored: f64,
    #[serde(default = "default_dominant_channel")]
    pub dominant_channel: String,
    #[serde(default)]
    pub is_standalone: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub displaced_by_q: Option<Rational>,
}

impl RenderedBeat {
    pub fn shifted(&self, d: i64, sr: i64) -> Self {
        let next_us = self.at_us.saturating_add(d);
        Self {
            epoch_id: self.epoch_id.clone(),
            q: self.q,
            at_us: next_us,
            sample: us_to_sample(next_us, sr),
            hold_us: self.hold_us,
            downbeat: self.downbeat,
            realization: self.realization,
            p_anchored: self.p_anchored,
            dominant_channel: self.dominant_channel.clone(),
            is_standalone: self.is_standalone,
            displaced_by_q: self.displaced_by_q,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RenderedRhythmEvent {
    pub source_id: String,
    pub epoch_id: String,
    pub q: Rational,
    pub at_us: i64,
    pub sample: i64,
    pub kind: String,
    #[serde(default, skip_serializing_if = "VoiceLayer::is_pulse")]
    pub layer: VoiceLayer,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sound_id: Option<String>,
    #[serde(default, skip_serializing_if = "SwingPolicy::is_inherit")]
    pub swing_policy: SwingPolicy,
    #[serde(default)]
    pub salience: Salience,
    #[serde(default, skip_serializing_if = "Articulation::is_hit")]
    pub articulation: Articulation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolves_beat_q: Option<Rational>,
    #[serde(default = "default_event_weight")]
    pub weight: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub division: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub motif_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolves_epoch_id: Option<String>,
}

impl RenderedRhythmEvent {
    pub fn shifted(&self, d: i64, sr: i64) -> Self {
        let next_us = self.at_us.saturating_add(d);
        Self {
            source_id: self.source_id.clone(),
            epoch_id: self.epoch_id.clone(),
            q: self.q,
            at_us: next_us,
            sample: us_to_sample(next_us, sr),
            kind: self.kind.clone(),
            layer: self.layer,
            sound_id: self.sound_id.clone(),
            swing_policy: self.swing_policy,
            salience: self.salience,
            articulation: self.articulation,
            resolves_beat_q: self.resolves_beat_q,
            weight: self.weight,
            division: self.division,
            motif_id: self.motif_id.clone(),
            resolves_epoch_id: self.resolves_epoch_id.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct L2Badge {
    pub source_id: String,
    pub epoch_id: String,
    pub range_us: (i64, i64),
    pub kind: BadgeKind,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub divisions: Vec<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swing_ratio: Option<f64>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub has_tuplet: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub has_pchip_warp: bool,
    /// R03: `Option<VoiceLayer>` omitted ONLY when `None` (never omits `Some(VoiceLayer::Pulse)`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer: Option<VoiceLayer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sound_id: Option<String>,
}

impl L2Badge {
    pub fn shifted(&self, d: i64) -> Self {
        let mut out = self.clone();
        out.range_us = (
            self.range_us.0.saturating_add(d),
            self.range_us.1.saturating_add(d),
        );
        out
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FrozenBeatsSlice {
    pub windows: Vec<TimeWindow>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub beats: Vec<RenderedBeat>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub breaks: Vec<(i64, i64)>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub curves: Vec<FrozenCurveSegment>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FrozenMicroSlice {
    pub windows: Vec<TimeWindow>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<RenderedRhythmEvent>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub badges: Vec<L2Badge>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KeepOverlay {
    pub id: String,
    pub range_us: (i64, i64),
    #[serde(default)]
    pub stage: KeepStage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frozen_beats: Option<FrozenBeatsSlice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frozen_micro: Option<FrozenMicroSlice>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FreePinLock {
    pub beat_id: String,
    pub at_us: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CueSnapLock {
    pub beat_id: String,
    pub at_us: i64,
    #[serde(default = "default_cue_role")]
    pub role: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnbeatLock {
    pub unbeat_id: String,
    pub at_us: i64,
    #[serde(default = "default_unbeat_radius")]
    pub hard_radius_us: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PointLocks {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub free_pins: Vec<FreePinLock>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cue_snaps: Vec<CueSnapLock>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unbeats: Vec<UnbeatLock>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub clamped_boundaries_us: Vec<i64>,
}

impl PointLocks {
    pub fn is_empty(&self) -> bool {
        self.free_pins.is_empty()
            && self.cue_snaps.is_empty()
            && self.unbeats.is_empty()
            && self.clamped_boundaries_us.is_empty()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BeatObservationMask {
    pub epoch_id: String,
    pub q: i64,
    pub p_anchored: f64,
    #[serde(default = "default_dominant_channel")]
    pub dominant_channel: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AltReadingSummary {
    pub label: String,
    pub scope_us: (i64, i64),
    pub energy_delta: f64,
    pub signature_key: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RhythmGrammarV2 {
    #[serde(default = "default_version")]
    pub version: String,
    pub duration_us: i64,
    #[serde(default = "default_sr")]
    pub sample_rate_hz: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub base_timeline: Vec<TimelineElement>,
    #[serde(default)]
    pub base_l2: BaseL2,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub overlays: Vec<KeepOverlay>,
    #[serde(default, skip_serializing_if = "PointLocks::is_empty")]
    pub point_locks: PointLocks,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub observation_masks: Vec<BeatObservationMask>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub alt_readings: Vec<AltReadingSummary>,
}

impl RhythmGrammarV2 {
    pub fn new(duration_us: i64) -> Self {
        Self {
            version: IR_V2_VERSION.to_string(),
            duration_us,
            sample_rate_hz: DEFAULT_SR,
            base_timeline: Vec::new(),
            base_l2: BaseL2::default(),
            overlays: Vec::new(),
            point_locks: PointLocks::default(),
            observation_masks: Vec::new(),
            alt_readings: Vec::new(),
        }
    }
}

pub type RhythmGrammarDoc = RhythmGrammarV2;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum EpochSummary {
    #[serde(rename_all = "camelCase")]
    PulseEpoch {
        id: String,
        range_us: (i64, i64),
        beat_count: usize,
        keyframe_count: usize,
    },
    #[serde(rename_all = "camelCase")]
    BreakSpan {
        id: String,
        range_us: (i64, i64),
        beat_count: usize,
    },
    #[serde(rename_all = "camelCase")]
    StandaloneBeat {
        id: String,
        at_us: i64,
        beat_count: usize,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RenderedGrammarV2 {
    pub version: String,
    pub duration_us: i64,
    pub sample_rate_hz: i64,
    pub beats: Vec<RenderedBeat>,
    pub rhythm_events: Vec<RenderedRhythmEvent>,
    pub break_ranges_us: Vec<(i64, i64)>,
    pub l2_badges: Vec<L2Badge>,
    pub epoch_summaries: Vec<EpochSummary>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuditionClick {
    pub at_us: i64,
    pub sample: i64,
    pub timbre: String,
    pub gain: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InvariantViolation {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InvariantReport {
    pub ok: bool,
    pub violations: Vec<InvariantViolation>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct C5Patch {
    pub timeline: Vec<TimelineElement>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub l2: Option<BaseL2>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompositeGrooveMember {
    pub instance_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sound_id: Option<String>,
    #[serde(default, skip_serializing_if = "VoiceLayer::is_pulse")]
    pub layer: VoiceLayer,
    pub motif_id: String,
    pub length_q: Rational,
    #[serde(default, skip_serializing_if = "is_zero_q")]
    pub phase_offset_q: Rational,
    #[serde(default, skip_serializing_if = "SwingPolicy::is_inherit")]
    pub swing_policy: SwingPolicy,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompositeGroove {
    pub groove_id: String,
    pub epoch_id: String,
    pub q_start: Rational,
    pub q_end: Rational,
    pub cycle_length_q: Rational,
    pub members: Vec<CompositeGrooveMember>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MotifVariationNode {
    pub motif_id: String,
    pub length_q: Rational,
    pub structural_event_count: usize,
    pub total_cycles: i64,
    pub max_per_sound_cycles: i64,
    pub per_sound_cycles: BTreeMap<String, i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VariationEdge {
    pub from_motif_id: String,
    pub to_motif_id: String,
    pub length_q: Rational,
    pub delta_struct: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub added_dqs: Vec<Rational>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removed_dqs: Vec<Rational>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub modified_dqs: Vec<Rational>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shared_sounds: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SparseCycleVariation {
    pub instance_id: String,
    pub epoch_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sound_id: Option<String>,
    pub motif_id: String,
    pub cycle_q_start: Rational,
    pub cycle_q_end: Rational,
    pub delta_struct: usize,
    pub sparse_event_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VariationGraph {
    pub motifs: Vec<MotifVariationNode>,
    pub edges: Vec<VariationEdge>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sparse_turnarounds: Vec<SparseCycleVariation>,
}
