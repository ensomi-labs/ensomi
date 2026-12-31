# Rhythm Analysis Principles, Priors & Multi-Layer Epistemic Evaluation

## 1. Audience & Legibility Standard

Ensomi's fine-grained rhythm representation must be practically useful to professional musicians, producers, and arrangers. A rhythm analysis output must be something a trained musician can read, hear, perceive, and understand—exposing the track's actual metrical frame, groove feel, phrase structure, variations, and rhythm-contributing sound classes rather than an opaque cloud of isolated onset timestamps.

- **Objective ordering (correctness first, efficiency second):** Musical correctness and precision strictly precede speed and recall. When acoustic or structural evidence is insufficient, the system abstains rather than emitting low-confidence clutter, phantom tracks, or noisy proposals; latency optimizations must never weaken correctness or perceptual fidelity.

## 2. Raw-Music-Only Empirical Grounding

All rhythm modeling, corpus analysis, prior discovery, IR primitive design, and evaluation rely strictly on **raw music audio** and **human ear-verified musical ground truth** on real recordings.

- Game-chart files (such as `.osu` Mania, Taiko, or Standard hit objects and gameplay patterning) must never be used as data or evidence for musical rhythm distributions, variation primitives, or sound-class attribution.

## 3. Real-World Musical & DAW Production Priors

Both the rhythm IR and inference/learning models exploit two structural priors from real-world music creation, without hardcoding closed SoundFont instrument taxonomies:

1. **Music genre rhythm distributions:** Real tracks draw from structured metrical hierarchies, syncopation and cross-barline anticipation patterns, local swing and tuplet continuity, odd-meter syntax, and phrase-ending fill asymmetry (for example, bar-4/beat-4 fills inside repeating 4-bar phrases).
2. **DAW production workflows:** Real arrangements are built from song-specific tracks, stems, and clips—duplicating 1–2 bar loops, applying sparse tail edits or fills, adding or dropping vertical layers across sections (build-ups, choruses, breakdowns), and applying per-track or per-clip groove/swing settings (allowing straight and swung stems to coexist inside the same beat).

### Rhythm-Contributing Sound Identification (Not Audio Stem Reconstruction)

The objective of rhythmic source modeling is **identifying distinct sounds that contribute to the rhythm and grouping their occurrences by equivalence or similarity**—not reconstructing master-grade isolated audio waveforms.

- Sound classes are song-local and open-vocabulary, adapting during single-song inference from the audio, current solver state, and human-in-the-loop (HITL) hints.
- Separating or grouping rhythm-contributing sounds in dense polyphonic mixes is genuinely hard: a single human click will often not recover every occurrence of a sound across a song. The system must accept and effectively consume **multiple incremental hints** (positive examples, negative corrections, equivalence/separation cues) rather than assuming one-shot extraction.

### Perceptual Architecture & In-Song Musical Memory

Rhythm-event understanding over dense mastered polyphony separates three complementary responsibilities while keeping all solver classes anonymous (`sound_id`, zero nominal instrument taxonomy):

1. **High-rate physical auditory front-end:** Localizes attacks to millisecond precision, resolves per-band forward masking and crescendo dynamics, and tracks rapid envelope modulation streams without closed-set distribution shift.
2. **Contextual audio representation:** Operates over multi-second receptive fields to separate continuous articulatory or harmonic streams from impulsive rhythmic landings, preserve pitch-invariant timbral equivalence, and interpret nonlinear mastering compression. During internal research, any pretrained model or dataset may be probed, fine-tuned, or distilled freely on scientific merit; commercial licensing and copyright constraints apply only when selecting release/shipping weights after capabilities are proven. Coarse-frame contextual encoders must not replace millisecond-precision onset localization.
3. **In-song musical memory:** Extracts recurring song-specific sound prototypes (both rhythmic voices and recurring non-rhythmic streams such as continuous vocals or pads) from sparse, low-masking passages of the same recording and reuses them to disambiguate dense or occluded sections.
4. **Conditional inference without waveform separation:** Ad-hoc subtractive DSP gain reduction and isolated waveform reconstruction are excluded. Learned conditional inference heads (such as prompt-conditioned decoders or conditional flow matching) conditioned on audio representations, in-song memory, and human hints are permitted strictly for explaining, grouping, and analyzing rhythm-landing events.

#### Front-End Signal Contracts

- **P-center causal / finite-lookahead boundary:** Low-level physical time-frequency, adaptation, and modulation front-ends use **strictly causal asymmetric** kernels and windows (long decay tail in the past, zero future pre-ringing before physical onset $t_{\text{on}}$ so pre-onset silence floors and onset innovation $\Delta E_{\text{attack}}$ stay uncontaminated; never symmetric zero-phase windows or time-reversed future-heavy windows). Because perceptual beat centers (P-center, $t_{\text{PC}}$) depend on full attack rise shape, peak, duration, and DAW pre-clap/sub-delay structure, **high-precision P-center estimation requires bounded finite lookahead (`~80–150 ms`)** downstream of the causal front-end, while song-wide contextual and memory passes are explicitly declared offline bidirectional.
- **Dual-axis multi-resolution against time-frequency uncertainty:** Combines (a) continuous frequency-dependent causal resolution (short `~2–6 ms` HF windows for transient and brush localization, bounded `~30–45 ms` low-band windows so support never bloats to `>500 ms` like raw CQT) with (b) a **parallel longer-window low-mid harmonic branch** (`~90–150 ms`) that resolves polyphonic harmonics and formants without touching onset or P-center timing, plus causal `2–16 Hz` modulation tracking.
- **Stereo as pure information gain (refuse mono flattening):** Stereo recordings are never collapsed to `0.5*(L+R)` at front-end entry, avoiding comb-filter cancellation on Haas or wide-stereo transients and preserving spatial masking release. Front-end and grouping stages enforce four pure-information-gain invariants: (i) **mono degeneracy zero loss** ($L \equiv R$ collapses to the equivalent monaural output with zero spurious spatial noise), (ii) **`L <-> R` mirror equivariance**, (iii) **comb-free total power** ($\frac{1}{2}(|X_L|^2+|X_R|^2)$ plus complex spatial covariance `ILD`/`ICC` and multi-beam `M/S` unmasking), and (iv) **spatial-timbre factorization** (decoupling `z_spatial` from `z_timbre` so pan automation, ping-pong delays, and doubled guitars do not fracture one rhythmic voice into multiple tracks).

### Raw Audio, Sound Evidence, Rhythm Grammar & Musical Sections

Inference and editing separate musical sections from three analysis layers ([`section-segmentation-spec.md`](section-segmentation-spec.md)):

- **Musical sections (`SectionMap`, orthogonal to `L1PulseEpoch`/`PulseEpoch` and `L1BreakSpan`/`BreakSpan`):** One analysis pass operates at the unit of one musical section under the hypothesis that its rhythmic voices recur and interweave regularly rather than appearing briefly (for example, `~20 s`) and never returning within that section. Human-facing sections are solely `K >= 1` intervals `[start_k, end_k)` (plus optional plain-text note) covering `[0, T)` with overlaps (`start_{k+1} < end_k`) permitted—zero closed-set Verse/Chorus/SALAMI tags, zero explicit section-to-section edges, zero synthesized barlines, and zero `C5` write authority—while the analysis system absorbs overlap reconciliation, event single-counting, pickup/release-tail handling, and separate mix-only acoustic listening contexts; acoustic section conditioning stays optional and removable.
- **Raw Audio:** Preserves unmodified sample-accurate stereo audio and unconditional on-demand raw-window reinspection outside precomputed indices, including when `section_map = None`.
- **Sound Evidence:** Bottom-layer song-local anonymous sound-identity events and streams, separating stacked-hit constituent disambiguation (contrasting dual-anchor `A_1 ∩ A_2`, preserving valid singletons), query-blind localization/P-center, and held-out identity verification (`same | variant | different | absent | unknown`, with background frames `J_j` disjoint from phrase/copy/receptive-field exclusion set `F`, `J_j ∩ F = empty`) before Rhythm Grammar projection.
- **Rhythm Grammar:** Upper-layer metrical clocks, virtual beats, subdivisions, swing, tuplets, and functional voice role handoffs without deleting contrary Sound Evidence.

## 4. Multi-Layer Epistemic Evaluation Contract

Pointwise timestamp precision alone is an invalid primary metric: emitted beats can land on real drum hits while recall across corresponding phrases is inconsistent and entire grooves or sound classes are missed. Evaluation is **multi-layered**, operates at an **epistemic / meta level** (formalizing in code only where formalization does not distort the target), and **co-evolves across every layer** as the project matures. Lower-layer proxies never override higher-layer constraints.

### Layer 0 — Epistemic Provenance & Data Validity (Precondition)

Before trusting any score or ground truth:
- **Raw-music-only gate:** Zero game-chart proxies in musical claims or GT.
- **Mandatory GT provenance:** Every GT artifact declares `ir_version`, `author_type` (`human | agent`), `author_model`, `listen_skill_version` (or pipeline commit), `verification_status` (`human_accepted | human_rejected | unverified_agent_draft`), and its human audit reference when verified. Agents and models always produce concrete draft annotations first; unverified, rejected, or stale-version agent drafts must never act as accepted GT until verified by human ear review.
- **Setup-conditioned error reference check:** Cross-check against the human-feedback-only listening error reference library for known failure modes under comparable `(model, reasoning effort, prompt/skill, IR)` setups—treating them as targeted audit risks, never permanent impossibility claims.
- **Statistical hygiene:** Strict blind holdout isolation, explicit denominators, paired `±SE`, and null controls.

### Layer 1 — Acoustic Grounding & Song-Wide `Belief + Confidence`

- **Timestamp precision:** Emitted beats and micro-events align with audible attacks (or musically justified virtual beats/rests).
- **Song-wide `Belief + Confidence` & non-circular missing-layer residuals:** Rather than assuming binary "energy > threshold = missed beat" rules (real audio contains non-rhythmic vocals, pads, and reverb), the system tracks calibrated belief, masking uncertainty (`unknown`), and section-independent recurring Sound Evidence streams (`section_map = None`) unexplained by committed Rhythm Grammar events or omitted at acoustically corresponding passages—never suppressing prompts merely because `Keep` pulse coverage reaches `1.0` and never counting a context-conditioned proposal as independent evidence for any section reading, boundary, or barline in its own premise lineage ([`section-segmentation-spec.md`](section-segmentation-spec.md)).
- **Absence and rest fidelity:** Silence, breaks, and dropped stems in breakdowns do not inherit phantom hits from repeating templates.

### Layer 2 — Structural Coherence, Sound-Class Grouping & Musician Legibility

- **Cross-phrase recall consistency:** Rhythmically corresponding passages across a song yield consistent structure directly from acoustic and rhythmic evidence (independent of explicit section-to-section edges), without arbitrary dropped hits or inconsistent accent flips.
- **Rhythm-contributing sound identification and grouping:** Distinct rhythm-carrying sounds are identified and grouped consistently across the song (including simultaneous multi-source hits), as completely as the mix and accumulated hints support.
- **Fixed-opportunity section & sound accounting (four-control counterfactual kill rule):** Scores section covers on frozen join and separation witnesses (rejecting `±0.5 s`/`±3.0 s` boundary-F1) and scores Sound Evidence once in recording time against map-invariant opportunities (cardinality-first 1-to-1 per-query matching, single-counting every event across overlapping `[start_k, end_k)` sections, rejecting universal `±70 ms` collars), paired with emissions/s, occupancy, and target-absent false calls. Evaluates the two tested conditioned maps (`S_pred`, `S_human_oracle`) against four separate matched-budget counterfactual controls (`N_no_section`, `N_uniform_grid_same_count`, `N_shifted_boundaries`, `N_over_fragmented` under `J_j ∩ F = empty`) under the ordered sensitivity, inconclusive, rejection, and retention decision rule owned by [`section-segmentation-spec.md`](section-segmentation-spec.md).
- **Canonical structural fidelity:** One musical transformation maps to one canonical IR form, aligned with real genre and DAW workflow priors rather than mechanical on-beat stamping.
- **Musician legibility (epistemic criterion):** Trained musicians inspecting the structure and auditioning multi-timbre/per-source clicks can directly perceive, verify, and use the output.

### Layer 3 — HITL Convergence & Interactive Epistemic Constraints

- **Measured effort-to-finish & correspondence previews (primary HITL goal):** Reaches an accepted full-song map—or explicit `AcceptedWithExceptions` carrying `NamedException` records for masked layers, walled off from clean Sound Evidence GT—in bounded `steps`, active `human_seconds` (excluding solver wait, rejecting Turn-0-only pooled averages), and minimal `reversals`. After local confirmation (or on explicit on-demand search), counterfactual edits (`before -> after`) discover acoustic and rhythmic correspondences independently of explicit section-to-section edges, re-verifying each distant target's Raw Audio and emitting independent, subset-acceptable `OfferGroup`s without silent cross-section writes.
- **Effective multi-hint consumption:** Because one click rarely isolates an entire polyphonic sound class, each additional hint (positive, negative, grouping, or refinement) must measurably reduce ambiguity and improve full-song grouping and structural recall (beating shuffled-hint / shuffled-slot nulls) without forgetting earlier confirmed hints.
- **Epistemic locks, locality, and honest ambiguity:** `Keep` and `FreePin` hold `0 µs` invariance; `undo`/`retract` leave `0` residue; bounded-scope edits (`C5`) do not destabilize untouched sections; syncopated `observe` taps are not forced onto integer beats; rejected readings (`Tabu`) do not return; genuine perceptual ambiguity remains visible via `OfferGroup` within interactive latency budgets.
- **Agent-first drafts & paused/static precision edits (no blank-canvas labeling or live tapping):** Agents and models always emit concrete draft annotations first so human time focuses on ear judgment, verification, and critique rather than blank-canvas manual authoring; when humans directly place or adjust beats, sections, or Exemplar Cells, edits use paused/static precision placement rather than live-playback tapping, avoiding motor jitter error from the start.
- **Unified L1+L2 audio-time-anchored intent seam:** All human edits operate directly on continuous audio time (`at_us`, never frozen pre-picked slot indices) through one strictly validated, fail-fast schema shared across metrical pulse and anonymous sound-class inference (`400`/`ValueError` on unknown ops; never silent no-op drops).
- **Epistemic commitment vs. exact coordinates:** Under paused/static precision placement, placed timestamps are exact unless the user invokes snap assistance. Hard vs. soft intent separates **epistemic commitment** (`Keep` = immutable ear-verified lock with `0 µs` drift) from **unlocked active hints** (high-weight inference evidence that stays revisable until locked); single heuristic clicks, section navigation, or model-inferred matches must not silently convert into hard locks.
- **First-class counterfactual edits:** Pairwise corrections (`before -> after`, such as moving a misattributed event off a distractor onto the true attack or merging pitch-shifted realizations) carry positive target, hard in-song negative, and decision-boundary supervision simultaneously, and must enter inference as structured contrasts rather than isolated point toggles.
- **Cumulative song memory with recency-focused offers:** Unretracted hints and in-song sound memory accumulate across the whole track without forgetting earlier verified structure (`inv_journal_commutativity`). Recent edits (typically the latest 1–3 counterfactual edits) guide proposal prioritization and contrastive focus only—never truncating song history. Every `Offer` requires preview, explicit confirmation, supports partial/segmented acceptance, and abstains under low confidence.

### Layer 4 — Human Ear Authority & Co-Evolving Meta-Feedback

- **Final ground truth & agent-first review protocol:** The human ear (via `/tempo`, judging concrete agent-produced draft annotations through `1.0×` clicks-off original-mix primary audition before zero-phase `1.0×` / `0.5×` multi-timbre or per-source click A/B on high-risk slices, fast keyboard timestamp copy, and natural-language critique—completing one chosen passage deeply across multi-turn corrections plus a brief independent spot check within an agreed minute cap) is the sovereign authority on musical truth.
- **Audition & verification interfaces:** Prefer building all listening and ear-verification interfaces on `/tempo` (`beatmap-lens`). Keep temporary or experimental audition interfaces on an isolated branch and worktree so mainline `beatmap-lens` stays unaffected.
- **Pre-audition hygiene & sensory clarity gate:** Before inviting Layer-4 human ear review, any bench or `/tempo` prototype must pass `pnpm alint:bench` and `tools/check_pre_audition_receipt.py` (the script is the single source of truth for unmocked-seam, polarity/lesion, rank-0 clutter & random-null, triggered acoustic causality/background-invariance/polyphonic-stress/`stereo_pure_gain`, and visual/audio clarity thresholds).
- **Closed meta-evolution loop:** Every human audit updates GT `verification_status`, updates or prunes the line-capped listening error reference library (human feedback only), and feeds back into Layers 0–3 whenever the human catches a defect that lower layers missed.
