# ensomi

Formally verified v2 4-pillar strict-TypeScript calculation kernel and reactive constraint engine for Ensomi musical timing and sound-understanding models.

## Architecture

1. **Types, 3-Layer Offer Ontology & Parameter-Free Constraint IR (`src/types/`)** — Zero-cost branded microsecond scalars (`Us`, `SampleIndex`, `Revision`, `TxId`, `EntityId<K>`), factual `Provenance` (`import | rule | user | offer`), parameter-free `ConstraintIntent` (`observe | clamp`) with facet-scoped `Sound` intents, pure point `Unbeat`, 3-layer `OfferProposal` -> `OfferGroup` -> atomic `Offer` ontology, counterfactual `RecentEdit` / `EntityDiff`, and the 4-form `ConstraintIR` (`observe`, `clamp`, `forbid`, `freeze`).
2. **Reactive Signal Graph (`src/signals/`)** — Built on `alien-signals` with decoupled partial-order `LayerRevisions` (`sounds`, `segmentation`, `pulse`, `offers`), localized `buildRangeReadStamp` dependency tracking across all 6 range kinds, selective `collectKeptRegions`, `compileConstraints` / `compileConstraintsInRange`, and reactive `offerStates`, `actionableOffers`, `proposalStates`, and `actionableProposals`.
3. **Calculation Kernel & Tempo-Free DAG Scheduler (`src/kernel/`)** — Single-song immutable-`AudioBinding` lifecycle; pure `applyDelta`, native batch Offer DAG (`resolveOfferBatch`, `validateOffersInState`, `previewOffersInState`, `applyAcceptOffersInState`, `applyRejectOffersInState`) with cross-branch `alternativeGroup` compilation, universal `(before, after)` postcondition laws (`verifyTransitionLaws`, including `Sound.anchors` bounds), `extractRecentEdits`, `.jsonl` `JournalEntry` hydration (`foldKernelJournal`), chronological `undo`/`redo` + selective `retract`/`unretract`, and a 6-node tempo-free-`sounds` `DagScheduler` with `targets` filtering, rejection-aware proposal caching, ref-counted shared `evidence`, generation fencing, and `dispose()`.
4. **UX Primitives & Session Facade (`src/primitives/`)** — Sans-IO `createKernelSession({ audio, journal?, specialists? })` exposing `/tempo` authoring, independent `Sound` `start bar` / `end bar` editing, unified 4-kind bar `snap` (`resolveBarSnap`), `captureRadiusUs` unbeat capture, segment/span `keep`/`free`/`freeRange` hygiene, batch Offer & Proposal APIs, and `onTrigger` / `onJournalEntry` hooks.

## Formal Specification & Verification

`spec/scheduler.qnt` and `spec/kernel.qnt` formalize the v2 epistemic state algebra, 3-layer Offer ontology, batch Offer DAG, 4-kind bar snapping, decoupled layer revisions, reversible `retract`/`unretract`, and tempo-free `SoundsNode` DAG scheduler in [Quint](https://quint-lang.org/), replayed step-by-step against the TypeScript kernel via ITF traces in `test/itf-runner.test.ts`.

```bash
npm run check
npm pack --dry-run
```

## License

Licensed under the Apache License, Version 2.0 ([`LICENSE`](LICENSE), [`NOTICE`](NOTICE)).
