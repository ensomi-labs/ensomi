# ensomi

Formally verified v2 4-pillar strict-TypeScript calculation kernel and reactive constraint engine for Ensomi musical timing models.

## Architecture

1. **Types & Parameter-Free Constraint IR (`src/types/`)** — Zero-cost branded microsecond scalars (`Us`, `SampleIndex`, `Revision`, `TxId`, `EntityId<K>`), factual `Provenance` (`import | rule | user | offer`), parameter-free `ConstraintIntent` (`observe | clamp`) with facet-scoped `Sound` intents, pure point `Unbeat`, and the 4-form `ConstraintIR` (`observe`, `clamp`, `forbid`, `freeze`).
2. **Reactive Signal Graph (`src/signals/`)** — Built on `alien-signals` with decoupled partial-order `LayerRevisions` (`sounds`, `segmentation`, `pulse`, `offers`), regional `ReadStamp` dependency tracking across all 6 range kinds, `compileConstraints` / `compileConstraintsInRange`, and reactive `offerStates` + `actionableOffers` challenge classification.
3. **Calculation Kernel & Stamp-Validated DAG Scheduler (`src/kernel/`)** — Single-song immutable-`AudioBinding` lifecycle; pure `applyDelta`, Offer DAG (`dependsOn`, `conflictsWith`, `supersedes`) chain validation/preview/accept, universal `(before, after)` postcondition laws (`verifyTransitionLaws`), append-only serializable `JournalEntry` hydration (`foldKernelJournal`), chronological `undo`/`redo` + selective `retract`/`unretract` with `semanticEqual` revision harmonization, and a 6-node `DagScheduler` with stamp-validated caching, ref-counted shared `evidence`, generation fencing, and `dispose()`.
4. **UX Primitives & Session Facade (`src/primitives/`)** — Sans-IO `createKernelSession({ audio, journal?, specialists? })` exposing `/tempo`-ready authoring, landmark snapping, `captureRadiusUs` unbeat capture, segment/span `keep`/`free`/`freeRange` hygiene, Offer graph resolution, and journal cursor/listener hooks.

## Formal Specification & Verification

`spec/scheduler.qnt` and `spec/kernel.qnt` formalize the v2 epistemic state algebra, decoupled layer revisions, Offer DAG & challenge surfacing, reversible `retract`/`unretract`, and stamp-validated DAG scheduler in [Quint](https://quint-lang.org/), replayed step-by-step against the TypeScript kernel via ITF traces in `test/itf-runner.test.ts`.

```bash
npm run check
npm pack --dry-run
```
