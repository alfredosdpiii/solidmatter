import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  resolveDefaultQuintCommand,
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
});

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
