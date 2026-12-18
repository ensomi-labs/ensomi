# `ensomi` Agent Guide

Workspace rules, model routing, and T3 orchestration: [`../AGENTS.md`](../AGENTS.md) and [`../docs/t3code.md`](../docs/t3code.md).
Rhythm design principles, genre/DAW priors, evaluation contract, and GT provenance: [`docs/rhythm-principles.md`](docs/rhythm-principles.md).

## Scope & Verification

- `agy/ts-kernel` owns the formally verified strict-TypeScript + `alien-signals` + Quint epistemic-lock, append-only journal, offer-DAG, bounded-scope (`C5`) kernel and `rhythm-grammar-ir.v1` store (`main` is reserved for the systems-language release; parked `Sound` stays untouched ahead of POC).
- Verify kernel changes with `npm run check` (`quint:typecheck`, `quint:test`, `quint:verify`, `typecheck`, `build`, `test`, `test:dist`).
- Verify workspace docs, license consistency, and skill sync with `~/ensomi/bin/check-workspace` (sync shared skills via `~/ensomi/bin/sync-skills`).

## Delegation & Research Hooks

- **Canonical Antigravity research session root:** this repo attaches `research-relay` notes to `../commons/.git/research-relay/notes` (`s3d-i/relay-notes`).
- **Always use `delegate_task`** for subagents (never native `agy` `invoke_subagent` or `swarm`), and lead every delegated brief with `[relay:subagent]` on line 1 so Antigravity main-thread hooks silence cleanly.
- Point delegated research workers directly to `.agent/skills/ensomi-research-guardrails/SKILL.md` (single source of truth for empirical guardrails, pre-flight spec, and Lead Judgment) and any target repo's Tier-0 gate commands.

## Active Companion Worktrees

| Path | Branch / Role |
| --- | --- |
| `../ensomi-model--rhythm-v2` | `agy/rhythm-v2` — Grammar-Space HITL solver, `PhiThetaNet`, Tier-0 gates & `alint` |
| `../beatmap-lens-m2` | `agy/tempo-m2` — `/tempo` M2 interactive workspace & audio audition |
| `../commons/.git/research-relay/notes` | `s3d-i/relay-notes` — shared research rhizome (`RESEARCH.md`, `RUNNING.md`) |

## Shared Skills

Canonical shared skills live in `../ensomi-model/.agents/skills/` and mirror here under `.agent/skills/` (Antigravity) and `.agents/skills/` (Codex): `ensomi-research-guardrails`, `ensomi-pre-push-checks`, `ensomi-find-simplifications`, `ensomi-prose`, `ensomi-cross-repo-changes`.
