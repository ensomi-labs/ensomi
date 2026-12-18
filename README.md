# ensomi

Formally verified v2 4-pillar strict-TypeScript calculation kernel and reactive constraint engine for Ensomi human-in-the-loop (HITL) unfolded beat and fine rhythm-microstructure tracking. Parked `Sound` / `SoundsNode` surfaces remain retained untouched pending POC validation (`d-poc-before-kernel-trim-20261207`).

## Scope & Architectural Boundary

`agy/ts-kernel` owns the low-level **epistemic lock, append-only journal, selective retraction, 3-layer offer-DAG, and `C5` bounded-scope algebra** (`Keep` `0 µs` invariance, `Free Pin` `0 µs` non-snapback, `0` undo/retract contamination, computed `isFinished`) over flat materialized `Beat` entities and pointwise `ConstraintIR` (`observe | clamp`).

It deliberately sits **underneath** two higher-level layers (in progress, not yet materialized as kernel entities):
- **Rhythm-Grammar IR (`KeyframeWarpIR` + `MicroSpan` + `anchored | virtual` realization)** — structured factorized rhythm-grammar representation for unfolded macro warp, discontinuities, subdivisions, continuous swing, and groupings, replacing naive BPM / 1D-curve beat tracking.
- **Human Intent Interpretation Layer** — lifts raw UI edits, `recentEdits` diffs, and `observe`/`clamp` marks into typed soft constraints across rhythm-grammar subspaces, rather than treating pointwise `ConstraintIR` entries as literal 1D curve wells.

Design principles covering raw-music-only research grounding, genre and DAW production workflow priors, musician legibility, evaluation axes, and GT provenance live in [`docs/rhythm-principles.md`](docs/rhythm-principles.md).

## Architecture

1. **Types, 3-Layer Offer Ontology & Low-Level Constraint IR (`src/types/`)** — Zero-cost branded microsecond scalars (`Us`, `SampleIndex`, `Revision`, `TxId`, `EntityId<K>`), factual `Provenance` (`import | rule | user | offer`), parameter-free `ConstraintIntent` (`observe | clamp`) for epistemic protection & UI edit doors (plus parked facet-scoped `Sound` intents), pure point `Unbeat`, 3-layer `OfferProposal` -> `OfferGroup` -> atomic `Offer` ontology, counterfactual `RecentEdit` / `EntityDiff`, and the 4-form raw entity `ConstraintIR` (`observe`, `clamp`, `forbid`, `freeze`).
2. **Reactive Signal Graph & Seam Helpers (`src/signals/`)** — Built on `alien-signals` with decoupled partial-order `LayerRevisions` (`sounds`, `segmentation`, `pulse`, `offers`), localized `buildRangeReadStamp` dependency tracking across all 6 range kinds, selective `collectKeptRegions`, raw `compileConstraints` / `compileConstraintsInRange`, computed completion coverage (`computeCompletionStatus`, `createCompletionSignal`), `C5` `Keep`-safe scope clipping (`expandBoundedScope`), v0 steady-pulse coarse grid rejection tabu (`src/signals/tabu.ts`: `computeBeatGridSignature`, `extractRejectedSignatures`, `isSignatureTabued`), and reactive `offerStates`, `actionableOffers`, `proposalStates`, and `actionableProposals`.
3. **Calculation Kernel & DAG Scheduler (`src/kernel/`)** — Single-song immutable-`AudioBinding` lifecycle; pure `applyDelta`, native batch Offer DAG (`resolveOfferBatch`, `validateOffersInState`, `previewOffersInState`, `applyAcceptOffersInState`, `applyRejectOffersInState`, `applyUnrejectOffersInState`) with cross-branch `alternativeGroup` compilation, universal `(before, after)` postcondition laws (`verifyTransitionLaws`, including parked `Sound.anchors` bounds), `extractRecentEdits`, `.jsonl` `JournalEntry` hydration (`foldKernelJournal`), chronological `undo`/`redo` + selective `retract`/`unretract`, and a 6-node `DagScheduler` (parked `sounds` optional, defaulting to `[]` when unregistered) with `targets` filtering, rejection-aware proposal caching, ref-counted shared `evidence`, generation fencing, and `dispose()`.
4. **UX Primitives & Session Facade (`src/primitives/`)** — Sans-IO `createKernelSession({ audio, journal?, specialists? })` exposing `/tempo` authoring, explicit beat edit doors (`resolveBeatDoorPolicy`, `placeCoarseBeat`, `moveBeatCoarse`, `freePinBeat`), unified 4-kind bar `snap` (`resolveBarSnap`, `resolveSemanticBarSnaps`, `suggestBarSnaps`, with parked `Sound` `start`/`end` targets retained), `captureRadiusUs` unbeat capture, segment/span `keep`/`free`/`freeRange` hygiene, `completionStatus`, batch Offer & Proposal APIs including `unrejectOffers` / `unrejectOffer`, and `onTrigger` / `onJournalEntry` hooks.

## Formal Specification & Verification

`spec/scheduler.qnt` formalizes async DAG concurrency, lane cancellation, generation fencing, and cache invalidation races, while `spec/kernel.qnt` formalizes the abstract epistemic lock (`None | Observe | Clamp`, region `Keep`), challenge-gated offer lifecycle, and append-only journal `undo`/`redo`/`retract`/`unretract` commutativity and monotonic revision protocol in [Quint](https://quint-lang.org/). Deterministic entity geometry and bar-snapping invariants live in TypeScript unit tests, and both Quint protocol specs replay step-by-step against `createKernelSession` via ITF traces in `test/itf-runner.test.ts`.

```bash
npm run check
npm pack --dry-run
```

## License

Licensed under the Apache License, Version 2.0 ([`LICENSE`](LICENSE), [`NOTICE`](NOTICE)).
