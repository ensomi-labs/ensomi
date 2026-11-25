# ensomi

Formally verified 4-pillar strict-TypeScript calculation kernel and reactive constraint engine for Ensomi musical timing models.

## Architecture

1. **Types & Constraint IR (`src/types/`)** — Zero-cost branded microsecond scalars (`Us`, `SampleIndex`, `Revision`, `TxId`, `EntityId<K>`), epistemic origins and facet-scoped `Sound` verdicts, and the 4-form `ConstraintIR` (`observe`, `clamp`, `forbid`, `freeze`).
2. **Reactive Signal Graph (`src/signals/`)** — Built on `alien-signals` with monotonic unknowns-chain invalidation (`Audio -> Evidence -> Sounds -> Segmentation -> Pulse -> Views`), `ReadStamp` dependency tracking, and 5 memoized views (`segmentsView`, `constraintsView`, `gridFitView`, `tempoMapView`, `inboxView`).
3. **Calculation Kernel & Multi-Model DAG Scheduler (`src/kernel/`)** — Pure `applyDelta` shared across live commits, offer validation/preview, and selective `retract` with atomic orphan skipping; universal `(before, after)` postconditions (`verifyTransitionLaws`); and a 6-node specialist `DagScheduler` (`evidence`, `landmarks`, `sounds`, `segmentation`, `progression`, `propagation`) with reference-counted shared in-flight tasks and generation fencing.
4. **UX Primitives & Session Facade (`src/primitives/`)** — Clock-agnostic, sans-IO `createKernelSession` exposing orthogonal editing, confirmation, keep/free approval, offer challenge, and trace retraction primitives.

## Formal Specification & Verification

`spec/scheduler.qnt` and `spec/kernel.qnt` formalize the epistemic state algebra, `(before, after)` postcondition laws, selective retraction, and multi-model DAG scheduler in [Quint](https://quint-lang.org/), replayed step-by-step against the TypeScript kernel via ITF traces in `test/itf-runner.test.ts`.

```bash
npm run check
npm pack --dry-run
```
