import { resolve } from "node:path";
import { auditSolidProject, scaffoldSpecFromAudit, verifyApp } from "../src/index.ts";
import type { AppSpec, SolidSignalsModule, VerifyAppResult } from "../src/types.ts";
import { loadSolidSignals } from "./load-solid.ts";
import { buggyMasterDetailSpec, cleanMasterDetailSpec } from "./master-detail.spec.ts";
import { buggyOptimisticTodosSpec, cleanOptimisticTodosSpec } from "./optimistic-todos.spec.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function expectCleanPass(spec: AppSpec, signals: SolidSignalsModule): Promise<VerifyAppResult> {
  const res = await verifyApp(spec, {
    signals,
    quint: true,
    quintOptions: { maxSteps: 8 },
    seeds: 20,
    steps: 40,
  });
  assert(res.quint, `${spec.name}: missing Quint result`);
  assert(res.runtime, `${spec.name}: missing runtime result`);
  process.stdout.write(
    `   ${spec.name}: Quint=${res.quint.status} (${res.quint.elapsedMs}ms) | Runtime=${res.runtime.ok ? "PASS" : "FAIL"} (${res.runtime.totalSteps} steps)\n`
  );
  assert(res.quint.ok, `${spec.name}: expected Quint PASS, got ${res.quint.status}`);
  assert(
    res.runtime.ok,
    `${spec.name}: expected Runtime PASS, got ${JSON.stringify(res.runtime.counterexample)}`
  );
  return res;
}

async function expectBugKilled(spec: AppSpec, signals: SolidSignalsModule): Promise<VerifyAppResult> {
  const res = await verifyApp(spec, {
    signals,
    quint: true,
    quintOptions: { maxSteps: 8 },
    seeds: 20,
    steps: 40,
  });
  assert(res.quint, `${spec.name}: missing Quint result`);
  assert(res.runtime, `${spec.name}: missing runtime result`);
  assert(res.quint.status === "VIOLATION", `${spec.name}: expected Quint VIOLATION, got ${res.quint.status}`);
  assert(res.quint.counterexample.length > 0, `${spec.name}: expected Quint counterexample trace`);
  assert(!res.runtime.ok && res.runtime.counterexample, `${spec.name}: expected Runtime FAIL with counterexample`);
  const cex = res.runtime.counterexample;
  assert(
    cex.shrunkLength <= cex.originalLength,
    `${spec.name}: expected shrunk length (${cex.shrunkLength}) <= original (${cex.originalLength})`
  );
  assert(cex.regressionTest.includes("replayCommands"), `${spec.name}: expected regression test output`);
  process.stdout.write(
    `   ${spec.name}: Quint=VIOLATION (${res.quint.elapsedMs}ms, trace=${res.quint.counterexample.length} states) | Runtime=KILLED (${cex.invariant}, shrunk ${cex.originalLength} -> ${cex.shrunkLength} steps)\n`
  );
  return res;
}

async function main(): Promise<void> {
  const signals = await loadSolidSignals();
  process.stdout.write("Loaded Solid 2.0 signals bundle via examples/load-solid.ts\n\n");

  process.stdout.write("1. Master-Detail examples:\n");
  await expectCleanPass(cleanMasterDetailSpec, signals);
  await expectBugKilled(buggyMasterDetailSpec, signals);

  process.stdout.write("2. Optimistic Todos examples:\n");
  await expectCleanPass(cleanOptimisticTodosSpec, signals);
  await expectBugKilled(buggyOptimisticTodosSpec, signals);

  process.stdout.write("3. Static Audit example (examples/sample-solid-app):\n");
  const sampleDir = resolve(import.meta.dir, "sample-solid-app");
  const report = auditSolidProject(sampleDir);
  const foundIds = new Set(report.hazards.map((h) => h.id));
  process.stdout.write(
    `   Files=${report.filesScanned}, Primitives=${report.summary.totalPrimitives}, Hazards=[${[...foundIds].join(", ")}]\n`
  );
  for (const expected of [
    "HAZARD-D42",
    "HAZARD-D25",
    "HAZARD-EFFECT-WRITE",
    "HAZARD-RECONCILE-RAW",
    "HAZARD-UNBOUNDED-ASYNC",
  ] as const) {
    assert(foundIds.has(expected), `Expected ${expected} on sample-solid-app`);
  }

  const scaffold = scaffoldSpecFromAudit(report, "SampleSolidApp");
  assert(scaffold.includes("defineAppSpec("), "Expected scaffold to include defineAppSpec(");
  assert(scaffold.includes("selectedId"), "Expected scaffold to extract selectedId signal");

  process.stdout.write("\nALL EXAMPLES PASSED!\n");
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
