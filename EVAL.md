# SolidMatter Quantitative Evaluation

Generated directly from live runs via `bun run benchmarks/eval.ts --markdown=EVAL.md`.

## Environment

| Property | Value |
| --- | --- |
| Timestamp (UTC) | `2026-12-29T10:43:37.328Z` |
| Mode | `full` |
| Bun | `1.3.14` |
| Platform | `linux-x64` |
| Quint command | `mise exec node@26.12.1 -- quint` |
| Semantic core target | `ref/solid @ 1e18a6f` |
| Total elapsed | `98.53 s` |
| Overall status | **PASS** |

## Layer 1: App Verifier Evaluation (`src/`)

| Spec | Scenario | Class | Quint (Apalache) | Quint Latency | Runtime (Solid 2.0) | Runtime Latency | Shrink (`orig -> shrunk`) | Deterministic Replay | Total |
| --- | --- | --- | --- | ---: | --- | ---: | ---: | ---: | ---: |
| `CleanMasterDetail` | Async master-detail with loading boundary | clean | PASS | 6136 ms | PASS | 1074 ms | - | - | 7211 ms |
| `BuggyMasterDetail` | Stale async overwrite race | buggy | VIOLATION (6 states) | 5880 ms | FAIL | 1208 ms | `22 -> 8` | 100% (confirmed) | 7097 ms |
| `CleanOptimisticTodos` | createOptimistic + store reconcile | clean | PASS | 4813 ms | PASS | 945 ms | - | - | 5758 ms |
| `BuggyOptimisticTodos` | Optimistic store write leak on reject | buggy | VIOLATION (3 states) | 4719 ms | FAIL | 93 ms | `5 -> 3` | 100% (confirmed) | 4817 ms |
| `CleanSyncCounter` | Pure synchronous signal + action | clean | PASS | 4344 ms | PASS | 669 ms | - | - | 5014 ms |
| `BuggyTornDisplay` | Torn plain screen read during hold | buggy | VIOLATION (2 states) | 5451 ms | FAIL | 38 ms | `13 -> 1` | 100% (confirmed) | 5491 ms |
| `BuggyVerdictHold` | Verdict (isPending) frozen behind hold | buggy | VIOLATION (2 states) | 5415 ms | N/A | - | - | - | 5416 ms |

### Layer 1 Classification Summary

| Engine | TP | TN | FP | FN | Precision | Recall | F1 | False Positive Rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Quint (Apalache) | 4 | 3 | 0 | 0 | 100.0% | 100.0% | 100.0% | 0.0% |
| Runtime (Solid 2.0) | 3 | 3 | 0 | 0 | 100.0% | 100.0% | 100.0% | 0.0% |
| Combined | 7 | 6 | 0 | 0 | 100.0% | 100.0% | 100.0% | 0.0% |

Deterministic replay confirmation rate: **3/3 (100.0%)**.

## Layer 2: Static Hazard Auditor Evaluation (`src/audit.ts`)

| Fixture | Description | Files | Found / Expected | TP | FP | FN | Scan Latency | Result |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `examples/sample-solid-app` | 5 distinct Solid 2.0 concurrency & reactivity hazards | 1 | 5/5 | 5 | 0 | 0 | 2.04 ms | PASS |
| `clean-multi-component` | Idiomatic bounded async + generator action + createOptimistic | 1 | 0/0 | 0 | 0 | 0 | 0.24 ms | PASS |
| `mixed-bounded-unbounded` | Scoped per-component check (1 unbounded, 1 bounded sibling) | 1 | 1/1 | 1 | 0 | 0 | 0.09 ms | PASS |

Aggregate auditor metrics: **TP=6, FP=0, FN=0**, **Precision=100.0%**, **Recall=100.0%**, **F1=100.0%** (total scan latency `2.90 ms`).

## Layer 3: Solid.js 2.0 Semantic Core Evaluation

| Suite | Measured Outcome | Elapsed | Status |
| --- | --- | ---: | --- |
| Lean 4 (`lake build --wfail`) | 19 theorems across 3 modules; 0 `sorry`, 0 custom `axiom`, 0 `native_decide` | 138 ms | PASS |
| Quint Core (`scripts/run-quint.ts`) | 10 PASS, 14 witnesses reached, 14 mutants KILLED, 0 FAIL | 46.88 s | PASS |
| C-5 3-Profile Bundles | 3/3 profiles passed; monotonic size order `true` | 115 ms | PASS |
| Historical Bug Benchmark (`BUG-01`..`BUG-14`) | 13/14 killed, 0 false alarms, 1 deferred (web surface) | 4.41 s | PASS |
| Adversarial Stateful MBT | 11,000 ops across 50 seeds (742 quiescent cuts, 1,880 ops/sec, 0 failures) | 5.85 s | PASS |
| Quint ITF-to-JS Replay | 2 traces, 12 steps, 36 strict assertions, 0 divergence | 101 ms | PASS |

### Lean 4 Proof Modules

| Module | Theorems / Lemmas | `sorry` | Custom `axiom` | `native_decide` |
| --- | ---: | ---: | ---: | ---: |
| `formal/lean/SolidMatter/HeightDag.lean` | 8 | 0 | 0 | 0 |
| `formal/lean/SolidMatter/Reconcile.lean` | 7 | 0 | 0 | 0 |
| `formal/lean/SolidMatter/SeatTable.lean` | 4 | 0 | 0 | 0 |

### C-5 3-Profile Bundle Matrix

| Profile | Bundle Size | Guess Hooks | Store Hooks | Verdict Hooks | Hooks Check | Behavior Check |
| --- | ---: | --- | --- | --- | --- | --- |
| `core-only` | 186,424 B (182.1 KiB) | tree-shaken | tree-shaken | tree-shaken | PASS | PASS |
| `core+async` | 216,774 B (211.7 KiB) | tree-shaken | tree-shaken | tree-shaken | PASS | PASS |
| `full-signals` | 414,954 B (405.2 KiB) | present | present | present | PASS | PASS |

### Historical Bug Benchmark (`BUG-01`..`BUG-14`)

| Bug | Issue | Rule | Control | Pre-Fix | HEAD | Outcome |
| --- | --- | --- | --- | --- | --- | --- |
| `BUG-01` | #5775 | `D-41` | `e3368d8~1` | FAIL (caught) | PASS | KILLED |
| `BUG-02` | #5796 | `F-6` | `1e18a6f~1` | FAIL (caught) | PASS | KILLED |
| `BUG-03` | #5789 | `F-6` | `aa9ad1e~1` | FAIL (caught) | PASS | KILLED |
| `BUG-04` | #5784 | `F-6` | `ff9550b~1` | FAIL (caught) | PASS | KILLED |
| `BUG-05` | #5781 | `F-6` | `6276fca~1` | FAIL (caught) | PASS | KILLED |
| `BUG-06` | #5774 | `F-1` | `add5e99~1` | FAIL (caught) | PASS | KILLED |
| `BUG-07` | #5762 | `D-34` | `2bed5c6~1` | FAIL (caught) | PASS | KILLED |
| `BUG-08` | #5724 | `F-1` | `8ec25a7~1` | FAIL (caught) | PASS | KILLED |
| `BUG-09` | #5723 | `F-11` | `2cc2fd9~1` | FAIL (caught) | PASS | KILLED |
| `BUG-10` | #5704 | `F-11` | `web-surface-deferred` | N/A | PASS | DEFERRED |
| `BUG-11` | #5118 | `F-9` | `46286ec~1` | FAIL (caught) | PASS | KILLED |
| `BUG-12` | #5760 | `P6` | `dac71fc~1` | FAIL (caught) | PASS | KILLED |
| `BUG-13` | FINDING-1 | `O7` | `synthetic-mutation-of-store.ts:2005` | FAIL (caught) | PASS | KILLED |
| `BUG-14` | #5685 | `P6` | `a2fe335~1` | FAIL (caught) | PASS | KILLED |

### Quint ITF-to-JS Replay

| Model | Trace Source | Steps Replayed | Strict Assertions | Divergence |
| --- | --- | ---: | ---: | ---: |
| `HoldVerdict` | `quint-itf` | 6 | 12 | 0 |
| `GuessLane` | `quint-itf` | 6 | 24 | 0 |
