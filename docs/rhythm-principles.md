# Rhythm Analysis Principles, Priors & Evaluation Contract

## 1. Audience & Legibility Standard

Ensomi's fine-grained rhythm representation must be practically useful to professional musicians, producers, and arrangers. A rhythm analysis output must be something a trained musician can read, hear, perceive, and understand—exposing the track's actual metrical frame, groove feel, phrase structure, variations, and driving sound sources rather than an opaque cloud of isolated onset timestamps.

## 2. Raw-Music-Only Empirical Grounding

All rhythm modeling, corpus analysis, prior discovery, IR primitive design, and evaluation rely strictly on **raw music audio** and **human ear-verified musical ground truth** on real recordings.

- Game-chart files (such as `.osu` Mania, Taiko, or Standard hit objects and gameplay patterning) must never be used as data or evidence for musical rhythm distributions, variation primitives, or sound-source attribution.

## 3. Real-World Musical & DAW Production Priors

Both the rhythm IR and inference/learning models exploit two structural priors from real-world music creation, without hardcoding closed SoundFont instrument taxonomies:

1. **Music genre rhythm distributions:** Real tracks draw from structured metrical hierarchies, syncopation and cross-barline anticipation patterns, local swing and tuplet continuity, odd-meter syntax, and phrase-level turnaround asymmetry (for example, bar-4/beat-4 fills inside repeating 4-bar phrases).
2. **DAW production workflows:** Real arrangements are built from song-specific tracks, stems, and clips—duplicating 1–2 bar loops, applying sparse tail edits or fills, adding or dropping vertical layers across sections (build-ups, choruses, breakdowns), and applying per-track or per-clip groove/swing settings (allowing straight and swung stems to coexist inside the same beat).

Rhythm stem attribution operates open-vocabulary on song-local sound sources and adapts during single-song inference from the audio, current solver state, and human-in-the-loop (HITL) hints.

## 4. What Defines a Good Rhythm Representation (Evaluation Contract)

Pointwise timestamp precision alone is an invalid primary metric: a system can place every emitted beat on a real drum hit while dropping half the audible groove or marking homologous phrases inconsistently. Evaluation must jointly measure four axes:

1. **Acoustic grounding (timestamp precision):** Emitted beats and micro-events align with audible attacks (or musically justified virtual beats and rests).
2. **Cross-phrase recall consistency:** Rhythmically homologous passages within a song produce homologous structure, without arbitrary missed hits or inconsistent accent flips across repeating bars.
3. **Stem attribution completeness and separability:** Each rhythmic event is attributed to its driving song-local stem/source as completely and cleanly as the audio supports, including simultaneous multi-source hits.
4. **Canonical structural fidelity:** Each musical transformation maps to one canonical IR form, capturing repetition, variation, and combination compactly while remaining legible to musicians.

## 5. Ground-Truth Provenance & Model Listening Auditability

Ground-truth quality caps every downstream solver and training decision:

- **Mandatory GT provenance:** Every GT artifact must declare `ir_version`, `author_type` (`human` or `agent`), `author_model`, `listen_skill_version` (or authoring pipeline commit), `verification_status` (`human_accepted`, `human_rejected`, or `unverified_agent_draft`), and its human audit citation when verified. Unverified, rejected, or stale-version agent drafts must never silently act as accepted ground truth.
- **Human-feedback-only model listening profiles:** Auditory strengths and failure modes of listening models are recorded in a dedicated log updated exclusively from human ear feedback—never from agent self-evaluation or proxy scores.
