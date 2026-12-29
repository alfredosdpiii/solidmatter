---
name: solidmatter
description: Audit Solid.js 2.0 apps for reactive and async concurrency hazards, scaffold and author AppSpec files, run Quint/Apalache symbolic verification and adversarial runtime MBT with counterexample shrinking, turn shrunk counterexamples into deterministic replay regression tests, and run SolidMatter's Solid 2.0 semantic core proofs and benchmarks.
---

# SolidMatter

Use SolidMatter to catch Solid.js 2.0 reactive, async-race, and optimistic-state bugs with static auditing, Apalache bounded model checking, and adversarial runtime fuzzing.

When installed as a dependency, invoke the `solidmatter` binary directly. Inside a SolidMatter checkout, run `bun run src/cli.ts ...`.

## 1. Workflow Routing

| Need | Entry Point | Output |
| --- | --- | --- |
| Audit an existing Solid.js app and scaffold a starter spec | `bun run src/cli.ts audit <dir> --scaffold app.spec.ts` | Hazard list (`HAZARD-*`) + starter `AppSpec` |
| Prove app invariants with Quint/Apalache + adversarial runtime MBT | `bun run src/cli.ts verify <spec-file> [flags]` | Symbolic trace (`VIOLATION`) and/or shrunk runtime counterexample + replay test |
| Verify the Solid 2.0 semantic core (Lean 4, Quint, bugs, MBT, replay, eval) | `bun run eval` / `bun run verify:all` / `bun run src/cli.ts check-core` | Machine-checked proofs, mutant kills, and 3-layer scorecard |

## 2. Audit an Existing Solid.js App & Scaffold a Spec

Run the static auditor on the app directory first:

```bash
bun run src/cli.ts audit <dir> [--scaffold <out.spec.ts>] [--json] [--fail-on-hazards]
```

- Pass `--scaffold <out.spec.ts>` to generate a starter `AppSpec` from detected signals, async sources, stores, and actions.
- Pass `--fail-on-hazards` in CI to exit with code `1` when any hazard is reported.

### Hazard Reference (`src/audit.ts`)

| Hazard ID | Severity / Rule | Trigger | Solid 2.0 Fix |
| --- | --- | --- | --- |
| `HAZARD-D42` | `error` (`D-42 / M4 (F-12)`) | `try/catch` wrapping reactive or async reads | Remove local `try/catch` around reactive reads; handle errors with `<Errored>` or `createErrorBoundary()`. |
| `HAZARD-D25` | `warning` (`D-25 / M1 (F-6)`) | `createEffect`, `createRenderEffect`, or `createMemo` mixing `latest()`/`isPending()` with plain reactive reads | Split ahead/verdict reads (`latest`/`isPending`) into their own effect or memo away from plain held reads. |
| `HAZARD-EFFECT-WRITE` | `error` (`BUG-14`) | `createEffect` or `createRenderEffect` calling a signal setter without a guard | Derive state with `createMemo`/`createProjection`, or move writes into `action()`. |
| `HAZARD-RECONCILE-RAW` | `warning` (`FINDING-1`) | `reconcile(...)` given a potentially reused or mutated reference | Pass a fresh immutable payload or `structuredClone(source)` into `reconcile()`. |
| `HAZARD-UNBOUNDED-ASYNC` | `warning` (`F-3 / F-4`) | `createAsync`, `createResource`, or `async` `createMemo`/`createStore` without a nearby `<Loading>`/`createLoadingBoundary` or `<Errored>`/`createErrorBoundary` | Wrap async display subtrees in `<Loading>` and `<Errored>` boundaries. |

Fix reported hazards before writing invariants so static wiring errors do not mask concurrency races.

## 3. Author an `AppSpec` and Run `verify`

Read `src/types.ts` for the full `AppSpec`, `RuntimeControls`, `AppHandle`, and `InvariantSpec` interfaces. Use `examples/master-detail.spec.ts` and `examples/optimistic-todos.spec.ts` as reference patterns.

### Spec Authoring Rules

- **Finite homogeneous domains:** Keep every signal, async source, and optimistic lane to 2–4 values of a single primitive type so Apalache state exploration stays fast.
- **Wire `RuntimeControls` inside `mount(api, controls)`:**
  - Route every async fetch through `controls.deferAsync(sourceName, inputs, expectedValue)` so the scheduler can reorder, delay, or reject flights.
  - Route every generator action suspension through `yield controls.yieldAction(actionName)`.
  - Call `controls.recordPaint(screenName, snapshot)` inside each screen render effect.
- **Separate committed state from held display:** Read committed signals with `api.latest(() => getter())` inside `readSignals()` (falling back to `getter()` if `api.latest` is absent), and return `isPending` booleans from `readVerdicts()`.
- **Dual-layer invariants:** Provide both `checkRuntime(ctx)` (guard settled invariants with `if (!ctx.quiescent) return true;`) and `quintExpr` so Apalache checks the same property symbolically.

### Run Verification

```bash
bun run src/cli.ts verify <spec-file> [--signals=<path>] [--max-steps=10] [--seeds=30] [--steps=60] [--no-quint] [--json]
```

- By default `verify` resolves `@solidjs/signals` (or `solid-js`) from `node_modules`. Pass `--signals=<path>` to load a custom module or local checkout (for example `--signals=examples/load-solid.ts`).
- **Vacuous run protection:** `--no-quint` requires `--signals=<path>` or an installed `@solidjs/signals` / `solid-js` package. Running `--no-quint` with no signals module exits with code `2` instead of reporting a vacuous pass.

## 4. Interpret Failures and Lock In Regression Tests

- **Quint `VIOLATION`:** Inspect `result.quint.counterexample` (the symbolic state trace) to see the minimal interleaving Apalache found.
- **Runtime MBT `FAIL`:** Inspect `result.runtime.counterexample` (`invariant`, `originalLength -> shrunkLength`, and minimal `commands`).
- **Lock in a deterministic regression test:** Copy `result.runtime.counterexample.regressionTest` into your test suite, or generate and replay traces programmatically with `emitRegressionTest` and `replayCommands` from `src/runtime-verify.ts`.
- **Never silence a failure:** Do not weaken `checkRuntime`/`quintExpr` or toggle `quintFaults` flags to make a spec pass. Fix the underlying reactive wiring, then re-verify both Quint and Runtime MBT.

## 5. Solid.js 2.0 Core Proofs, Benchmarks & Eval

Run these scripts from the SolidMatter repository root (`package.json`):

| Command | Scope |
| --- | --- |
| `bun run eval` | Full 3-layer quantitative evaluation (App Verifier, Static Auditor, Solid 2.0 Core) |
| `bun run verify:all` | End-to-end pipeline: `verify:lean`, `verify:quint`, `verify:profiles`, `verify:bugs`, `verify:mbt`, `verify:replay`, `verify:examples`, `bun test` |
| `bun run verify:lean` | Lean 4 proof build (`cd formal/lean && lake build --wfail`) |
| `bun run verify:quint` | Quint core models (`HoldVerdict`, `GuessLane`) and mutant kill suite |
| `bun run verify:bugs` | Historical Solid 2.0 bug benchmark (`BUG-01`..`BUG-14`) |
| `bun run verify:mbt` | Adversarial stateful core MBT |
| `bun run verify:profiles` | C-5 3-profile bundle and hook tree-shaking checks |
| `bun run verify:replay` | Quint ITF-to-JS deterministic trace replay |
| `bun run verify:examples` | Bundled clean + buggy example specs with expected PASS/FAIL checks |
| `bun test` | Unit test suite |
| `bun run src/cli.ts check-core` | Runs the 5 core scripts (`verify:quint`, `verify:lean`, `verify:profiles`, `verify:bugs`, `verify:mbt`) |

### Environment Variables

- `SOLIDMATTER_QUINT_CMD`: Override the Quint/Apalache command (for example `mise exec node@26.12.1 -- quint`).
- `SOLIDMATTER_REF_SOLID`: Point Layer 3 core benchmarks and `examples/load-solid.ts` at a local Solid 2.0 checkout.

## 6. Exit Codes & Troubleshooting

- `0`: Verification passed, or `audit` completed without `--fail-on-hazards` triggering.
- `1`: Verification violation (`verify`), core check failure (`check-core`), or hazards found under `audit --fail-on-hazards`.
- `2`: CLI usage error, invalid numeric flag (`--seeds`, `--steps`, `--max-steps` must be integers `>= 1`), vacuous run (`--no-quint` without a signals module), or no `AppSpec` exports in `<spec-file>`.
- **Quint command resolution (`resolveDefaultQuintCommand()` in `src/quint-gen.ts`):** Probes in order: `SOLIDMATTER_QUINT_CMD` -> `quint` on `PATH` -> `mise exec <tool> -- quint` inferred from `quint` stderr.
- **No Java/Apalache available:** Fall back to runtime-only adversarial fuzzing with `--no-quint --signals=<path>`, and run symbolic verification once Apalache is available.
