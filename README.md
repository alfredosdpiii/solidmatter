<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/banner-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/banner-light.svg">
  <img alt="SolidMatter" src="assets/banner-light.svg" width="100%">
</picture>

<p>Static hazard auditing, symbolic model checking (Quint + Apalache), and adversarial runtime model-based testing for Solid.js 2.0 applications and reactive cores.</p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2c4f7c?style=flat-square" alt="License: MIT"></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/Runtime-Bun_1.3-1e293b?style=flat-square" alt="Runtime: Bun 1.3"></a>
  <a href="EVAL.md"><img src="https://img.shields.io/badge/Lean_4-19_Theorems_(0_sorry)-059669?style=flat-square" alt="Lean 4: 19 Theorems (0 sorry)"></a>
  <a href="EVAL.md"><img src="https://img.shields.io/badge/Eval-100%25_Precision_%26_Recall-059669?style=flat-square" alt="Eval: 100% Precision and Recall"></a>
</p>

<p>
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#demos">Demos</a> ·
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="#agent-skill">Agent skill</a> ·
  <a href="#architecture">Architecture</a>
</p>

</div>

| Capability | What it does | Input | Output | Source |
| --- | --- | --- | --- | --- |
| **Static hazard auditor** | Scans Solid.js TypeScript and TSX files for concurrency and reactivity hazards (`HAZARD-*`) and scaffolds a runnable starter spec | Solid.js app directory | Hazard diagnostics + starter `AppSpec` | [`src/audit.ts`](src/audit.ts), [`src/scaffold.ts`](src/scaffold.ts) |
| **Symbolic model checker** | Compiles an `AppSpec` to Quint and runs Apalache bounded model checking across all interleavings | `AppSpec` | Bounded proof or concrete state trace | [`src/quint-gen.ts`](src/quint-gen.ts) |
| **Adversarial runtime MBT** | Drives a live Solid.js 2.0 reactive graph under out-of-order async completions, retries, and optimistic rollbacks | Mounted `AppSpec` + `@solidjs/signals` | Shrunk counterexample + executable replay test | [`src/runtime-verify.ts`](src/runtime-verify.ts) |

## How it works

```mermaid
flowchart LR
  App["Solid.js 2.0 App"] --> Audit["solidmatter audit --scaffold"]
  Audit --> Hazards["Static Hazards (HAZARD-*)"]
  Audit --> Spec["AppSpec"]
  Spec --> Quint["Quint + Apalache"]
  Quint --> Proof["Symbolic Proof / State Trace"]
  Spec --> MBT["Adversarial Runtime MBT"]
  MBT --> Shrunk["Shrunk Counterexample"]
  Shrunk --> Replay["Executable Replay Test"]
```

## Quick start

### 1. Audit an existing Solid.js app and scaffold a starter spec

Scan a Solid.js project for reactive hazards (`HAZARD-D42`, `HAZARD-D25`, `HAZARD-EFFECT-WRITE`, `HAZARD-RECONCILE-RAW`, `HAZARD-UNBOUNDED-ASYNC`) and generate a starter `AppSpec`:

```bash
bun run src/cli.ts audit <your-solid-app-dir> --scaffold app.spec.ts
```

Verify the generated scaffold immediately against both Quint/Apalache and live Solid.js 2.0 execution:

```bash
bun run src/cli.ts verify app.spec.ts --signals=examples/load-solid.ts --seeds=10 --steps=30
```

Try the auditor on the bundled example app:

```bash
bun run src/cli.ts audit examples/sample-solid-app
```

### 2. Define an `AppSpec` and run dual-layer verification

Declare your signals, async sources, actions, screen reads, and invariants with `defineAppSpec`, then run `verifyApp`:

```ts
import * as signals from "@solidjs/signals";
import { defineAppSpec, verifyApp } from "solidmatter";

export const masterDetailSpec = defineAppSpec({
  name: "MasterDetail",
  signals: [{ name: "selected", domain: [1, 2, 3], initial: 1 }],
  asyncSources: [
    {
      name: "detail",
      dependsOn: ["selected"],
      outcomes: ["detail-1", "detail-2", "detail-3"],
      compute: (inputs) => `detail-${inputs.selected}`,
    },
  ],
  actions: [
    {
      name: "selectItem",
      writes: [{ target: "selected", value: "any" }],
      yields: true,
    },
  ],
  screens: [
    {
      name: "panel",
      reads: [
        { target: "selected", mode: "plain" },
        { target: "detail", mode: "plain" },
        { target: "detail", mode: "isPending" },
      ],
      holdAware: true,
    },
  ],
  invariants: [
    {
      name: "MasterDetailCoherent",
      description: "Displayed detail must always match the displayed selected item.",
      checkRuntime: (ctx) => {
        if (!ctx.quiescent) return true;
        const panel = ctx.screens.panel;
        return !panel || panel.detail === `detail-${panel.selected}`;
      },
      quintExpr: `holdState == "NoHold" implies scr_panel_detail == expected_detail(reqKey_detail(scr_panel_selected))`,
    },
  ],
  mount: (api, controls) => {
    // Wire createSignal, createMemo, createLoadingBoundary, createRenderEffect, and action
    // (expand the complete runnable example below).
  },
});

const result = await verifyApp(masterDetailSpec, {
  signals,
  quint: true,
  quintOptions: { maxSteps: 8 },
  seeds: 30,
  steps: 60,
});
```

<details>
<summary>Full MasterDetail AppSpec with mount() wiring</summary>

```ts
import * as signals from "@solidjs/signals";
import { defineAppSpec, verifyApp } from "solidmatter";

export const masterDetailSpec = defineAppSpec({
  name: "MasterDetail",
  signals: [{ name: "selected", domain: [1, 2, 3], initial: 1 }],
  asyncSources: [
    {
      name: "detail",
      dependsOn: ["selected"],
      outcomes: ["detail-1", "detail-2", "detail-3"],
      compute: (inputs) => `detail-${inputs.selected}`,
    },
  ],
  actions: [
    {
      name: "selectItem",
      writes: [{ target: "selected", value: "any" }],
      yields: true,
    },
  ],
  screens: [
    {
      name: "panel",
      reads: [
        { target: "selected", mode: "plain" },
        { target: "detail", mode: "plain" },
        { target: "detail", mode: "isPending" },
      ],
      holdAware: true,
    },
  ],
  invariants: [
    {
      name: "MasterDetailCoherent",
      description: "Displayed detail must always match the displayed selected item.",
      checkRuntime: (ctx) => {
        if (!ctx.quiescent) return true;
        const panel = ctx.screens.panel;
        return !panel || panel.detail === `detail-${panel.selected}`;
      },
      quintExpr: `holdState == "NoHold" implies scr_panel_detail == expected_detail(reqKey_detail(scr_panel_selected))`,
    },
  ],
  mount: (api, controls) => {
    let setSelected!: (v: number) => number;
    let getSelected!: () => number;
    let selectAction!: (id: number) => Promise<void>;
    let lastPanel = { selected: 1, detail: "detail-1" };
    let lastBusy = false;

    const dispose = api.createRoot((d) => {
      const [selected, _setSelected] = api.createSignal(1);
      getSelected = selected;
      setSelected = _setSelected;
      const detail = api.createMemo(async () => {
        const id = selected();
        return controls.deferAsync("detail", { selected: id }, `detail-${id}`);
      });
      const view = api.createLoadingBoundary!(
        () => ({ selected: selected(), detail: detail() }),
        () => ({ selected: 1, detail: "detail-1" })
      );
      api.createRenderEffect(() => view(), (snap) => {
        lastPanel = { selected: snap.selected, detail: snap.detail };
        controls.recordPaint("panel", lastPanel);
      });
      api.createRenderEffect(() => api.isPending!(() => detail()), (busy) => {
        lastBusy = busy;
      });
      selectAction = api.action!(function* (id: number) {
        setSelected(id);
        yield controls.yieldAction("selectItem");
      });
      return d;
    });

    return {
      writeSignal: (name, value) => { if (name === "selected") setSelected(Number(value)); },
      readSignals: () => ({ selected: api.latest ? api.latest(() => getSelected()) : getSelected() }),
      runAction: (name, args) => (name === "selectItem" ? selectAction(Number(args?.selected ?? 1)) : undefined),
      readScreens: () => ({ panel: { ...lastPanel } }),
      readVerdicts: () => ({ detailPending: lastBusy }),
      dispose,
    };
  },
});

const result = await verifyApp(masterDetailSpec, {
  signals,
  quint: true,
  quintOptions: { maxSteps: 8 },
  seeds: 30,
  steps: 60,
});
```

</details>

`verifyApp` runs two layers:

- **Symbolic verification (`quint: true`)**: Generates a Quint model from the spec and runs Apalache bounded model checking to prove invariants across all interleavings or return a concrete state trace.
- **Adversarial runtime MBT**: Drives the mounted Solid graph under out-of-order async completion, retries, and optimistic rollbacks, then shrinks any failing trace to a minimal sequence and emits a copy-pasteable `replayCommands` regression test (`result.runtime.counterexample.regressionTest`).

### 3. Run the CLI, examples, and full verification suite

| Task | Command |
| --- | --- |
| Verify a spec file | `bun run src/cli.ts verify examples/master-detail.spec.ts --signals=examples/load-solid.ts --max-steps=8` |
| Run bundled examples | `bun run verify:examples` |
| Run 3-layer evaluation scorecard | `bun run eval` |
| Run full verification suite | `bun run verify:all` |

By default, `solidmatter verify` resolves `@solidjs/signals` from `node_modules`. Pass `--signals=<module>` to point at a custom signals loader or local checkout (for example, `examples/load-solid.ts`). Note that [`examples/master-detail.spec.ts`](examples/master-detail.spec.ts) exports both `cleanMasterDetailSpec` (PASS) and `buggyMasterDetailSpec` (expected FAIL with a shrunk counterexample).

`bun run verify:all` runs Lean 4 proofs, Quint models, 3-profile bundle checks, the historical bug benchmark, core MBT, Quint ITF trace replay, examples, and unit tests. Layer 3 Solid.js 2.0 core benchmarks automatically use an optional `ref/solid` checkout (or `SOLIDMATTER_REF_SOLID`) when present.

## Demos

### Static hazard audit and spec scaffolding

Scan an existing Solid.js codebase for reactive concurrency hazards and scaffold a starter `AppSpec`:

![SolidMatter Audit Demo](assets/demo-audit.gif)

### Dual-layer verification: Quint/Apalache and adversarial runtime shrinking

Verify clean and buggy specs against Apalache bounded model checking and live Solid.js 2.0 execution with automatic counterexample shrinking (`22 -> 8` steps):

![SolidMatter Verify Demo](assets/demo-verify.gif)

### Full 3-layer evaluation scorecard

Run `bun run eval` across the App Verifier, Static Hazard Auditor, and Solid.js 2.0 Semantic Core:

![SolidMatter Eval Demo](assets/demo-eval.gif)

## Benchmarks

### Overall 3-layer scorecard

Measured from live runs via `bun run eval` (full raw metadata in [EVAL.md](EVAL.md), total elapsed `98.53 s`, overall status **PASS**):

| Layer / Suite | Measured Result | Elapsed |
| --- | --- | ---: |
| **App Verifier (`src/`)** | 7 specs (3 clean, 4 buggy): **100.0% precision, 100.0% recall, 0.0% FPR** across Quint/Apalache (4 TP / 3 TN) and Runtime MBT (3 TP / 3 TN); shrinking (`22 -> 8`, `5 -> 3`, `13 -> 1`); **3/3 (100.0%)** deterministic replay | 40.80 s |
| **Static Hazard Auditor (`src/audit.ts`)** | 3 fixtures: **TP=6, FP=0, FN=0** (**100.0% precision, 100.0% recall, 100.0% F1**) | 2.90 ms |
| **Lean 4 Proofs (`formal/lean/`)** | **19 theorems** across 3 modules (`HeightDag`, `Reconcile`, `SeatTable`); `0 sorry`, `0 axiom`, `0 native_decide` | 138 ms |
| **Quint Core (`scripts/run-quint.ts`)** | **10 PASS**, **14 witnesses reached**, **14 mutants KILLED**, `0 FAIL` | 46.88 s |
| **C-5 3-Profile Bundles** | **3/3 profiles passed** (`core-only` 182.1 KiB < `core+async` 211.7 KiB < `full-signals` 405.2 KiB); hooks tree-shaken | 115 ms |
| **Historical Solid 2.0 Bugs (`BUG-01`..`BUG-14`)** | **13/14 killed**, `0` false alarms, `1` deferred (web surface) | 4.41 s |
| **Adversarial Core MBT** | **11,000 ops** across 50 seeds (742 quiescent cuts, 1,880 ops/sec, `0` failures) | 5.85 s |
| **Quint ITF-to-JS Replay** | **2 traces** (`HoldVerdict`, `GuessLane`), 12 steps, 36 strict assertions, `0` divergence | 101 ms |

### Real-world 6-repository field test

Hardened static auditor measured across 6 real open-source repositories (plus the `templates/solid-v2` subdirectory) using `bun run src/cli.ts audit <repo> --json`:

| Repository | Role | Files | Primitives (Before -> After) | Hazards (Before -> After) | CLI Latency |
| --- | --- | ---: | ---: | ---: | ---: |
| `codeimage` | Production Solid app | 1,386 | 582 -> 541 | 26 -> 9 | 158.2 ms |
| `metacubexd` | Vue/Nuxt negative control | 335 | 45 -> 0 | 0 -> 0 | 73.1 ms |
| `solid-start` | Official meta-framework | 391 | 133 -> 132 | 42 -> 12 | 69.9 ms |
| `templates` | Official starter templates | 573 | 91 -> 91 | 12 -> 8 | 69.8 ms |
| `templates/solid-v2` | Solid.js 2.0 template subset | 173 | 33 -> 33 | 0 -> 0 | 45.0 ms |
| `solid-site` | Official documentation site | 111 | 61 -> 57 | 1 -> 0 | 73.3 ms |
| `solid-primitives` | Large community monorepo | 1,018 | 2,421 -> 2,382 | 49 -> 8 | 257.3 ms |

Key takeaways:

- Total root-repo hazards dropped from `130` to `37` (`-71.5%`) after import-scope and control-flow hardening.
- The Vue/Nuxt negative control (`metacubexd`) reported `0` Solid primitives and `0` hazards.
- Five of six root repositories scanned in under `160 ms` end-to-end including CLI startup (`45.0 ms` to `257.3 ms` across all targets).
- `codeimage --scaffold` generated a starter `AppSpec` that verified out of the box with both Quint/Apalache (`PASS`) and Adversarial Runtime MBT (`PASS`).

### Detailed benchmark breakdowns

<details>
<summary>App verifier benchmark (7 specs, 100.0% precision and recall)</summary>

| Spec | Class | Quint (Apalache) | Runtime MBT | Shrink (`orig -> shrunk`) | Deterministic Replay |
| --- | --- | --- | --- | ---: | ---: |
| `CleanMasterDetail` | clean | PASS (6136 ms) | PASS (1074 ms) | - | - |
| `BuggyMasterDetail` | buggy | VIOLATION, 6 states (5880 ms) | FAIL (1208 ms) | `22 -> 8` | 100% |
| `CleanOptimisticTodos` | clean | PASS (4813 ms) | PASS (945 ms) | - | - |
| `BuggyOptimisticTodos` | buggy | VIOLATION, 3 states (4719 ms) | FAIL (93 ms) | `5 -> 3` | 100% |
| `CleanSyncCounter` | clean | PASS (4344 ms) | PASS (669 ms) | - | - |
| `BuggyTornDisplay` | buggy | VIOLATION, 2 states (5451 ms) | FAIL (38 ms) | `13 -> 1` | 100% |
| `BuggyVerdictHold` | buggy | VIOLATION, 2 states (5415 ms) | N/A | - | - |

Confusion matrix: Quint `4 TP / 3 TN / 0 FP / 0 FN`; Runtime `3 TP / 3 TN / 0 FP / 0 FN`; `100.0%` precision, `100.0%` recall, `0.0%` FPR; `3/3` replay confirmed.

</details>

<details>
<summary>Static hazard auditor benchmark (3 fixtures, TP=6 FP=0 FN=0)</summary>

| Fixture | Found / Expected | Scan Latency | Result |
| --- | ---: | ---: | --- |
| `examples/sample-solid-app` | 5/5 | 2.04 ms | PASS |
| `clean-multi-component` | 0/0 | 0.24 ms | PASS |
| `mixed-bounded-unbounded` | 1/1 | 0.09 ms | PASS |

Aggregate: `TP=6, FP=0, FN=0`, `100.0%` precision, `100.0%` recall, `100.0%` F1, `2.90 ms` total scan latency.

</details>

<details>
<summary>Historical Solid.js 2.0 bug benchmark (BUG-01..BUG-14, 13/14 killed)</summary>

13/14 killed, 0 false alarms, 1 deferred (web surface), elapsed `4.41 s`:

| Bug | Issue | Rule | Pre-Fix Control | HEAD | Outcome |
| --- | --- | --- | --- | --- | --- |
| `BUG-01` | #5775 | `D-41` | `e3368d8~1` (FAIL caught) | PASS | KILLED |
| `BUG-02` | #5796 | `F-6` | `1e18a6f~1` (FAIL caught) | PASS | KILLED |
| `BUG-03` | #5789 | `F-6` | `aa9ad1e~1` (FAIL caught) | PASS | KILLED |
| `BUG-04` | #5784 | `F-6` | `ff9550b~1` (FAIL caught) | PASS | KILLED |
| `BUG-05` | #5781 | `F-6` | `6276fca~1` (FAIL caught) | PASS | KILLED |
| `BUG-06` | #5774 | `F-1` | `add5e99~1` (FAIL caught) | PASS | KILLED |
| `BUG-07` | #5762 | `D-34` | `2bed5c6~1` (FAIL caught) | PASS | KILLED |
| `BUG-08` | #5724 | `F-1` | `8ec25a7~1` (FAIL caught) | PASS | KILLED |
| `BUG-09` | #5723 | `F-11` | `2cc2fd9~1` (FAIL caught) | PASS | KILLED |
| `BUG-10` | #5704 | `F-11` | `web-surface-deferred` | PASS | DEFERRED |
| `BUG-11` | #5118 | `F-9` | `46286ec~1` (FAIL caught) | PASS | KILLED |
| `BUG-12` | #5760 | `P6` | `dac71fc~1` (FAIL caught) | PASS | KILLED |
| `BUG-13` | FINDING-1 | `O7` | `synthetic-mutation-of-store.ts:2005` (FAIL caught) | PASS | KILLED |
| `BUG-14` | #5685 | `P6` | `a2fe335~1` (FAIL caught) | PASS | KILLED |

</details>

<details>
<summary>C-5 3-profile bundle and tree-shaking matrix</summary>

| Profile | Bundle Size | Guess / Store / Verdict Hooks | Hooks Check | Behavior Check |
| --- | ---: | --- | --- | --- |
| `core-only` | 182.1 KiB (`186,424 B`) | tree-shaken | PASS | PASS |
| `core+async` | 211.7 KiB (`216,774 B`) | tree-shaken | PASS | PASS |
| `full-signals` | 405.2 KiB (`414,954 B`) | present | PASS | PASS |

Core proofs and runtime verification: **Lean 4** (`HeightDag` 8 + `Reconcile` 7 + `SeatTable` 4 = 19 theorems, 0 `sorry`, 0 custom `axiom`, 0 `native_decide`), **Quint Core** (`10 PASS`, `14 witnesses`, `14/14 mutants KILLED`), **Core MBT** (`11,000 ops`, 50 seeds, 742 quiescent cuts, 1,880 ops/s, 0 failures), and **ITF-to-JS Replay** (`HoldVerdict` 6 steps / 12 assertions + `GuessLane` 6 steps / 24 assertions, 0 divergence).

</details>

## Agent skill

AI coding agents can install the SolidMatter skill ([`skills/solidmatter/SKILL.md`](skills/solidmatter/SKILL.md)) to audit Solid.js 2.0 codebases, author `AppSpec` files, run Quint/Apalache and adversarial runtime MBT, and turn shrunk counterexamples into deterministic regression tests:

```bash
npx skills add alfredosdpiii/solidmatter
```

Agents working inside a cloned repository can also read [`skills/solidmatter/SKILL.md`](skills/solidmatter/SKILL.md) directly.

## Architecture

| Layer | Path | Purpose |
| --- | --- | --- |
| Public App Library & CLI | `src/` | `defineAppSpec`, `verifyApp`, static hazard auditor ([`audit.ts`](src/audit.ts)), spec scaffolder ([`scaffold.ts`](src/scaffold.ts)), Quint generator ([`quint-gen.ts`](src/quint-gen.ts)), adversarial runtime runner and shrinker ([`runtime-verify.ts`](src/runtime-verify.ts)), and `solidmatter` CLI ([`cli.ts`](src/cli.ts)). |
| Agent Skill | `skills/solidmatter/` | Decision-oriented workflow guide ([`SKILL.md`](skills/solidmatter/SKILL.md)) for AI coding agents auditing apps, authoring `AppSpec` files, and running verification suites. |
| Quint Core Models | `formal/quint/` | Symbolic models (`HoldVerdict.qnt`, `GuessLane.qnt`) and mutation suites (`*Mutants.qnt`) for Solid.js 2.0 hold/verdict and optimistic-lane semantics. |
| Lean 4 Proofs | `formal/lean/` | Machine-checked theorems (`lake build --wfail`) backing the core reactive contract invariants. |
| Runtime Oracle & Benchmarks | `runtime/`, `benchmarks/` | Isolated watchdog probe runner, trace oracle (`F-1`..`F-9`, `D-34`, `D-41`, `O7`), deterministic core MBT, Quint ITF trace replay, C-5 3-profile bundle verification, the 14-bug historical mutation-kill benchmark (`BUG-01`..`BUG-14`), and the 3-layer evaluation runner (`eval.ts`). |
| Runnable Examples | `examples/` | Clean and buggy specs (`master-detail.spec.ts`, `optimistic-todos.spec.ts`), `sample-solid-app/`, and `run-examples.ts`. |

## License

MIT. See [LICENSE](LICENSE).
