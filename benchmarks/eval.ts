import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadSolidSignals } from "../examples/load-solid.ts";
import { buggyMasterDetailSpec, cleanMasterDetailSpec } from "../examples/master-detail.spec.ts";
import {
  buggyOptimisticTodosSpec,
  cleanOptimisticTodosSpec,
} from "../examples/optimistic-todos.spec.ts";
import { HEAD_REV, REF_SOLID_DIR } from "../runtime/compiler.ts";
import { runMbtSuite, type MbtRunReport } from "../runtime/mbt.ts";
import { runQuintReplay, type ReplaySummary } from "../runtime/replay-quint.ts";
import {
  auditSolidProject,
  defineAppSpec,
  replayCommands,
  resolveDefaultQuintCommand,
  verifyApp,
  verifyAppWithQuint,
} from "../src/index.ts";
import type {
  AppSpec,
  AuditHazardId,
  PrimitiveDomainValue,
  RuntimeControls,
  SolidSignalsModule,
} from "../src/types.ts";
import { runBugsBenchmark, type BugsBenchmarkReport } from "./bugs.ts";
import { runProfilesBenchmark, type ProfilesReport } from "./profiles.ts";

interface CliOptions {
  markdownPath: string | null;
  json: boolean;
  fast: boolean;
}

interface ClassificationMetrics {
  tp: number;
  tn: number;
  fp: number;
  fn: number;
  precision: number;
  recall: number;
  f1: number;
  fpr: number;
}

interface Layer1CaseSpec {
  spec: AppSpec;
  description: string;
  expectedQuint: "PASS" | "VIOLATION";
  expectedRuntime: "PASS" | "FAIL" | "N/A";
  quintInvariant?: string;
  quintMaxSteps: number;
}

interface Layer1CaseResult {
  name: string;
  description: string;
  expectedQuint: "PASS" | "VIOLATION";
  expectedRuntime: "PASS" | "FAIL" | "N/A";
  quintStatus: "PASS" | "VIOLATION" | "ERROR";
  quintTraceSteps: number;
  quintElapsedMs: number;
  quintMatched: boolean;
  runtimeStatus: "PASS" | "FAIL" | "N/A";
  runtimeSeeds: number;
  runtimeStepsExecuted: number;
  runtimeElapsedMs: number;
  runtimeMatched: boolean;
  shrinkOriginal: number | null;
  shrinkFinal: number | null;
  replayConfirmed: boolean | null;
  totalElapsedMs: number;
  matched: boolean;
}

interface Layer1Report {
  cases: Layer1CaseResult[];
  quintMetrics: ClassificationMetrics;
  runtimeMetrics: ClassificationMetrics;
  combinedMetrics: ClassificationMetrics;
  replayConfirmedCount: number;
  replayTotalCount: number;
  replayRate: number;
  elapsedMs: number;
  allPassed: boolean;
}

interface Layer2FixtureResult {
  name: string;
  description: string;
  filesScanned: number;
  expectedCount: number;
  detectedCount: number;
  tp: number;
  fp: number;
  fn: number;
  detectedIds: AuditHazardId[];
  elapsedMs: number;
  matched: boolean;
}

interface Layer2Report {
  fixtures: Layer2FixtureResult[];
  tp: number;
  fp: number;
  fn: number;
  precision: number;
  recall: number;
  f1: number;
  elapsedMs: number;
  allPassed: boolean;
}

interface LeanFileSummary {
  file: string;
  theorems: number;
  sorryCount: number;
  axiomCount: number;
  nativeDecideCount: number;
}

interface LeanEvalResult {
  buildOk: boolean;
  elapsedMs: number;
  files: LeanFileSummary[];
  totalTheorems: number;
  totalSorry: number;
  totalAxiom: number;
  totalNativeDecide: number;
  passed: boolean;
  error?: string;
}

interface QuintCoreCheckLine {
  label: string;
  status: "PASS" | "KILLED" | "FAIL";
  elapsedMs: number;
}

interface QuintCoreEvalResult {
  fastMode: boolean;
  exitCode: number;
  elapsedMs: number;
  checks: QuintCoreCheckLine[];
  passCount: number;
  mutantKillCount: number;
  failCount: number;
  witnessesReached: number;
  passed: boolean;
}

interface Layer3Report {
  lean: LeanEvalResult;
  quintCore: QuintCoreEvalResult;
  profiles: {
    report: ProfilesReport;
    elapsedMs: number;
    passed: boolean;
  };
  bugs: {
    report: BugsBenchmarkReport;
    elapsedMs: number;
    passed: boolean;
  };
  mbt: {
    report: MbtRunReport;
    opsPerSec: number;
    passed: boolean;
  };
  replay: {
    summary: ReplaySummary;
    totalSteps: number;
    totalAssertions: number;
    totalViolations: number;
    elapsedMs: number;
    passed: boolean;
  };
  elapsedMs: number;
  allPassed: boolean;
}

interface EvalReport {
  generatedAt: string;
  mode: "full" | "fast";
  environment: {
    bunVersion: string;
    platform: string;
    quintCommand: string[];
    refSolidAvailable: boolean;
    headRev: string;
  };
  layer1: Layer1Report;
  layer2: Layer2Report;
  layer3: Layer3Report | null;
  totalElapsedMs: number;
  allPassed: boolean;
}

interface StylePalette {
  bold: (s: string) => string;
  dim: (s: string) => string;
  green: (s: string) => string;
  red: (s: string) => string;
  yellow: (s: string) => string;
  boldGreen: (s: string) => string;
  boldRed: (s: string) => string;
  boldCyan: (s: string) => string;
}

async function measureAsync<T>(fn: () => Promise<T>): Promise<{ value: T; elapsedMs: number }> {
  const startedAt = performance.now();
  const value = await fn();
  return { value, elapsedMs: Math.round(performance.now() - startedAt) };
}

function parseCliOptions(argv: readonly string[]): CliOptions {
  let markdownPath: string | null = null;
  let json = false;
  let fast = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--fast") {
      fast = true;
    } else if (arg.startsWith("--markdown=")) {
      markdownPath = arg.slice("--markdown=".length);
    } else if (arg === "--markdown") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--markdown requires an output file path");
      }
      markdownPath = next;
      i++;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: bun run benchmarks/eval.ts [--markdown=<path>] [--json] [--fast]");
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { markdownPath, json, fast };
}

function tallyClassification(
  samples: readonly { expectedPositive: boolean; actualPositive: boolean }[]
): ClassificationMetrics {
  let tp = 0;
  let tn = 0;
  let fp = 0;
  let fn = 0;
  for (const s of samples) {
    if (s.expectedPositive && s.actualPositive) tp++;
    else if (s.expectedPositive && !s.actualPositive) fn++;
    else if (!s.expectedPositive && s.actualPositive) fp++;
    else tn++;
  }
  const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  const fpr = fp + tn === 0 ? 0 : fp / (fp + tn);
  return { tp, tn, fp, fn, precision, recall, f1, fpr };
}

function buildCleanSyncCounterSpec(): AppSpec {
  return defineAppSpec({
    name: "CleanSyncCounter",
    signals: [{ name: "count", domain: [0, 1, 2], initial: 0 }],
    asyncSources: [],
    actions: [{ name: "setOne", writes: [{ target: "count", value: 1 }], yields: false }],
    screens: [{ name: "view", reads: [{ target: "count", mode: "plain" }] }],
    invariants: [
      {
        name: "ViewMatchesCount",
        description: "Screen view count always equals signal count.",
        checkRuntime: (ctx) => ctx.screens.view?.count === ctx.signals.count,
        quintExpr: "scr_view_count == sig_count",
      },
    ],
    mount: (api: SolidSignalsModule, controls: RuntimeControls) => {
      let getCount!: () => number;
      let setCount!: (v: number) => number;
      let lastView = { count: 0 };
      const dispose = api.createRoot((d) => {
        const [count, _setCount] = api.createSignal<number>(0);
        getCount = count;
        setCount = _setCount;
        api.createRenderEffect(
          () => count(),
          (val) => {
            lastView = { count: val };
            controls.recordPaint("view", lastView);
          }
        );
        return d;
      });
      return {
        writeSignal(name: string, value: PrimitiveDomainValue) {
          if (name === "count") setCount(Number(value));
        },
        readSignals() {
          return { count: getCount() };
        },
        runAction(actionName: string) {
          const actions: Record<string, () => void> = {
            setOne: () => setCount(1),
          };
          actions[actionName]?.();
        },
        readScreens() {
          return { view: { ...lastView } };
        },
        dispose,
      };
    },
  });
}

function buildBuggyTornDisplaySpec(): AppSpec {
  return defineAppSpec({
    ...cleanMasterDetailSpec,
    name: "BuggyTornDisplay",
    invariants: [
      ...cleanMasterDetailSpec.invariants,
      {
        name: "NoTornDisplayDuringHold",
        description: "Plain screen reads must remain paired even while an async flight is pending.",
        checkRuntime: (ctx) => {
          const panel = ctx.screens.panel;
          if (!panel) return true;
          return panel.detail === `detail-${panel.selected}`;
        },
        quintExpr: `scr_panel_detail == expected_detail(reqKey_detail(scr_panel_selected))`,
      },
    ],
    quintFaults: { allowTornDisplay: true },
    mount: (api: SolidSignalsModule, controls: RuntimeControls) => {
      let getSelected!: () => number;
      let setSelected!: (v: number) => number;
      let setDetail!: (v: string) => string;
      let lastPanel = { selected: 1, detail: "detail-1" };
      let latestFetchId = 0;
      let hadFetchRejection = false;

      const startFetch = (nextId: number): void => {
        const fetchId = ++latestFetchId;
        setSelected(nextId);
        // Intentional bug: selected paints immediately while detail stays stale during the async flight.
        void controls
          .deferAsync<string>("detail", { selected: nextId }, `detail-${nextId}`)
          .then(
            (val) => {
              if (fetchId === latestFetchId) {
                setDetail(val);
                api.flush();
              }
            },
            () => {
              hadFetchRejection = true;
            }
          );
      };

      const dispose = api.createRoot((d) => {
        const [selected, _setSelected] = api.createSignal<number>(1);
        const [detail, _setDetail] = api.createSignal<string>("detail-1");
        getSelected = selected;
        setSelected = _setSelected;
        setDetail = _setDetail;

        api.createRenderEffect(
          () => ({ selected: selected(), detail: detail() }),
          (snap) => {
            lastPanel = snap;
            controls.recordPaint("panel", lastPanel);
          }
        );
        return d;
      });

      const actionHandlers: Record<
        string,
        (args?: Record<string, PrimitiveDomainValue>) => Promise<void>
      > = {
        selectItem: async (args) => {
          startFetch(Number(args?.selected ?? 1));
          await controls.yieldAction("selectItem");
        },
      };

      return {
        writeSignal(name: string, value: PrimitiveDomainValue) {
          if (name === "selected") startFetch(Number(value));
        },
        readSignals() {
          return { selected: getSelected() };
        },
        runAction(actionName: string, args?: Record<string, PrimitiveDomainValue>) {
          return actionHandlers[actionName]?.(args);
        },
        refreshSource(sourceName: string) {
          if (sourceName === "detail") startFetch(getSelected());
        },
        readScreens() {
          return { panel: { ...lastPanel } };
        },
        readVerdicts() {
          return { detailPending: false, hadFetchRejection };
        },
        dispose,
      };
    },
  });
}

function buildBuggyVerdictHoldSpec(): AppSpec {
  return defineAppSpec({
    ...cleanMasterDetailSpec,
    name: "BuggyVerdictHold",
    quintFaults: { allowVerdictToHold: true },
  });
}

async function evaluateLayer1Case(
  entry: Layer1CaseSpec,
  signals: SolidSignalsModule
): Promise<Layer1CaseResult> {
  const caseStart = performance.now();
  const quintRes = await verifyAppWithQuint(entry.spec, {
    maxSteps: entry.quintMaxSteps,
    invariant: entry.quintInvariant ?? "AllInvariants",
  });
  const quintMatched = quintRes.status === entry.expectedQuint;

  if (entry.expectedRuntime === "N/A") {
    return {
      name: entry.spec.name,
      description: entry.description,
      expectedQuint: entry.expectedQuint,
      expectedRuntime: "N/A",
      quintStatus: quintRes.status,
      quintTraceSteps: quintRes.counterexample.length,
      quintElapsedMs: quintRes.elapsedMs,
      quintMatched,
      runtimeStatus: "N/A",
      runtimeSeeds: 0,
      runtimeStepsExecuted: 0,
      runtimeElapsedMs: 0,
      runtimeMatched: true,
      shrinkOriginal: null,
      shrinkFinal: null,
      replayConfirmed: null,
      totalElapsedMs: Math.round(performance.now() - caseStart),
      matched: quintMatched,
    };
  }

  const rtRun = await measureAsync(() =>
    verifyApp(entry.spec, {
      signals,
      quint: false,
      runtime: true,
      seeds: 25,
      steps: 30,
    })
  );
  const rt = rtRun.value.runtime!;
  const runtimeStatus: "PASS" | "FAIL" = rt.ok ? "PASS" : "FAIL";
  const runtimeMatched = runtimeStatus === entry.expectedRuntime;

  let shrinkOriginal: number | null = null;
  let shrinkFinal: number | null = null;
  let replayConfirmed: boolean | null = null;

  if (rt.counterexample) {
    shrinkOriginal = rt.counterexample.originalLength;
    shrinkFinal = rt.counterexample.shrunkLength;
    const replayFailure = await replayCommands(entry.spec, signals, rt.counterexample.commands);
    replayConfirmed = replayFailure !== null;
  }

  const matched = quintMatched && runtimeMatched && replayConfirmed !== false;
  return {
    name: entry.spec.name,
    description: entry.description,
    expectedQuint: entry.expectedQuint,
    expectedRuntime: entry.expectedRuntime,
    quintStatus: quintRes.status,
    quintTraceSteps: quintRes.counterexample.length,
    quintElapsedMs: quintRes.elapsedMs,
    quintMatched,
    runtimeStatus,
    runtimeSeeds: rt.seedsRun,
    runtimeStepsExecuted: rt.totalSteps,
    runtimeElapsedMs: rtRun.elapsedMs,
    runtimeMatched,
    shrinkOriginal,
    shrinkFinal,
    replayConfirmed,
    totalElapsedMs: Math.round(performance.now() - caseStart),
    matched,
  };
}

async function runLayer1(signals: SolidSignalsModule): Promise<Layer1Report> {
  const startedAt = performance.now();
  const specs: Layer1CaseSpec[] = [
    {
      spec: cleanMasterDetailSpec,
      description: "Async master-detail with loading boundary",
      expectedQuint: "PASS",
      expectedRuntime: "PASS",
      quintMaxSteps: 8,
    },
    {
      spec: buggyMasterDetailSpec,
      description: "Stale async overwrite race",
      expectedQuint: "VIOLATION",
      expectedRuntime: "FAIL",
      quintMaxSteps: 8,
    },
    {
      spec: cleanOptimisticTodosSpec,
      description: "createOptimistic + store reconcile",
      expectedQuint: "PASS",
      expectedRuntime: "PASS",
      quintMaxSteps: 8,
    },
    {
      spec: buggyOptimisticTodosSpec,
      description: "Optimistic store write leak on reject",
      expectedQuint: "VIOLATION",
      expectedRuntime: "FAIL",
      quintMaxSteps: 8,
    },
    {
      spec: buildCleanSyncCounterSpec(),
      description: "Pure synchronous signal + action",
      expectedQuint: "PASS",
      expectedRuntime: "PASS",
      quintMaxSteps: 6,
    },
    {
      spec: buildBuggyTornDisplaySpec(),
      description: "Torn plain screen read during hold",
      expectedQuint: "VIOLATION",
      expectedRuntime: "FAIL",
      quintMaxSteps: 8,
    },
    {
      spec: buildBuggyVerdictHoldSpec(),
      description: "Verdict (isPending) frozen behind hold",
      expectedQuint: "VIOLATION",
      expectedRuntime: "N/A",
      quintInvariant: "Inv_VerdictNeverHolds",
      quintMaxSteps: 6,
    },
  ];

  const cases: Layer1CaseResult[] = [];
  for (const entry of specs) {
    cases.push(await evaluateLayer1Case(entry, signals));
  }

  const quintSamples = cases.map((c) => ({
    expectedPositive: c.expectedQuint === "VIOLATION",
    actualPositive: c.quintStatus === "VIOLATION",
  }));
  const runtimeSamples = cases
    .filter((c) => c.expectedRuntime !== "N/A")
    .map((c) => ({
      expectedPositive: c.expectedRuntime === "FAIL",
      actualPositive: c.runtimeStatus === "FAIL",
    }));

  const quintMetrics = tallyClassification(quintSamples);
  const runtimeMetrics = tallyClassification(runtimeSamples);
  const combinedMetrics = tallyClassification([...quintSamples, ...runtimeSamples]);

  const replayCases = cases.filter((c) => c.replayConfirmed !== null);
  const replayConfirmedCount = replayCases.filter((c) => c.replayConfirmed).length;
  const replayTotalCount = replayCases.length;
  const replayRate = replayTotalCount === 0 ? 1 : replayConfirmedCount / replayTotalCount;

  return {
    cases,
    quintMetrics,
    runtimeMetrics,
    combinedMetrics,
    replayConfirmedCount,
    replayTotalCount,
    replayRate,
    elapsedMs: Math.round(performance.now() - startedAt),
    allPassed: cases.every((c) => c.matched),
  };
}

function runLayer2(): Layer2Report {
  const startedAt = performance.now();
  const fixtures: Layer2FixtureResult[] = [];

  // Fixture 1: examples/sample-solid-app (5 distinct hazards)
  {
    const sampleDir = resolve(import.meta.dir, "../examples/sample-solid-app");
    const expectedIds = new Set<AuditHazardId>([
      "HAZARD-D42",
      "HAZARD-D25",
      "HAZARD-EFFECT-WRITE",
      "HAZARD-RECONCILE-RAW",
      "HAZARD-UNBOUNDED-ASYNC",
    ]);
    const t0 = performance.now();
    const report = auditSolidProject(sampleDir);
    const elapsedMs = Number((performance.now() - t0).toFixed(2));
    const detectedSet = new Set(report.hazards.map((h) => h.id));
    const tp = [...expectedIds].filter((id) => detectedSet.has(id)).length;
    const fp = report.hazards.filter((h) => !expectedIds.has(h.id)).length;
    const fn = expectedIds.size - tp;
    fixtures.push({
      name: "examples/sample-solid-app",
      description: "5 distinct Solid 2.0 concurrency & reactivity hazards",
      filesScanned: report.filesScanned,
      expectedCount: expectedIds.size,
      detectedCount: report.hazards.length,
      tp,
      fp,
      fn,
      detectedIds: [...detectedSet],
      elapsedMs,
      matched: tp === expectedIds.size && fp === 0 && fn === 0,
    });
  }

  // Fixture 2: Clean multi-component fixture (0 false positives)
  {
    const dir = mkdtempSync(join(tmpdir(), "solidmatter-eval-clean-"));
    try {
      writeFileSync(
        join(dir, "CleanApp.tsx"),
        [
          `import { action, createAsync, createMemo, createOptimistic, createRenderEffect, createSignal, createStore, reconcile } from "@solidjs/signals";`,
          ``,
          `export function UserProfile() {`,
          `  const [userId] = createSignal(1);`,
          `  const profile = createAsync(() => fetch("/api/users/" + userId()));`,
          `  const heading = createMemo(() => "User #" + userId());`,
          `  createRenderEffect(() => heading(), (text) => {`,
          `    document.title = text;`,
          `  });`,
          `  return <Loading fallback="loading">{profile()}</Loading>;`,
          `}`,
          ``,
          `export function OptimisticCounter() {`,
          `  const [store, setStore] = createStore({ count: 0 });`,
          `  const [pending, setPending] = createOptimistic(() => store.count);`,
          `  const increment = action(function* (next: number) {`,
          `    setPending(next);`,
          `    yield fetch("/api/inc", { method: "POST" });`,
          `    setStore(reconcile({ count: next }));`,
          `  });`,
          `  return <button onClick={() => increment(store.count + 1)}>{pending()}</button>;`,
          `}`,
        ].join("\n"),
        "utf8"
      );
      const t0 = performance.now();
      const report = auditSolidProject(dir);
      const elapsedMs = Number((performance.now() - t0).toFixed(2));
      const fp = report.hazards.length;
      fixtures.push({
        name: "clean-multi-component",
        description: "Idiomatic bounded async + generator action + createOptimistic",
        filesScanned: report.filesScanned,
        expectedCount: 0,
        detectedCount: report.hazards.length,
        tp: 0,
        fp,
        fn: 0,
        detectedIds: [...new Set(report.hazards.map((h) => h.id))],
        elapsedMs,
        matched: fp === 0,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Fixture 3: Mixed bounded + unbounded multi-component fixture
  {
    const dir = mkdtempSync(join(tmpdir(), "solidmatter-eval-mixed-"));
    try {
      writeFileSync(
        join(dir, "MixedComponents.tsx"),
        [
          `import { createAsync, createMemo } from "@solidjs/signals";`,
          ``,
          `export function BoundedComponent() {`,
          `  const user = createAsync(() => fetch("/api/user"));`,
          `  return <Loading fallback="loading">{user()}</Loading>;`,
          `}`,
          ``,
          `export function UnboundedComponent() {`,
          `  const details = createMemo(async () => fetch("/api/details"));`,
          `  return <div>{details()}</div>;`,
          `}`,
        ].join("\n"),
        "utf8"
      );
      const t0 = performance.now();
      const report = auditSolidProject(dir);
      const elapsedMs = Number((performance.now() - t0).toFixed(2));
      const exactHit = report.hazards.filter(
        (h) => h.id === "HAZARD-UNBOUNDED-ASYNC" && h.line === 9
      );
      const tp = exactHit.length === 1 ? 1 : 0;
      const fp = report.hazards.length - exactHit.length;
      const fn = 1 - tp;
      fixtures.push({
        name: "mixed-bounded-unbounded",
        description: "Scoped per-component check (1 unbounded, 1 bounded sibling)",
        filesScanned: report.filesScanned,
        expectedCount: 1,
        detectedCount: report.hazards.length,
        tp,
        fp,
        fn,
        detectedIds: [...new Set(report.hazards.map((h) => h.id))],
        elapsedMs,
        matched: tp === 1 && fp === 0 && fn === 0,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const tp = fixtures.reduce((acc, f) => acc + f.tp, 0);
  const fp = fixtures.reduce((acc, f) => acc + f.fp, 0);
  const fn = fixtures.reduce((acc, f) => acc + f.fn, 0);
  const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);

  return {
    fixtures,
    tp,
    fp,
    fn,
    precision,
    recall,
    f1,
    elapsedMs: Number((performance.now() - startedAt).toFixed(2)),
    allPassed: fixtures.every((f) => f.matched),
  };
}

function runLeanEval(): LeanEvalResult {
  const leanDir = resolve(import.meta.dir, "../formal/lean");
  const modDir = join(leanDir, "SolidMatter");
  const startedAt = performance.now();

  const proc = Bun.spawnSync(["lake", "build", "--wfail"], {
    cwd: leanDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const elapsedMs = Math.round(performance.now() - startedAt);
  const buildOk = proc.exitCode === 0;

  const leanFiles = existsSync(modDir)
    ? readdirSync(modDir)
        .filter((f) => f.endsWith(".lean"))
        .sort()
    : [];

  const files: LeanFileSummary[] = leanFiles.map((file) => {
    const raw = readFileSync(join(modDir, file), "utf8");
    const stripped = raw.replace(/\/-[\s\S]*?-\//g, "").replace(/--.*$/gm, "");
    const theorems = (stripped.match(/^\s*(?:theorem|lemma)\s+\S+/gm) ?? []).length;
    const sorryCount = (stripped.match(/\bsorry\b/g) ?? []).length;
    const axiomCount = (stripped.match(/^\s*axiom\b/gm) ?? []).length;
    const nativeDecideCount = (stripped.match(/\bnative_decide\b/g) ?? []).length;
    return { file, theorems, sorryCount, axiomCount, nativeDecideCount };
  });

  const totalTheorems = files.reduce((s, f) => s + f.theorems, 0);
  const totalSorry = files.reduce((s, f) => s + f.sorryCount, 0);
  const totalAxiom = files.reduce((s, f) => s + f.axiomCount, 0);
  const totalNativeDecide = files.reduce((s, f) => s + f.nativeDecideCount, 0);
  const passed =
    buildOk &&
    totalTheorems > 0 &&
    totalSorry === 0 &&
    totalAxiom === 0 &&
    totalNativeDecide === 0;

  return {
    buildOk,
    elapsedMs,
    files,
    totalTheorems,
    totalSorry,
    totalAxiom,
    totalNativeDecide,
    passed,
    error: buildOk ? undefined : proc.stderr.toString().trim() || proc.stdout.toString().trim(),
  };
}

function runQuintCoreEval(fastMode: boolean): QuintCoreEvalResult {
  const repoRoot = resolve(import.meta.dir, "..");
  const args = ["bun", "run", "scripts/run-quint.ts", ...(fastMode ? ["--fast"] : [])];
  const startedAt = performance.now();
  const proc = Bun.spawnSync(args, {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  const elapsedMs = Math.round(performance.now() - startedAt);
  const stdout = proc.stdout.toString();

  const checks: QuintCoreCheckLine[] = [];
  let witnessesReached = 0;

  for (const line of stdout.split("\n")) {
    const match = line.match(/^(.+?)\s+(PASS|KILLED|FAIL)\s+(\d+)\s+ms\s*$/);
    if (!match) continue;
    const label = match[1]!.trim();
    const status = match[2] as "PASS" | "KILLED" | "FAIL";
    checks.push({ label, status, elapsedMs: Number(match[3]) });
    if (status === "PASS") {
      const wMatch = label.match(/\+\s*(\d+)\s+witnesses/);
      if (wMatch?.[1]) witnessesReached += Number(wMatch[1]);
    }
  }

  const passCount = checks.filter((c) => c.status === "PASS").length;
  const mutantKillCount = checks.filter((c) => c.status === "KILLED").length;
  const failCount = checks.filter((c) => c.status === "FAIL").length;
  const passed = proc.exitCode === 0 && failCount === 0 && checks.length > 0;

  return {
    fastMode,
    exitCode: proc.exitCode,
    elapsedMs,
    checks,
    passCount,
    mutantKillCount,
    failCount,
    witnessesReached,
    passed,
  };
}

async function runLayer3(fastMode: boolean): Promise<Layer3Report> {
  const startedAt = performance.now();

  const lean = runLeanEval();
  const quintCore = runQuintCoreEval(fastMode);
  const profRun = await measureAsync(() => runProfilesBenchmark(HEAD_REV));
  const bugsRun = await measureAsync(() => runBugsBenchmark(HEAD_REV));
  const mbtReport = await runMbtSuite({ rev: HEAD_REV, seeds: 50, opsPerSeed: 220 });
  const replayRun = await measureAsync(() => runQuintReplay(HEAD_REV));

  let totalSteps = 0;
  let totalAssertions = 0;
  let totalViolations = 0;
  for (const r of replayRun.value.results) {
    totalSteps += r.stepsReplayed;
    totalAssertions += r.strictAssertions;
    totalViolations += r.violations.length;
  }

  const profiles = {
    report: profRun.value,
    elapsedMs: profRun.elapsedMs,
    passed: profRun.value.allPassed && profRun.value.sizeOrderOk,
  };
  const bugs = {
    report: bugsRun.value,
    elapsedMs: bugsRun.elapsedMs,
    passed:
      bugsRun.value.falseAlarms === 0 &&
      bugsRun.value.killedCount === bugsRun.value.totalCount - bugsRun.value.deferredCount,
  };
  const mbt = {
    report: mbtReport,
    opsPerSec:
      mbtReport.elapsedMs > 0
        ? Math.round(mbtReport.totalOps / (mbtReport.elapsedMs / 1000))
        : mbtReport.totalOps,
    passed: mbtReport.failures.length === 0 && mbtReport.totalOps >= 10_000,
  };
  const replay = {
    summary: replayRun.value,
    totalSteps,
    totalAssertions,
    totalViolations,
    elapsedMs: replayRun.elapsedMs,
    passed: replayRun.value.allPassed && totalViolations === 0,
  };

  return {
    lean,
    quintCore,
    profiles,
    bugs,
    mbt,
    replay,
    elapsedMs: Math.round(performance.now() - startedAt),
    allPassed:
      lean.passed &&
      quintCore.passed &&
      profiles.passed &&
      bugs.passed &&
      mbt.passed &&
      replay.passed,
  };
}

function makeStyle(useColor: boolean): StylePalette {
  const wrap = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
  return {
    bold: wrap("1"),
    dim: wrap("2"),
    green: wrap("32"),
    red: wrap("31"),
    yellow: wrap("33"),
    boldGreen: wrap("1;32"),
    boldRed: wrap("1;31"),
    boldCyan: wrap("1;36"),
  };
}

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

function renderTerminalTable(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  aligns: readonly ("left" | "right")[] = []
): string {
  const widths = headers.map((h, col) =>
    Math.max(
      stripAnsi(h).length,
      ...rows.map((r) => stripAnsi(r[col] ?? "").length)
    )
  );
  const top = `┌${widths.map((w) => "─".repeat(w + 2)).join("┬")}┐`;
  const mid = `├${widths.map((w) => "─".repeat(w + 2)).join("┼")}┤`;
  const bot = `└${widths.map((w) => "─".repeat(w + 2)).join("┴")}┘`;
  const formatRow = (cells: readonly string[]) =>
    `│ ${cells
      .map((cell, i) => {
        const pad = Math.max(0, widths[i]! - stripAnsi(cell).length);
        return (aligns[i] ?? "left") === "right"
          ? `${" ".repeat(pad)}${cell}`
          : `${cell}${" ".repeat(pad)}`;
      })
      .join(" │ ")} │`;

  return [top, formatRow(headers), mid, ...rows.map(formatRow), bot].join("\n");
}

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

function fmtMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms} ms`;
}

function formatLayer1Terminal(l1: Layer1Report, c: StylePalette): string[] {
  const badge = l1.allPassed ? c.boldGreen("PASS") : c.boldRed("FAIL");
  const rows = l1.cases.map((r) => {
    const qText = r.quintMatched ? c.green(r.quintStatus) : c.red(r.quintStatus);
    const rtText =
      r.runtimeStatus === "N/A"
        ? c.dim("N/A")
        : r.runtimeMatched
          ? `${c.green(r.runtimeStatus)} (${r.runtimeElapsedMs} ms)`
          : `${c.red(r.runtimeStatus)} (${r.runtimeElapsedMs} ms)`;
    const shrinkText =
      r.shrinkOriginal !== null && r.shrinkFinal !== null
        ? `${r.shrinkOriginal} -> ${r.shrinkFinal}`
        : c.dim("-");
    const replayText =
      r.replayConfirmed === null
        ? c.dim("-")
        : r.replayConfirmed
          ? c.green("100%")
          : c.red("FAIL");
    return [
      r.name,
      r.expectedQuint === "VIOLATION" ? "buggy" : "clean",
      `${qText} (${r.quintElapsedMs} ms)`,
      rtText,
      shrinkText,
      replayText,
      `${r.totalElapsedMs} ms`,
    ];
  });
  const qm = l1.quintMetrics;
  const rm = l1.runtimeMetrics;
  const cm = l1.combinedMetrics;
  return [
    `${c.bold("Layer 1: App Verifier Evaluation (src/)")}  ${badge}  ${c.dim(fmtMs(l1.elapsedMs))}`,
    renderTerminalTable(
      ["Spec", "Class", "Quint (Apalache)", "Runtime (Solid 2.0)", "Shrink", "Replay", "Total"],
      rows,
      ["left", "left", "left", "left", "right", "right", "right"]
    ),
    `  Quint    TP=${qm.tp} TN=${qm.tn} FP=${qm.fp} FN=${qm.fn} | Precision=${pct(qm.precision)} Recall=${pct(qm.recall)} F1=${pct(qm.f1)} FPR=${pct(qm.fpr)}`,
    `  Runtime  TP=${rm.tp} TN=${rm.tn} FP=${rm.fp} FN=${rm.fn} | Precision=${pct(rm.precision)} Recall=${pct(rm.recall)} F1=${pct(rm.f1)} FPR=${pct(rm.fpr)} | Replay=${l1.replayConfirmedCount}/${l1.replayTotalCount} (${pct(l1.replayRate)})`,
    `  Combined TP=${cm.tp} TN=${cm.tn} FP=${cm.fp} FN=${cm.fn} | Precision=${pct(cm.precision)} Recall=${pct(cm.recall)} F1=${pct(cm.f1)} FPR=${pct(cm.fpr)}`,
    "",
  ];
}

function formatLayer2Terminal(l2: Layer2Report, c: StylePalette): string[] {
  const badge = l2.allPassed ? c.boldGreen("PASS") : c.boldRed("FAIL");
  const rows = l2.fixtures.map((f) => [
    f.name,
    String(f.filesScanned),
    `${f.detectedCount}/${f.expectedCount}`,
    String(f.tp),
    String(f.fp),
    String(f.fn),
    `${f.elapsedMs.toFixed(2)} ms`,
    f.matched ? c.boldGreen("PASS") : c.boldRed("FAIL"),
  ]);
  return [
    `${c.bold("Layer 2: Static Hazard Auditor (src/audit.ts)")}  ${badge}  ${c.dim(`${l2.elapsedMs.toFixed(2)} ms`)}`,
    renderTerminalTable(
      ["Fixture", "Files", "Found/Exp", "TP", "FP", "FN", "Latency", "Result"],
      rows,
      ["left", "right", "right", "right", "right", "right", "right", "left"]
    ),
    `  Aggregate TP=${l2.tp} FP=${l2.fp} FN=${l2.fn} | Precision=${pct(l2.precision)} Recall=${pct(l2.recall)} F1=${pct(l2.f1)}`,
    "",
  ];
}

function formatLayer3Terminal(l3: Layer3Report, headRev: string, c: StylePalette): string[] {
  const badge = (ok: boolean) => (ok ? c.boldGreen("PASS") : c.boldRed("FAIL"));
  const rows: string[][] = [
    [
      "Lean 4 Proofs",
      `${l3.lean.totalTheorems} theorems (${l3.lean.files.length} files), ${l3.lean.totalSorry} sorry / ${l3.lean.totalAxiom} axiom / ${l3.lean.totalNativeDecide} native_decide`,
      fmtMs(l3.lean.elapsedMs),
      badge(l3.lean.passed),
    ],
    [
      `Quint Core${l3.quintCore.fastMode ? " (--fast)" : ""}`,
      `${l3.quintCore.passCount} PASS, ${l3.quintCore.witnessesReached} witnesses, ${l3.quintCore.mutantKillCount} mutants KILLED, ${l3.quintCore.failCount} FAIL`,
      fmtMs(l3.quintCore.elapsedMs),
      badge(l3.quintCore.passed),
    ],
    [
      "C-5 3-Profile Bundles",
      l3.profiles.report.results.map((r) => `${r.profile}=${r.bundle.sizeBytes}B`).join(" < "),
      fmtMs(l3.profiles.elapsedMs),
      badge(l3.profiles.passed),
    ],
    [
      "Historical Bugs (BUG-01..14)",
      `${l3.bugs.report.killedCount}/${l3.bugs.report.totalCount} killed, ${l3.bugs.report.falseAlarms} false alarms, ${l3.bugs.report.deferredCount} deferred`,
      fmtMs(l3.bugs.elapsedMs),
      badge(l3.bugs.passed),
    ],
    [
      "Adversarial Stateful MBT",
      `${l3.mbt.report.totalOps.toLocaleString("en-US")} ops / ${l3.mbt.report.seeds} seeds, ${l3.mbt.report.quiescentChecks.toLocaleString("en-US")} cuts, ${l3.mbt.opsPerSec.toLocaleString("en-US")} ops/s, ${l3.mbt.report.failures.length} failures`,
      fmtMs(l3.mbt.report.elapsedMs),
      badge(l3.mbt.passed),
    ],
    [
      "Quint ITF-to-JS Replay",
      `${l3.replay.summary.results.length} traces, ${l3.replay.totalSteps} steps, ${l3.replay.totalAssertions} assertions, ${l3.replay.totalViolations} divergence`,
      fmtMs(l3.replay.elapsedMs),
      badge(l3.replay.passed),
    ],
  ];
  return [
    `${c.bold(`Layer 3: Solid.js 2.0 Semantic Core (${headRev})`)}  ${badge(l3.allPassed)}  ${c.dim(fmtMs(l3.elapsedMs))}`,
    renderTerminalTable(["Component", "Measured Outcome", "Elapsed", "Status"], rows, [
      "left",
      "left",
      "right",
      "left",
    ]),
    "",
  ];
}

function renderTerminalReport(report: EvalReport): string {
  const colorForced = process.env.FORCE_COLOR === "1";
  const colorDisabled = Boolean(process.env.NO_COLOR);
  const useColor = !colorDisabled && (Boolean(process.stdout.isTTY) || colorForced);
  const c = makeStyle(useColor);
  const overall = report.allPassed ? c.boldGreen("ALL GATES PASSED") : c.boldRed("FAILED");

  const lines: string[] = [
    c.boldCyan("SolidMatter Quantitative Evaluation Scorecard"),
    c.dim(
      `Generated ${report.generatedAt} | Mode: ${report.mode} | Bun ${report.environment.bunVersion} | Quint: ${report.environment.quintCommand.join(" ")}`
    ),
    "",
    ...formatLayer1Terminal(report.layer1, c),
    ...formatLayer2Terminal(report.layer2, c),
    ...(report.layer3
      ? formatLayer3Terminal(report.layer3, report.environment.headRev, c)
      : [c.yellow("Layer 3: Skipped (ref/solid not present at resolved REF_SOLID_DIR)"), ""]),
    `${c.bold("Overall Result:")} ${overall}  ${c.dim(`Total elapsed ${fmtMs(report.totalElapsedMs)}`)}`,
  ];
  return lines.join("\n");
}

function formatLayer1Markdown(l1: Layer1Report): string[] {
  const lines: string[] = [
    "## Layer 1: App Verifier Evaluation (`src/`)",
    "",
    "| Spec | Scenario | Class | Quint (Apalache) | Quint Latency | Runtime (Solid 2.0) | Runtime Latency | Shrink (`orig -> shrunk`) | Deterministic Replay | Total |",
    "| --- | --- | --- | --- | ---: | --- | ---: | ---: | ---: | ---: |",
  ];
  for (const r of l1.cases) {
    const shrinkCell =
      r.shrinkOriginal !== null && r.shrinkFinal !== null
        ? `\`${r.shrinkOriginal} -> ${r.shrinkFinal}\``
        : "-";
    const replayCell =
      r.replayConfirmed === null ? "-" : r.replayConfirmed ? "100% (confirmed)" : "FAIL";
    const quintCell =
      r.quintStatus === "VIOLATION"
        ? `VIOLATION (${r.quintTraceSteps} states)`
        : r.quintStatus;
    const rtLatency = r.runtimeStatus === "N/A" ? "-" : `${r.runtimeElapsedMs} ms`;
    lines.push(
      `| \`${r.name}\` | ${r.description} | ${r.expectedQuint === "VIOLATION" ? "buggy" : "clean"} | ${quintCell} | ${r.quintElapsedMs} ms | ${r.runtimeStatus} | ${rtLatency} | ${shrinkCell} | ${replayCell} | ${r.totalElapsedMs} ms |`
    );
  }
  const qm = l1.quintMetrics;
  const rm = l1.runtimeMetrics;
  const cm = l1.combinedMetrics;
  lines.push(
    "",
    "### Layer 1 Classification Summary",
    "",
    "| Engine | TP | TN | FP | FN | Precision | Recall | F1 | False Positive Rate |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    `| Quint (Apalache) | ${qm.tp} | ${qm.tn} | ${qm.fp} | ${qm.fn} | ${pct(qm.precision)} | ${pct(qm.recall)} | ${pct(qm.f1)} | ${pct(qm.fpr)} |`,
    `| Runtime (Solid 2.0) | ${rm.tp} | ${rm.tn} | ${rm.fp} | ${rm.fn} | ${pct(rm.precision)} | ${pct(rm.recall)} | ${pct(rm.f1)} | ${pct(rm.fpr)} |`,
    `| Combined | ${cm.tp} | ${cm.tn} | ${cm.fp} | ${cm.fn} | ${pct(cm.precision)} | ${pct(cm.recall)} | ${pct(cm.f1)} | ${pct(cm.fpr)} |`,
    "",
    `Deterministic replay confirmation rate: **${l1.replayConfirmedCount}/${l1.replayTotalCount} (${pct(l1.replayRate)})**.`,
    ""
  );
  return lines;
}

function formatLayer2Markdown(l2: Layer2Report): string[] {
  const lines: string[] = [
    "## Layer 2: Static Hazard Auditor Evaluation (`src/audit.ts`)",
    "",
    "| Fixture | Description | Files | Found / Expected | TP | FP | FN | Scan Latency | Result |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const f of l2.fixtures) {
    lines.push(
      `| \`${f.name}\` | ${f.description} | ${f.filesScanned} | ${f.detectedCount}/${f.expectedCount} | ${f.tp} | ${f.fp} | ${f.fn} | ${f.elapsedMs.toFixed(2)} ms | ${f.matched ? "PASS" : "FAIL"} |`
    );
  }
  lines.push(
    "",
    `Aggregate auditor metrics: **TP=${l2.tp}, FP=${l2.fp}, FN=${l2.fn}**, **Precision=${pct(l2.precision)}**, **Recall=${pct(l2.recall)}**, **F1=${pct(l2.f1)}** (total scan latency \`${l2.elapsedMs.toFixed(2)} ms\`).`,
    ""
  );
  return lines;
}

function formatLayer3Markdown(l3: Layer3Report): string[] {
  const profilePasses = l3.profiles.report.results.filter((r) => r.hooksOk && r.behaviorOk).length;
  const lines: string[] = [
    "## Layer 3: Solid.js 2.0 Semantic Core Evaluation",
    "",
    "| Suite | Measured Outcome | Elapsed | Status |",
    "| --- | --- | ---: | --- |",
    `| Lean 4 (\`lake build --wfail\`) | ${l3.lean.totalTheorems} theorems across ${l3.lean.files.length} modules; ${l3.lean.totalSorry} \`sorry\`, ${l3.lean.totalAxiom} custom \`axiom\`, ${l3.lean.totalNativeDecide} \`native_decide\` | ${fmtMs(l3.lean.elapsedMs)} | ${l3.lean.passed ? "PASS" : "FAIL"} |`,
    `| Quint Core (\`scripts/run-quint.ts\`${l3.quintCore.fastMode ? " `--fast`" : ""}) | ${l3.quintCore.passCount} PASS, ${l3.quintCore.witnessesReached} witnesses reached, ${l3.quintCore.mutantKillCount} mutants KILLED, ${l3.quintCore.failCount} FAIL | ${fmtMs(l3.quintCore.elapsedMs)} | ${l3.quintCore.passed ? "PASS" : "FAIL"} |`,
    `| C-5 3-Profile Bundles | ${profilePasses}/${l3.profiles.report.results.length} profiles passed; monotonic size order \`${l3.profiles.report.sizeOrderOk}\` | ${fmtMs(l3.profiles.elapsedMs)} | ${l3.profiles.passed ? "PASS" : "FAIL"} |`,
    `| Historical Bug Benchmark (\`BUG-01\`..\`BUG-14\`) | ${l3.bugs.report.killedCount}/${l3.bugs.report.totalCount} killed, ${l3.bugs.report.falseAlarms} false alarms, ${l3.bugs.report.deferredCount} deferred (web surface) | ${fmtMs(l3.bugs.elapsedMs)} | ${l3.bugs.passed ? "PASS" : "FAIL"} |`,
    `| Adversarial Stateful MBT | ${l3.mbt.report.totalOps.toLocaleString("en-US")} ops across ${l3.mbt.report.seeds} seeds (${l3.mbt.report.quiescentChecks.toLocaleString("en-US")} quiescent cuts, ${l3.mbt.opsPerSec.toLocaleString("en-US")} ops/sec, ${l3.mbt.report.failures.length} failures) | ${fmtMs(l3.mbt.report.elapsedMs)} | ${l3.mbt.passed ? "PASS" : "FAIL"} |`,
    `| Quint ITF-to-JS Replay | ${l3.replay.summary.results.length} traces, ${l3.replay.totalSteps} steps, ${l3.replay.totalAssertions} strict assertions, ${l3.replay.totalViolations} divergence | ${fmtMs(l3.replay.elapsedMs)} | ${l3.replay.passed ? "PASS" : "FAIL"} |`,
    "",
    "### Lean 4 Proof Modules",
    "",
    "| Module | Theorems / Lemmas | `sorry` | Custom `axiom` | `native_decide` |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...l3.lean.files.map(
      (f) =>
        `| \`formal/lean/SolidMatter/${f.file}\` | ${f.theorems} | ${f.sorryCount} | ${f.axiomCount} | ${f.nativeDecideCount} |`
    ),
    "",
    "### C-5 3-Profile Bundle Matrix",
    "",
    "| Profile | Bundle Size | Guess Hooks | Store Hooks | Verdict Hooks | Hooks Check | Behavior Check |",
    "| --- | ---: | --- | --- | --- | --- | --- |",
    ...l3.profiles.report.results.map(
      (r) =>
        `| \`${r.profile}\` | ${r.bundle.sizeBytes.toLocaleString("en-US")} B (${(r.bundle.sizeBytes / 1024).toFixed(1)} KiB) | ${r.bundle.hasGuessHooks ? "present" : "tree-shaken"} | ${r.bundle.hasStoreHooks ? "present" : "tree-shaken"} | ${r.bundle.hasVerdictHooks ? "present" : "tree-shaken"} | ${r.hooksOk ? "PASS" : "FAIL"} | ${r.behaviorOk ? "PASS" : "FAIL"} |`
    ),
    "",
    "### Historical Bug Benchmark (`BUG-01`..`BUG-14`)",
    "",
    "| Bug | Issue | Rule | Control | Pre-Fix | HEAD | Outcome |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...l3.bugs.report.results.map((b) => {
      const deferred = b.controlKind === "web-surface-deferred";
      const outcome = deferred ? "DEFERRED" : b.killed ? "KILLED" : "MISSED";
      const preFix = deferred ? "N/A" : b.preFixFailed ? "FAIL (caught)" : "PASS";
      return `| \`${b.id}\` | ${b.issue} | \`${b.rule}\` | \`${b.controlLabel}\` | ${preFix} | ${b.postFixPassed ? "PASS" : "FAIL"} | ${outcome} |`;
    }),
    "",
    "### Quint ITF-to-JS Replay",
    "",
    "| Model | Trace Source | Steps Replayed | Strict Assertions | Divergence |",
    "| --- | --- | ---: | ---: | ---: |",
    ...l3.replay.summary.results.map(
      (r) =>
        `| \`${r.model}\` | \`${r.source}\` | ${r.stepsReplayed} | ${r.strictAssertions} | ${r.violations.length} |`
    ),
    "",
  ];
  return lines;
}

function renderMarkdownReport(report: EvalReport): string {
  const coreTarget = report.environment.refSolidAvailable
    ? `ref/solid @ ${report.environment.headRev}`
    : "not present";
  return [
    "# SolidMatter Quantitative Evaluation",
    "",
    "Generated directly from live runs via `bun run benchmarks/eval.ts --markdown=EVAL.md`.",
    "",
    "## Environment",
    "",
    "| Property | Value |",
    "| --- | --- |",
    `| Timestamp (UTC) | \`${report.generatedAt}\` |`,
    `| Mode | \`${report.mode}\` |`,
    `| Bun | \`${report.environment.bunVersion}\` |`,
    `| Platform | \`${report.environment.platform}\` |`,
    `| Quint command | \`${report.environment.quintCommand.join(" ")}\` |`,
    `| Semantic core target | \`${coreTarget}\` |`,
    `| Total elapsed | \`${fmtMs(report.totalElapsedMs)}\` |`,
    `| Overall status | **${report.allPassed ? "PASS" : "FAIL"}** |`,
    "",
    ...formatLayer1Markdown(report.layer1),
    ...formatLayer2Markdown(report.layer2),
    ...(report.layer3
      ? formatLayer3Markdown(report.layer3)
      : [
          "## Layer 3: Solid.js 2.0 Semantic Core Evaluation",
          "",
          "Skipped because `ref/solid` is not present in this checkout.",
          "",
        ]),
  ].join("\n");
}

export async function runEvaluation(opts: { fast?: boolean } = {}): Promise<EvalReport> {
  const fastMode = Boolean(opts.fast);
  const startedAt = performance.now();
  const signals = await loadSolidSignals();
  const quintCommand = resolveDefaultQuintCommand();
  const refSolidAvailable = existsSync(REF_SOLID_DIR);

  const layer1 = await runLayer1(signals);
  const layer2 = runLayer2();
  const layer3 = refSolidAvailable ? await runLayer3(fastMode) : null;

  const allPassed =
    layer1.allPassed && layer2.allPassed && (layer3 ? layer3.allPassed : true);

  return {
    generatedAt: new Date().toISOString(),
    mode: fastMode ? "fast" : "full",
    environment: {
      bunVersion: Bun.version,
      platform: `${process.platform}-${process.arch}`,
      quintCommand,
      refSolidAvailable,
      headRev: HEAD_REV,
    },
    layer1,
    layer2,
    layer3,
    totalElapsedMs: Math.round(performance.now() - startedAt),
    allPassed,
  };
}

if (import.meta.main) {
  const opts = parseCliOptions(process.argv.slice(2));
  const report = await runEvaluation({ fast: opts.fast });

  if (opts.markdownPath) {
    const outPath = resolve(opts.markdownPath);
    writeFileSync(outPath, renderMarkdownReport(report), "utf8");
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(renderTerminalReport(report));
    if (opts.markdownPath) {
      console.log(`\nWrote Markdown report to ${opts.markdownPath}`);
    }
  }

  if (!report.allPassed) {
    process.exit(1);
  }
}
