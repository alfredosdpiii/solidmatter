# SolidMatter

Formal verification and adversarial model-based testing for Solid.js 2.0 applications and reactive cores.

SolidMatter combines static hazard auditing, symbolic model checking (Quint + Apalache), and adversarial async-schedule runtime fuzzing with automatic counterexample shrinking and executable regression test generation.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Runtime: Bun](https://img.shields.io/badge/Runtime-Bun_1.3-black.svg)](https://bun.sh)
[![Lean 4: 19 Theorems](https://img.shields.io/badge/Lean_4-19_Theorems_(0_sorry)-brightgreen.svg)](EVAL.md)
[![Eval: 100% Precision & Recall](https://img.shields.io/badge/Eval-100%25_Precision_%26_Recall-brightgreen.svg)](EVAL.md)

## Demo

### Static Hazard Audit + Spec Scaffolding

Scan an existing Solid.js codebase for reactive concurrency hazards and auto-scaffold a starter `AppSpec`:

![SolidMatter Audit Demo](assets/demo-audit.gif)

### Dual-Layer Verification: Quint/Apalache + Adversarial Runtime Shrinking

Verify clean and buggy specs against both Apalache bounded model checking and live Solid 2.0 execution with automatic counterexample shrinking (`22 -> 8` steps):

![SolidMatter Verify Demo](assets/demo-verify.gif)

### Full 3-Layer Evaluation Scorecard

Run the live end-to-end evaluation suite (`bun run eval`) across the App Verifier, Static Hazard Auditor, and Solid.js 2.0 Semantic Core:

![SolidMatter Eval Demo](assets/demo-eval.gif)

## Evaluation Summary

Measured from live runs via `bun run eval` (see full breakdown in [EVAL.md](EVAL.md), total elapsed `98.53 s`, overall status **PASS**):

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

Reproduce the full scorecard locally:

```bash
bun run eval
```

## Quick Start

### 1. Audit an existing Solid.js app and scaffold a spec

Scan a Solid project for reactive hazards (`HAZARD-D42`, `HAZARD-D25`, `HAZARD-EFFECT-WRITE`, `HAZARD-RECONCILE-RAW`, `HAZARD-UNBOUNDED-ASYNC`) and generate a starter `AppSpec`:

```bash
bun run src/cli.ts audit <your-solid-app-dir> --scaffold app.spec.ts
```

Try it on the bundled example app:

```bash
bun run src/cli.ts audit examples/sample-solid-app
```

### 2. Define a spec and verify with Quint + adversarial runtime MBT

Declare your app's signals, async sources, actions, screen reads, and invariants with `defineAppSpec`, then run `verifyApp`:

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

`verifyApp` runs two layers:

- **Symbolic verification (`quint: true`)**: Generates a Quint model from the spec and runs Apalache bounded model checking to prove invariants across all interleavings or return a concrete state trace.
- **Adversarial runtime MBT**: Drives the real mounted Solid graph under out-of-order async completion, retries, and optimistic rollbacks, then shrinks any failing trace to a minimal sequence and emits a copy-pasteable `replayCommands` regression test (`result.runtime.counterexample.regressionTest`).

### 3. CLI and Full Verification Suite

Verify a spec file directly from the CLI. By default `solidmatter verify` resolves `@solidjs/signals` from `node_modules`; pass `--signals=<module>` to point at a custom signals loader or local checkout (for example, `examples/load-solid.ts`). Note that `examples/master-detail.spec.ts` exports both `cleanMasterDetailSpec` (PASS) and `buggyMasterDetailSpec` (expected FAIL with a shrunk counterexample):

```bash
bun run src/cli.ts verify examples/master-detail.spec.ts --signals=examples/load-solid.ts --max-steps=8
```

Run the bundled example harness (clean + buggy specs with expected PASS/FAIL assertions):

```bash
bun run verify:examples
```

Run the complete verification pipeline (Lean 4 proofs, Quint models, 3-profile bundle checks, historical bug benchmark, core MBT, Quint ITF trace replay, examples, and unit tests). Layer 3 Solid 2.0 core benchmarks automatically use an optional `ref/solid` checkout (or `SOLIDMATTER_REF_SOLID`) when present:

```bash
bun run verify:all
```

## Architecture

| Layer | Path | Purpose |
| --- | --- | --- |
| Public App Library & CLI | `src/` | `defineAppSpec`, `verifyApp`, Quint generator (`quint-gen.ts`), adversarial runtime runner & shrinker (`runtime-verify.ts`), static hazard auditor & scaffolder (`audit.ts`), and `solidmatter` CLI (`cli.ts`). |
| Quint Core Models | `formal/quint/` | Symbolic models (`HoldVerdict.qnt`, `GuessLane.qnt`) and mutation suites (`*Mutants.qnt`) for Solid 2.0 hold/verdict and optimistic-lane semantics. |
| Lean 4 Proofs | `formal/lean/` | Machine-checked theorems (`lake build --wfail`) backing the core reactive contract invariants. |
| Runtime Oracle & Benchmarks | `runtime/`, `benchmarks/` | Isolated watchdog probe runner, trace oracle (`F-1`..`F-9`, `D-34`, `D-41`, `O7`), deterministic core MBT, Quint ITF trace replay, C-5 3-profile bundle verification, the 14-bug historical mutation-kill benchmark (`BUG-01`..`BUG-14`), and the 3-layer evaluation runner (`eval.ts`). |
| Runnable Examples | `examples/` | Clean and buggy specs (`master-detail.spec.ts`, `optimistic-todos.spec.ts`), `sample-solid-app/`, and `run-examples.ts`. |

## License

MIT. See [LICENSE](LICENSE).
