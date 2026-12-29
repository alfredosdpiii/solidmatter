import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { runBugsBenchmark } from "../benchmarks/bugs.js";
import { runProfilesBenchmark } from "../benchmarks/profiles.js";
import { compileSignals, HEAD_REV } from "../runtime/compiler.js";
import { TraceRecorder } from "../runtime/driver.js";
import { runMbtSuite } from "../runtime/mbt.js";
import {
  checkDisplayAheadImmediate,
  checkErrorRecovery,
  checkGuessDiscipline,
  checkNoTearing,
  checkQuiescenceClean,
  checkStoreViewParity,
  checkTraceInvariants
} from "../runtime/oracle.js";
import { runQuintReplay, unwrapItfValue } from "../runtime/replay-quint.js";
import { classifyFailure, runIsolatedProbe } from "../runtime/watchdog.js";
import { loadSolidSignals } from "../examples/load-solid.ts";
import { buggyMasterDetailSpec, cleanMasterDetailSpec } from "../examples/master-detail.spec.ts";
import {
  auditSolidProject,
  defineAppSpec,
  emitRegressionTest,
  generateQuintModel,
  resolveDefaultQuintCommand,
  scaffoldSpecFromAudit,
  verifyApp,
  verifyAppWithQuint,
} from "../src/index.ts";

describe("oracle rule assertions", () => {
  test("detects torn frames, stalled display-ahead, uncleared verdicts, and store drift", () => {
    const rec = new TraceRecorder({ id: "oracle-unit", profile: "full-signals" });
    rec.recordPaint("id", 3);
    rec.recordPaint("title", "E");
    rec.recordVerdict("busy", true);
    const cut = rec.commitCut(0);

    const tear = checkNoTearing(cut, [
      { name: "id matches title", check: v => (v.id === 3 ? v.title === "C" : true) }
    ]);
    expect(tear.length).toBe(1);
    expect(tear[0].rule).toBe("F-1");

    const displayAhead = checkDisplayAheadImmediate(cut, [
      { leafId: "busy", expected: false, kind: "verdict", label: "busy verdict" }
    ]);
    expect(displayAhead.length).toBe(1);
    expect(displayAhead[0].rule).toBe("F-6");

    const quiet = checkQuiescenceClean(cut, rec.events, { expectedVerdicts: { busy: false } });
    expect(quiet.some(v => v.rule === "F-9")).toBe(true);

    const errRec = checkErrorRecovery(cut, "id", 4);
    expect(errRec.length).toBe(1);
    expect(errRec[0].rule).toBe("D-41");

    const guess = checkGuessDiscipline({ cut, mustRemainLive: true, isLive: false });
    expect(guess.length).toBe(1);
    expect(guess[0].rule).toBe("D-34");

    const store = checkStoreViewParity(99, 1, "s.a");
    expect(store.length).toBe(1);
    expect(store[0].rule).toBe("O7");
  });

  test("passes clean trace and flags overflow events", () => {
    const rec = new TraceRecorder({ id: "oracle-clean", profile: "core-only" });
    rec.recordPaint("sel", 2);
    rec.recordPaint("derived", 20);
    rec.recordVerdict("busy", false);
    rec.commitCut(0);

    const cleanReport = checkTraceInvariants(rec.toTraceRun(), {
      coupled: [{ name: "derived=sel*10", check: v => v.derived === Number(v.sel) * 10 }],
      quiescence: { expectedVisible: { sel: 2, derived: 20 }, expectedVerdicts: { busy: false } }
    });
    expect(cleanReport.ok).toBe(true);

    rec.recordOverflow("runaway flush");
    const overflowReport = checkTraceInvariants(rec.toTraceRun());
    expect(overflowReport.ok).toBe(false);
    expect(overflowReport.violations.some(v => v.rule === "P6")).toBe(true);
  });
});

describe("watchdog subprocess isolation", () => {
  test("distinguishes ok, dev_flush_overflow, and timeout cleanly", async () => {
    const bundle = await compileSignals({ rev: HEAD_REV, profile: "core-only" });

    const ok = await runIsolatedProbe(
      bundle.path,
      `const [a, setA] = S.createSignal(1); setA(7); S.flush(); return { a: a() };`,
      2000
    );
    expect(ok.status).toBe("ok");
    expect(ok.data).toEqual({ a: 7 });

    const timedOut = await runIsolatedProbe(bundle.path, `while (true) {}`, 250);
    expect(timedOut.status).toBe("timeout");

    const classified = classifyFailure("", "Error: Potential Infinite Loop Detected. Kept alive by scheduled work");
    expect(classified.status).toBe("dev_flush_overflow");
  });
});

describe("C-5 3-profile bundle verification", () => {
  test("verifies hook tree-shaking, size monotonicity, and behavior across all 3 profiles", async () => {
    const report = await runProfilesBenchmark(HEAD_REV);
    expect(report.allPassed).toBe(true);
    expect(report.sizeOrderOk).toBe(true);

    const byProfile = Object.fromEntries(report.results.map(r => [r.profile, r]));
    expect(byProfile["core-only"].bundle.hasGuessHooks).toBe(false);
    expect(byProfile["core-only"].bundle.hasStoreHooks).toBe(false);
    expect(byProfile["core+async"].bundle.hasStoreHooks).toBe(false);
    expect(byProfile["full-signals"].bundle.hasGuessHooks).toBe(true);
    expect(byProfile["full-signals"].bundle.hasStoreHooks).toBe(true);
  }, 30_000);
});

describe("paired historical bug benchmark (BUG-01..BUG-14)", () => {
  test("kills >= 12/14 historical bugs with 0 false alarms on HEAD", async () => {
    const report = await runBugsBenchmark(HEAD_REV);
    expect(report.totalCount).toBe(14);
    expect(report.falseAlarms).toBe(0);
    expect(report.killedCount).toBeGreaterThanOrEqual(12);
  }, 60_000);
});

describe("deterministic stateful MBT (>=10,000 ops across >=50 seeds)", () => {
  test("passes 11,000 ops across 50 seeds with 0 failures", async () => {
    const report = await runMbtSuite({ rev: HEAD_REV, seeds: 50, opsPerSeed: 220 });
    expect(report.seeds).toBeGreaterThanOrEqual(50);
    expect(report.totalOps).toBeGreaterThanOrEqual(10_000);
    expect(report.failures).toEqual([]);
  }, 60_000);
});

describe("Quint ITF trace replay", () => {
  test("unwraps ITF values and replays HoldVerdict + GuessLane traces cleanly", async () => {
    expect(unwrapItfValue({ "#bigint": "42" })).toBe(42);
    expect(unwrapItfValue({ tag: "Shown", value: { "#bigint": "3" } })).toEqual({ tag: "Shown", value: 3 });

    const summary = await runQuintReplay(HEAD_REV);
    expect(summary.allPassed).toBe(true);
    expect(summary.results.length).toBe(2);
    for (const r of summary.results) {
      expect(r.stepsReplayed).toBeGreaterThan(0);
      expect(r.strictAssertions).toBeGreaterThan(0);
    }
  }, 30_000);
});

describe("public src/ library", () => {
  test("auditSolidProject catches all 5 hazards on examples/sample-solid-app", () => {
    const report = auditSolidProject("examples/sample-solid-app");
    const ids = new Set(report.hazards.map((h) => h.id));
    expect(report.filesScanned).toBeGreaterThan(0);
    for (const expected of [
      "HAZARD-D42",
      "HAZARD-D25",
      "HAZARD-EFFECT-WRITE",
      "HAZARD-RECONCILE-RAW",
      "HAZARD-UNBOUNDED-ASYNC",
    ] as const) {
      expect(ids.has(expected)).toBe(true);
    }
  });

  test("verifyApp passes cleanMasterDetailSpec and kills buggyMasterDetailSpec with a shrunk counterexample", async () => {
    const signals = await loadSolidSignals();
    const clean = await verifyApp(cleanMasterDetailSpec, {
      signals,
      quint: false,
      seeds: 5,
      steps: 20,
    });
    expect(clean.ok).toBe(true);
    expect(clean.runtime?.ok).toBe(true);

    const buggy = await verifyApp(buggyMasterDetailSpec, {
      signals,
      quint: false,
      seeds: 5,
      steps: 20,
    });
    expect(buggy.ok).toBe(false);
    expect(buggy.runtime?.ok).toBe(false);
    expect(buggy.runtime?.counterexample).toBeDefined();
    expect(buggy.runtime!.counterexample!.shrunkLength).toBeLessThanOrEqual(
      buggy.runtime!.counterexample!.originalLength
    );
    expect(buggy.runtime!.counterexample!.shrunkLength).toBeGreaterThan(0);
  }, 30_000);

  test("verifyApp rejects vacuous configurations and invalid seeds/steps", async () => {
    const signals = await loadSolidSignals();
    await expect(verifyApp(cleanMasterDetailSpec, { quint: false })).rejects.toThrow(
      /at least one active verifier/
    );
    await expect(verifyApp(cleanMasterDetailSpec, { runtime: true })).rejects.toThrow(
      /requires a signals module/
    );
    await expect(
      verifyApp(cleanMasterDetailSpec, { signals, quint: false, seeds: 0 })
    ).rejects.toThrow(RangeError);
    await expect(
      verifyApp(cleanMasterDetailSpec, { signals, quint: false, steps: 0 })
    ).rejects.toThrow(RangeError);
  });

  test("CLI verify refuses vacuous --no-quint and non-positive numeric flags with exit code 2", async () => {
    const runCliSubprocess = async (args: string[]) => {
      const proc = Bun.spawn(["bun", "run", "src/cli.ts", ...args], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stderr).text(),
      ]);
      return { exitCode, stderr };
    };

    const vacuous = await runCliSubprocess([
      "verify",
      "examples/master-detail.spec.ts",
      "--no-quint",
    ]);
    expect(vacuous.exitCode).toBe(2);
    expect(vacuous.stderr).toContain("Refusing vacuous PASS");

    const badSeeds = await runCliSubprocess([
      "verify",
      "examples/master-detail.spec.ts",
      "--signals=examples/load-solid.ts",
      "--seeds=0",
    ]);
    expect(badSeeds.exitCode).toBe(2);
    expect(badSeeds.stderr).toContain("--seeds");

    const badSteps = await runCliSubprocess([
      "verify",
      "examples/master-detail.spec.ts",
      "--signals=examples/load-solid.ts",
      "--steps=0",
    ]);
    expect(badSteps.exitCode).toBe(2);
    expect(badSteps.stderr).toContain("--steps");

    const badMaxSteps = await runCliSubprocess([
      "verify",
      "examples/master-detail.spec.ts",
      "--signals=examples/load-solid.ts",
      "--max-steps=0",
    ]);
    expect(badMaxSteps.exitCode).toBe(2);
    expect(badMaxSteps.stderr).toContain("--max-steps");
  }, 15_000);

  test("synchronous-action SyncApp passes both Apalache Quint and runtime verification", async () => {
    const signals = await loadSolidSignals();
    const syncAppSpec = buildSyncAppSpec();
    const quintRes = await verifyAppWithQuint(syncAppSpec, { maxSteps: 6 });
    expect(quintRes.status).toBe("PASS");
    expect(quintRes.ok).toBe(true);

    const runtimeRes = await verifyApp(syncAppSpec, {
      signals,
      quint: false,
      seeds: 10,
      steps: 20,
    });
    expect(runtimeRes.ok).toBe(true);
    expect(runtimeRes.runtime?.ok).toBe(true);
  }, 30_000);

  test("allowVerdictToHold fault violates Inv_VerdictNeverHolds in Apalache", async () => {
    const holdingVerdictSpec = defineAppSpec({
      ...cleanMasterDetailSpec,
      name: "HoldingVerdictMasterDetail",
      quintFaults: { allowVerdictToHold: true },
    });

    const res = await verifyAppWithQuint(holdingVerdictSpec, {
      maxSteps: 6,
      invariant: "Inv_VerdictNeverHolds",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("VIOLATION");
    expect(res.counterexample.length).toBeGreaterThan(0);
  }, 30_000);

  test("emitRegressionTest emits active executable replayCommands and defaults specExportName to lowerCamelCase", () => {
    const emitted = emitRegressionTest(cleanMasterDetailSpec, buildSampleCounterexample(), {
      specImportPath: "../examples/master-detail.spec.ts",
      signalsImportPath: "@solidjs/signals",
    });

    expect(emitted).toContain(`import { replayCommands } from "solidmatter";`);
    expect(emitted).toContain(
      `import { cleanMasterDetailSpec } from "../examples/master-detail.spec.ts";`
    );
    expect(emitted).toContain(`import * as signals from "@solidjs/signals";`);
    expect(emitted).toContain(
      `const failure = await replayCommands(cleanMasterDetailSpec, signals, commands);`
    );
    expect(emitted).toContain(`expect(failure).toBeNull();`);
    for (const line of emitted.split("\n")) {
      expect(line.trim().startsWith("//")).toBe(false);
    }
  });

  test("resolveDefaultQuintCommand respects SOLIDMATTER_QUINT_CMD override and probes cleanly", () => {
    const prev = process.env.SOLIDMATTER_QUINT_CMD;
    try {
      process.env.SOLIDMATTER_QUINT_CMD = "  custom-wrapper --flag quint  ";
      expect(resolveDefaultQuintCommand()).toEqual(["custom-wrapper", "--flag", "quint"]);
      delete process.env.SOLIDMATTER_QUINT_CMD;
      const resolved = resolveDefaultQuintCommand();
      expect(resolved.length).toBeGreaterThan(0);
      expect(resolved[resolved.length - 1]).toBe("quint");
    } finally {
      if (prev === undefined) delete process.env.SOLIDMATTER_QUINT_CMD;
      else process.env.SOLIDMATTER_QUINT_CMD = prev;
    }
  });

  test("auditSolidProject scopes HAZARD-UNBOUNDED-ASYNC per component instead of whole file", () => {
    const dir = mkdtempSync(join(tmpdir(), "solidmatter-audit-scope-"));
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

      const report = auditSolidProject(dir);
      const unbounded = report.hazards.filter((h) => h.id === "HAZARD-UNBOUNDED-ASYNC");
      expect(unbounded.length).toBe(1);
      expect(unbounded[0]!.line).toBe(9);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ignores non-Solid files and method calls on ambiguous primitive names", () => {
    const dir = writeAuditFixtureDir("solidmatter-audit-imports-", {
      "nuxtStore.ts": [
        `import { defineStore } from "pinia";`,
        `export function sync(store: { refresh: () => void }, profiles: { refresh: () => void }, action: () => void) {`,
        `  store.refresh();`,
        `  profiles.refresh();`,
        `  void action();`,
        `}`,
      ].join("\n"),
      "solidClient.ts": [
        `import { createSignal } from "solid-js";`,
        `export function useClient(client: { refresh: () => void }) {`,
        `  const [count, setCount] = createSignal(0);`,
        `  client.refresh();`,
        `  return { count, setCount };`,
        `}`,
      ].join("\n"),
    });
    try {
      const report = auditSolidProject(dir);
      expect(report.primitives.filter((p) => p.file === "nuxtStore.ts")).toHaveLength(0);
      expect(report.hazards.filter((h) => h.file === "nuxtStore.ts")).toHaveLength(0);
      expect(
        report.primitives.filter((p) => p.file === "solidClient.ts").map((p) => p.primitive)
      ).toEqual(["createSignal"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("scopes HAZARD-D42 to synchronous reactive computations only", () => {
    const dir = writeAuditFixtureDir("solidmatter-audit-d42-", {
      "HandlerAndMemo.tsx": buildD42Fixture(),
    });
    try {
      const report = auditSolidProject(dir);
      const d42 = report.hazards.filter((h) => h.id === "HAZARD-D42");
      expect(d42).toHaveLength(1);
      expect(d42[0]!.line).toBe(9);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("distinguishes real HAZARD-EFFECT-WRITE from DOM setters, zero-param apply, on(), and mount async effects", () => {
    const dir = writeAuditFixtureDir("solidmatter-audit-effect-", {
      "Effects.tsx": buildEffectWriteFixture(),
    });
    try {
      const report = auditSolidProject(dir);
      const effectWrites = report.hazards.filter((h) => h.id === "HAZARD-EFFECT-WRITE");
      expect(effectWrites.map((h) => h.line)).toEqual([19, 20]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("scopes HAZARD-UNBOUNDED-ASYNC to JSX files without Suspense/ErrorBoundary/initialValue", () => {
    const dir = writeAuditFixtureDir("solidmatter-audit-async-", buildUnboundedAsyncFixtures());
    try {
      const report = auditSolidProject(dir);
      const unbounded = report.hazards.filter((h) => h.id === "HAZARD-UNBOUNDED-ASYNC");
      expect(unbounded).toHaveLength(1);
      expect(unbounded[0]!.file).toBe("BoundedAndUnbounded.tsx");
      expect(unbounded[0]!.line).toBe(15);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("avoids false positives on guarded isPending() in HAZARD-D25 and fresh callback params in HAZARD-RECONCILE-RAW", () => {
    const dir = writeAuditFixtureDir("solidmatter-audit-d25-reconcile-", {
      "GuardedAndReconcile.tsx": buildD25AndReconcileFixture(),
    });
    try {
      const report = auditSolidProject(dir);
      expect(report.hazards.filter((h) => h.id === "HAZARD-D25")).toHaveLength(0);
      const reconcileHazards = report.hazards.filter((h) => h.id === "HAZARD-RECONCILE-RAW");
      expect(reconcileHazards).toHaveLength(1);
      expect(reconcileHazards[0]!.line).toBe(9);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("scaffoldSpecFromAudit caps primitives, deduplicates across namespaces, and verifies immediately", async () => {
    const dir = writeAuditFixtureDir("solidmatter-audit-scaffold-", buildLargeAppFixtures());
    try {
      const report = auditSolidProject(dir);
      const specSource = scaffoldSpecFromAudit(report, "BigApp", {
        importFrom: resolve("src/index.ts"),
      });
      const specPath = join(dir, "big-app.spec.ts");
      writeFileSync(specPath, specSource, "utf8");

      const mod = (await import(specPath)) as Record<string, any>;
      const spec = mod.BigAppSpec;
      expect(spec).toBeDefined();
      expect(spec.signals.length).toBeLessThanOrEqual(4);
      expect(spec.asyncSources.length).toBeLessThanOrEqual(2);
      expect((spec.optimistic ?? []).length).toBeLessThanOrEqual(2);
      expect(spec.actions.length).toBeLessThanOrEqual(3);

      const allNames = [
        ...spec.signals.map((s: { name: string }) => s.name),
        ...spec.asyncSources.map((a: { name: string }) => a.name),
        ...(spec.optimistic ?? []).map((o: { name: string }) => o.name),
        ...spec.actions.map((a: { name: string }) => a.name),
      ];
      expect(new Set(allNames).size).toBe(allNames.length);

      const signals = await loadSolidSignals();
      const verified = await verifyApp(spec, { signals, quint: false, seeds: 5, steps: 20 });
      expect(verified.ok).toBe(true);
      expect(verified.runtime?.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("ignores non-Solid external package imports like redux createStore (A1)", () => {
    const dir = writeAuditFixtureDir("solidmatter-audit-a1-", {
      "reduxStore.ts": [
        `import { createStore } from "redux";`,
        `const reducer = (s = 0) => s;`,
        `export const store = createStore(reducer);`,
      ].join("\n"),
    });
    try {
      const report = auditSolidProject(dir);
      expect(report.primitives).toHaveLength(0);
      expect(report.hazards).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handles destructured params in nested async arrow inside createMemo without false HAZARD-D42 (A2)", () => {
    const dir = writeAuditFixtureDir("solidmatter-audit-a2-", {
      "AsyncDestructure.ts": [
        `import { createMemo, createSignal } from "@solidjs/signals";`,
        `const [x] = createSignal("ok");`,
        `export const handler = createMemo(() => async ({ id }: { id: string }) => {`,
        `  try { return x(); } catch { return id; }`,
        `});`,
      ].join("\n"),
    });
    try {
      const report = auditSolidProject(dir);
      expect(report.hazards.filter((h) => h.id === "HAZARD-D42")).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("tracks elided signal getter in tuple destructuring for HAZARD-EFFECT-WRITE (A3)", () => {
    const dir = writeAuditFixtureDir("solidmatter-audit-a3-", {
      "ElidedGetter.ts": [
        `import { createEffect, createSignal } from "solid-js";`,
        `const [x] = createSignal(1);`,
        `const [, setResult] = createSignal(0);`,
        `createEffect(x, (v) => { setResult(v); });`,
      ].join("\n"),
    });
    try {
      const report = auditSolidProject(dir);
      const effectWrites = report.hazards.filter((h) => h.id === "HAZARD-EFFECT-WRITE");
      expect(effectWrites).toHaveLength(1);
      expect(effectWrites[0]!.line).toBe(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does not classify method-call copies as store aliases for HAZARD-RECONCILE-RAW (A5a)", () => {
    const dir = writeAuditFixtureDir("solidmatter-audit-a5a-", {
      "ReconcileCopy.ts": [
        `import { createStore, reconcile } from "solid-js/store";`,
        `const [store, setStore] = createStore({ items: [1, 2] });`,
        `const copy = store.items.slice();`,
        `setStore(reconcile(copy));`,
        `const cached = store;`,
        `setStore(reconcile(cached));`,
      ].join("\n"),
    });
    try {
      const report = auditSolidProject(dir);
      const reconcileHazards = report.hazards.filter((h) => h.id === "HAZARD-RECONCILE-RAW");
      expect(reconcileHazards).toHaveLength(1);
      expect(reconcileHazards[0]!.line).toBe(6);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("scopes isPending(x) guard to its guarded branch so independent unguarded reads trigger HAZARD-D25 (A5b)", () => {
    const dir = writeAuditFixtureDir("solidmatter-audit-a5b-", {
      "GuardedScope.ts": [
        `import { createAsync, createMemo, isPending } from "@solidjs/signals";`,
        `const variant = createAsync(() => Promise.resolve({ forSale: true }));`,
        `export const safe = createMemo(() => !isPending(variant) && !!variant()?.forSale);`,
        `export const mixed = createMemo(() => {`,
        `  const a = variant();`,
        `  return !isPending(variant) && !!variant()?.forSale && Boolean(a);`,
        `});`,
      ].join("\n"),
    });
    try {
      const report = auditSolidProject(dir);
      const d25 = report.hazards.filter((h) => h.id === "HAZARD-D25");
      expect(d25).toHaveLength(1);
      expect(d25[0]!.line).toBe(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


function writeAuditFixtureDir(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, "utf8");
  }
  return dir;
}

function buildD42Fixture(): string {
  return [
    `import { createMemo, createSignal } from "@solidjs/signals";`,
    `export function Panel() {`,
    `  const [count] = createSignal(0);`,
    `  const profile = createMemo(async () => ({ name: "Ada" }));`,
    `  async function download(check: () => Promise<void>) {`,
    `    try { await check(); const x = count(); return x; } catch { return 0; }`,
    `  }`,
    `  const safeName = createMemo(() => {`,
    `    try { return profile().name; } catch { return "x"; }`,
    `  });`,
    `  return <div>{safeName()}{String(Boolean(download))}</div>;`,
    `}`,
  ].join("\n");
}

function buildEffectWriteFixture(): string {
  const timerCall = "set" + "Timeout(() => {}, 0);";
  return [
    `import { createEffect, createSignal, on } from "solid-js";`,
    `export function EffectsFixture(loc: { pathname: string }, setElementVars: (el: Element, v: string) => void) {`,
    `  const [theme] = createSignal("dark");`,
    `  const [open, setOpen] = createSignal(false);`,
    `  const [dep] = createSignal(0);`,
    `  const [scale, setScale] = createSignal(1);`,
    `  const [output, setOutput] = createSignal<unknown>(null);`,
    `  const [count, setCount] = createSignal(0);`,
    `  const [selectedId] = createSignal(1);`,
    `  const [auditCount, setAuditCount] = createSignal(0);`,
    `  createEffect(theme, (t) => {`,
    `    document.documentElement.setAttribute("data-theme", t);`,
    `    ${timerCall}`,
    `    setElementVars(document.body, t);`,
    `  });`,
    `  createEffect(() => loc.pathname, () => { setOpen(false); });`,
    `  createEffect(on(dep, () => { setScale(1); }));`,
    `  createEffect(async () => { setOutput(await fetch("/x")); });`,
    `  createEffect(() => { setCount(count() + 1); });`,
    `  createEffect(() => selectedId(), (id) => { setAuditCount(id + 1); });`,
    `  return <div>{open()}{scale()}{String(output())}{count()}{auditCount()}</div>;`,
    `}`,
  ].join("\n");
}

function buildUnboundedAsyncFixtures(): Record<string, string> {
  return {
    "storeHelper.ts": [
      `import { createAsync, createResource } from "solid-js";`,
      `export function createHelpers(fetchData: () => Promise<string>, load: () => Promise<string>) {`,
      `  const [data] = createResource(fetchData);`,
      `  const loaded = createAsync(load);`,
      `  return { data, loaded };`,
      `}`,
    ].join("\n"),
    "BoundedAndUnbounded.tsx": [
      `import { createResource, ErrorBoundary, Suspense } from "solid-js";`,
      `export function WithSuspense(fetchUser: () => Promise<string>) {`,
      `  const [user] = createResource(fetchUser);`,
      `  return <Suspense fallback="...">{user()}</Suspense>;`,
      `}`,
      `export function WithErrorBoundary(fetchUser: () => Promise<string>) {`,
      `  const [user] = createResource(fetchUser);`,
      `  return <ErrorBoundary fallback="err">{user()}</ErrorBoundary>;`,
      `}`,
      `export function WithInitialValue(fetchUser: () => Promise<string | null>) {`,
      `  const [user] = createResource(fetchUser, { initialValue: null });`,
      `  return <div>{user()}</div>;`,
      `}`,
      `export function UnboundedEnv(readEnvironment: () => Promise<string>) {`,
      `  const [env] = createResource(readEnvironment);`,
      `  return <div>{env()}</div>;`,
      `}`,
    ].join("\n"),
  };
}

function buildD25AndReconcileFixture(): string {
  return [
    `import { createAsync, createMemo, createStore, isPending, reconcile } from "@solidjs/signals";`,
    `export function ProductView<T extends object>() {`,
    `  const variant = createAsync(() => Promise.resolve({ forSale: true }));`,
    `  const [store, setStore] = createStore<Record<string, unknown>>({});`,
    `  const [profileStore, setProfileStore] = createStore<{ name: string }>({ name: "a" });`,
    `  const canBuy = createMemo(() => !isPending(variant) && !!variant()?.forSale);`,
    `  const write = (value: T) => setStore(reconcile(value));`,
    `  const cached = profileStore;`,
    `  setProfileStore(reconcile(cached));`,
    `  return <Loading fallback="...">{String(canBuy())}{String(Boolean(write))}{String(Boolean(store))}</Loading>;`,
    `}`,
  ].join("\n");
}

function buildLargeAppFixtures(): Record<string, string> {
  const sigLines = [
    `  const [resource, setResource] = createSignal(0);`,
    ...Array.from({ length: 19 }, (_, i) => `  const [sig${i}, setSig${i}] = createSignal(${i});`),
  ];
  return {
    "Signals.ts": [
      `import { createSignal } from "@solidjs/signals";`,
      `export function useManySignals() {`,
      ...sigLines,
      `  return { resource, setResource, sig0, setSig0 };`,
      `}`,
    ].join("\n"),
    "AsyncAndActions.ts": [
      `import { action, createAsync, createOptimistic } from "@solidjs/signals";`,
      `export function useAsyncAndActions() {`,
      `  const resource = createAsync(() => Promise.resolve("a"));`,
      `  const profile = createAsync(() => Promise.resolve("b"));`,
      `  const feed = createAsync(() => Promise.resolve("c"));`,
      `  const details = createAsync(() => Promise.resolve("d"));`,
      `  const summary = createAsync(() => Promise.resolve("e"));`,
      `  const [opt1] = createOptimistic("idle");`,
      `  const [opt2] = createOptimistic("idle");`,
      `  const [opt3] = createOptimistic("idle");`,
      `  const [opt4] = createOptimistic("idle");`,
      `  const act1 = action(function* () { yield Promise.resolve(); });`,
      `  const act2 = action(function* () { yield Promise.resolve(); });`,
      `  const act3 = action(function* () { yield Promise.resolve(); });`,
      `  const act4 = action(function* () { yield Promise.resolve(); });`,
      `  const act5 = action(function* () { yield Promise.resolve(); });`,
      `  return { resource, profile, feed, details, summary, opt1, opt2, opt3, opt4, act1, act2, act3, act4, act5 };`,
      `}`,
    ].join("\n"),
  };
}

function buildSyncAppSpec() {
  return defineAppSpec({
    name: "SyncApp",
    signals: [{ name: "count", domain: [0, 1], initial: 0 }],
    asyncSources: [],
    actions: [{ name: "setOne", writes: [{ target: "count", value: 1 }], yields: false }],
    screens: [{ name: "view", reads: [{ target: "count", mode: "plain" }] }],
    invariants: [
      {
        name: "ViewMatchesCount",
        description: "Screen view count always matches signal count.",
        checkRuntime: (ctx) => ctx.screens.view?.count === ctx.signals.count,
        quintExpr: "scr_view_count == sig_count",
      },
    ],
    mount: (api, controls) => {
      let getCount!: () => number;
      let setCount!: (v: number) => number;
      let lastView = { count: 0 };
      const dispose = api.createRoot((d) => {
        const [count, _setCount] = api.createSignal(0);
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
        writeSignal: (name, value) => {
          if (name === "count") setCount(Number(value));
        },
        readSignals: () => ({ count: getCount() }),
        runAction: (actionName) => {
          if (actionName === "setOne") setCount(1);
        },
        readScreens: () => ({ view: { ...lastView } }),
        dispose,
      };
    },
  });
}

function buildSampleCounterexample() {
  return {
    seed: 7,
    invariant: "MasterDetailCoherent",
    description: "Displayed detail must match selected item",
    originalLength: 4,
    shrunkLength: 2,
    commands: [
      { op: "write_signal" as const, target: "selected", value: 2 },
      { op: "drain" as const },
    ],
    finalContext: {
      step: 2,
      quiescent: true,
      signals: { selected: 2 },
      optimistic: {},
      screens: { panel: { selected: 2, detail: "detail-1" } },
      verdicts: {},
      openFlightCount: 0,
      openActionGateCount: 0,
      errors: [],
    },
  };
}


function buildTwoAsyncSpec() {
  return defineAppSpec({
    name: "TwoAsync",
    signals: [{ name: "sku", domain: ["A", "B"], initial: "A" }],
    asyncSources: [
      { name: "quote", dependsOn: ["sku"], outcomes: ["qA", "qB"], compute: (i) => `q${i.sku}` },
      { name: "stock", dependsOn: ["sku"], outcomes: [1, 2], compute: (i) => (i.sku === "A" ? 1 : 2) },
    ],
    actions: [{ name: "pick", writes: [{ target: "sku", value: "any" }], yields: false }],
    screens: [
      {
        name: "view",
        reads: [
          { target: "sku", mode: "plain" },
          { target: "quote", mode: "plain" },
          { target: "stock", mode: "plain" },
        ],
      },
    ],
    invariants: [],
    mount: () => ({
      readSignals: () => ({ sku: "A" }),
      readScreens: () => ({ view: { sku: "A", quote: "qA", stock: 1 } }),
      dispose: () => {},
    }),
  });
}

const FAILING_MEMO_SPEC_SOURCE = String.raw`
function buildFailingMemoSpec() {
  return defineAppSpec({
    name: "FailingMemo",
    signals: [{ name: "n", domain: [1, 2], initial: 1 }],
    asyncSources: [
      { name: "data", dependsOn: ["n"], outcomes: ["d1", "d2"], canFail: true, compute: (i) => "d" + i.n },
    ],
    actions: [{ name: "bump", writes: [{ target: "n", value: "any" }], yields: false }],
    screens: [{ name: "view", reads: [{ target: "n", mode: "plain" }] }],
    invariants: [
      {
        name: "NoErrors",
        description: "No recorded errors.",
        checkRuntime: (ctx) => ctx.errors.length === 0,
      },
    ],
    mount: (api, controls) => {
      let setN;
      const dispose = api.createRoot((d) => {
        const [n, _setN] = api.createSignal(1);
        setN = _setN;
        const data = api.createMemo(async () => controls.deferAsync("data", { n: n() }, "d" + n()));
        api.createRenderEffect(
          () => data(),
          (v) => controls.recordPaint("view", { v })
        );
        return d;
      });
      return {
        writeSignal: (name, value) => {
          if (name === "n") setN(Number(value));
        },
        readSignals: () => ({ n: 1 }),
        runAction: (name) => {
          if (name === "bump") setN(2);
        },
        readScreens: () => ({ view: { n: 1 } }),
        dispose,
      };
    },
  });
}

`;

function buildCleanCounterSpec() {
  return buildSyncAppSpec();
}

describe("verifier regressions", () => {
  test("Quint parenthesizes asyncMatch clauses and passes with 2 async sources", async () => {
    const spec = buildTwoAsyncSpec();
    const model = generateQuintModel(spec);
    expect(model).toContain(
      `((holdState == "NoHold" and not(async_quote_error)) implies (async_quote_answerReq ==`
    );
    expect(model).toContain(
      `((holdState == "NoHold" and not(async_stock_error)) implies (async_stock_answerReq ==`
    );
    const res = await verifyAppWithQuint(spec, { maxSteps: 6 });
    expect(res.status).toBe("PASS");
  }, 60_000);

  test("unbounded failing async memo fails cleanly and does not poison the shared signals", async () => {
    const dir = mkdtempSync(join(tmpdir(), "solidmatter-halt-"));
    try {
      const script = join(dir, "run.ts");
      writeFileSync(
        script,
        [
          `import { defineAppSpec, verifyApp } from ${JSON.stringify(resolve("src/index.ts"))};`,
          `import { loadSolidSignals } from ${JSON.stringify(resolve("examples/load-solid.ts"))};`,
          FAILING_MEMO_SPEC_SOURCE,
          `const signals = await loadSolidSignals();`,
          `const bad = await verifyApp(buildFailingMemoSpec(), { signals, quint: false, seeds: 5, steps: 20 });`,
          `const clean = defineAppSpec({ name: "Clean", signals: [{ name: "n", domain: [1, 2], initial: 1 }], asyncSources: [], actions: [], screens: [{ name: "view", reads: [{ target: "n", mode: "plain" }] }], invariants: [], mount: (api, c) => { let g; const dispose = api.createRoot((d) => { const [n] = api.createSignal(1); g = n; api.createRenderEffect(() => n(), (v) => c.recordPaint("view", { n: v })); return d; }); return { readSignals: () => ({ n: g() }), readScreens: () => ({ view: { n: 1 } }), dispose }; } });`,
          `const good = await verifyApp(clean, { signals, quint: false, seeds: 3, steps: 10 });`,
          `console.log("OUT " + JSON.stringify({ badOk: bad.runtime?.ok, shrunk: bad.runtime?.counterexample?.shrunkLength, goodOk: good.runtime?.ok }));`,
        ].join("\n")
      );
      const proc = Bun.spawn(["bun", script], { stdout: "pipe", stderr: "pipe" });
      const out = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      const parsed = JSON.parse(out.split("OUT ")[1]!);
      expect(parsed.badOk).toBe(false);
      expect(parsed.shrunk).toBeGreaterThan(0);
      expect(parsed.goodOk).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("flush throwing Potential Infinite Loop Detected is a dev violation and does not poison later runs", async () => {
    const signals = await loadSolidSignals();
    const loopSignals = {
      ...signals,
      flush: () => {
        throw new Error("Potential Infinite Loop Detected.");
      },
    } as typeof signals;
    const bad = await verifyApp(buildCleanCounterSpec(), { signals: loopSignals, quint: false, seeds: 2, steps: 5 });
    expect(bad.runtime?.ok).toBe(false);
    expect(bad.runtime?.counterexample?.invariant).toBe("Solid_NoDevInvariantViolation");
    const good = await verifyApp(buildCleanCounterSpec(), { signals, quint: false, seeds: 3, steps: 10 });
    expect(good.runtime?.ok).toBe(true);
  }, 30_000);

  test("spec.mount reportError is captured, not leaked", async () => {
    const signals = await loadSolidSignals();
    const g = globalThis as { reportError: (e: unknown) => void };
    const base = buildCleanCounterSpec();
    const spec = {
      ...base,
      invariants: [
        ...base.invariants,
        { name: "NoErrors", description: "No recorded errors.", checkRuntime: (ctx: { errors: unknown[] }) => ctx.errors.length === 0 },
      ],
      mount: (api: any, c: any) => {
        g.reportError(new Error("mount boom"));
        return base.mount(api, c);
      },
    } as typeof base;
    const outer: unknown[] = [];
    const prev = g.reportError;
    g.reportError = (e: unknown) => outer.push(e);
    try {
      const r = await verifyApp(spec, { signals, quint: false, seeds: 2, steps: 3 });
      expect(r.runtime?.ok).toBe(false);
      expect(r.runtime?.counterexample?.invariant).toBe("NoErrors");
      expect(outer.length).toBe(0);
    } finally {
      g.reportError = prev;
    }
  }, 30_000);

  test("throwing spec.mount still resets error halt in finally", async () => {
    const signals = await loadSolidSignals();
    let resets = 0;
    const counting = { ...signals, resetErrorHalt: () => { resets += 1; } } as typeof signals;
    const base = buildCleanCounterSpec();
    const spec = { ...base, mount: () => { throw new Error("mount throws"); } } as typeof base;
    let threw = false;
    try {
      await verifyApp(spec, { signals: counting, quint: false, seeds: 1, steps: 2 });
    } catch (err) {
      threw = String(err).includes("mount throws");
    }
    expect(threw).toBe(true);
    expect(resets).toBeGreaterThanOrEqual(2);
    expect(resets % 2).toBe(0);
  }, 30_000);

  test("parallel verifyApp restores globalThis.reportError and listeners", async () => {
    const signals = await loadSolidSignals();
    const g = globalThis as { reportError: (e: unknown) => void };
    const before = g.reportError;
    const hadOwn = Object.prototype.hasOwnProperty.call(globalThis, "reportError");
    const listeners = process.listenerCount("unhandledRejection");
    const [a, b] = await Promise.all([
      verifyApp(buildCleanCounterSpec(), { signals, quint: false, seeds: 3, steps: 10 }),
      verifyApp(buildCleanCounterSpec(), { signals, quint: false, seeds: 2, steps: 5 }),
    ]);
    expect(a.runtime?.ok).toBe(true);
    expect(b.runtime?.ok).toBe(true);
    expect(g.reportError).toBe(before);
    expect(Object.prototype.hasOwnProperty.call(globalThis, "reportError")).toBe(hadOwn);
    expect(process.listenerCount("unhandledRejection")).toBe(listeners);
  }, 30_000);
});
