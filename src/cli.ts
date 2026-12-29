#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { auditSolidProject, scaffoldSpecFromAudit } from "./audit.ts";
import { verifyApp } from "./runtime-verify.ts";
import type { AppSpec, AuditReport, SolidSignalsModule, VerifyAppResult } from "./types.ts";

const CORE_SCRIPTS = [
  "verify:quint",
  "verify:lean",
  "verify:profiles",
  "verify:bugs",
  "verify:mbt",
] as const;

interface ParsedArgs {
  readonly command: string;
  readonly positionals: string[];
  readonly flags: Map<string, string | boolean>;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const command = argv[0] ?? "help";
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--") && (key === "scaffold" || key === "signals" || key === "seeds" || key === "steps" || key === "max-steps")) {
      flags.set(key, next);
      i += 1;
    } else {
      flags.set(key, true);
    }
  }
  return { command, positionals, flags };
}

function formatDisplayPath(absPath: string): string {
  const rel = relative(process.cwd(), absPath);
  if (!rel) return ".";
  return !rel.startsWith("..") && !isAbsolute(rel) ? rel : absPath;
}

function formatAuditReport(report: AuditReport): string {
  const lines = [
    `SolidMatter Audit: ${formatDisplayPath(report.rootDir)}`,
    `  Files scanned: ${report.filesScanned}`,
    `  Reactive primitives found: ${report.summary.totalPrimitives}`,
    `  Hazards detected: ${report.summary.totalHazards}`,
  ];
  if (report.hazards.length === 0) {
    lines.push("  Status: CLEAN (0 hazards)");
    return lines.join("\n");
  }
  lines.push("");
  for (const h of report.hazards) {
    lines.push(`  [${h.severity.toUpperCase()}] ${h.id} (${h.ruleRef}) at ${h.file}:${h.line}`);
    lines.push(`    ${h.message}`);
    lines.push(`    Fix: ${h.suggestion}`);
    if (h.snippet) lines.push(`    Code: ${h.snippet}`);
  }
  return lines.join("\n");
}

function runAuditCommand(args: ParsedArgs): number {
  const targetDir = args.positionals[0];
  if (!targetDir) {
    process.stderr.write("Usage: solidmatter audit <dir> [--scaffold <out.spec.ts>] [--json]\n");
    return 2;
  }
  const report = auditSolidProject(targetDir);
  const scaffoldPath = args.flags.get("scaffold");
  if (typeof scaffoldPath === "string") {
    const absScaffold = resolve(scaffoldPath);
    const importFrom = resolveScaffoldImportPath(targetDir, absScaffold);
    writeFileSync(absScaffold, scaffoldSpecFromAudit(report, "AuditedSolidApp", { importFrom }), "utf8");
  }
  if (args.flags.get("json") === true) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatAuditReport(report)}\n`);
    if (typeof scaffoldPath === "string") {
      process.stdout.write(`\nScaffolded AppSpec written to ${resolve(scaffoldPath)}\n`);
    }
  }
  if (args.flags.get("fail-on-hazards") === true && report.hazards.length > 0) return 1;
  return 0;
}

function isAppSpec(value: unknown): value is AppSpec {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.name === "string" &&
    Array.isArray(v.signals) &&
    Array.isArray(v.actions) &&
    typeof v.mount === "function"
  );
}

function extractSpecsFromModule(mod: Record<string, unknown>): AppSpec[] {
  const found: AppSpec[] = [];
  if (isAppSpec(mod.default)) found.push(mod.default);
  for (const [key, val] of Object.entries(mod)) {
    if (key === "default") continue;
    if (isAppSpec(val)) found.push(val);
  }
  return found;
}

function resolveScaffoldImportPath(targetDir: string, absScaffoldPath: string): string {
  if (
    existsSync(resolve("node_modules", "solidmatter", "package.json")) ||
    existsSync(resolve(targetDir, "node_modules", "solidmatter", "package.json"))
  ) {
    return "solidmatter";
  }
  const rel = relative(dirname(absScaffoldPath), resolve(import.meta.dir, "index.ts")).replace(/\\/g, "/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

function hasInstalledPackage(pkg: string): boolean {
  return existsSync(resolve("node_modules", pkg, "package.json"));
}

async function loadOptionalSignals(flagValue: string | boolean | undefined): Promise<SolidSignalsModule | undefined> {
  if (typeof flagValue === "string") {
    const mod = (await import(resolve(flagValue))) as Record<string, unknown>;
    if (typeof mod.loadSolidSignals === "function") {
      return (await (mod.loadSolidSignals as () => Promise<SolidSignalsModule>)());
    }
    return mod as unknown as SolidSignalsModule;
  }
  for (const pkg of ["@solidjs/signals", "solid-js"]) {
    if (hasInstalledPackage(pkg)) {
      return (await import(pkg)) as unknown as SolidSignalsModule;
    }
  }
  return undefined;
}

function formatVerifyResult(res: VerifyAppResult): string {
  const lines = [`Spec ${res.specName}: ${res.ok ? "PASS" : "FAIL"}`];
  if (res.quint) {
    lines.push(
      `  Quint/Apalache: ${res.quint.status} (${res.quint.elapsedMs}ms, maxSteps=${res.quint.maxSteps}, traceSteps=${res.quint.counterexample.length})`
    );
    if (res.quint.error) lines.push(`    Error: ${res.quint.error}`);
  }
  if (res.runtime) {
    lines.push(
      `  Runtime MBT: ${res.runtime.ok ? "PASS" : "FAIL"} (seeds=${res.runtime.seedsRun}, steps=${res.runtime.totalSteps}, ${res.runtime.elapsedMs}ms)`
    );
    if (res.runtime.counterexample) {
      const cex = res.runtime.counterexample;
      lines.push(
        `    Violated ${cex.invariant}: ${cex.description} (shrunk ${cex.originalLength} -> ${cex.shrunkLength} steps)`
      );
      lines.push(`    Commands: ${JSON.stringify(cex.commands)}`);
    }
  }
  return lines.join("\n");
}

function parsePositiveIntFlag(
  raw: string | boolean | undefined,
  defaultValue: number,
  flagName: string
): number | null {
  if (raw === undefined) return defaultValue;
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) {
    process.stderr.write(`Invalid --${flagName} value: expected a positive integer >= 1.\n`);
    return null;
  }
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    process.stderr.write(`Invalid --${flagName} value "${raw}": must be an integer >= 1.\n`);
    return null;
  }
  return parsed;
}

async function runVerifyCommand(args: ParsedArgs): Promise<number> {
  const specFile = args.positionals[0];
  if (!specFile) {
    process.stderr.write("Usage: solidmatter verify <spec-file> [--no-quint] [--seeds=30] [--steps=60]\n");
    return 2;
  }

  const seeds = parsePositiveIntFlag(args.flags.get("seeds"), 30, "seeds");
  const steps = parsePositiveIntFlag(args.flags.get("steps"), 60, "steps");
  const maxSteps = parsePositiveIntFlag(args.flags.get("max-steps"), 10, "max-steps");
  if (seeds === null || steps === null || maxSteps === null) return 2;

  const signals = await loadOptionalSignals(args.flags.get("signals"));
  const runQuint = args.flags.get("no-quint") !== true;
  if (!runQuint && !signals) {
    process.stderr.write(
      "Refusing vacuous PASS: --no-quint requires --signals=<path> or an installed @solidjs/signals / solid-js package.\n"
    );
    return 2;
  }

  const mod = (await import(resolve(specFile))) as Record<string, unknown>;
  const specs = extractSpecsFromModule(mod);
  if (specs.length === 0) {
    process.stderr.write(`No AppSpec exports found in ${specFile}\n`);
    return 2;
  }

  const results: VerifyAppResult[] = [];
  for (const spec of specs) {
    results.push(
      await verifyApp(spec, {
        signals,
        quint: runQuint,
        quintOptions: { maxSteps },
        seeds,
        steps,
      })
    );
  }

  if (args.flags.get("json") === true) {
    process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  } else {
    for (const r of results) process.stdout.write(`${formatVerifyResult(r)}\n`);
  }
  return results.every((r) => r.ok) ? 0 : 1;
}

async function runCheckCoreCommand(): Promise<number> {
  const pkgPath = resolve("package.json");
  if (!existsSync(pkgPath)) {
    process.stderr.write("No package.json found in current directory.\n");
    return 1;
  }
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
  const scripts = pkg.scripts ?? {};
  let allPassed = true;

  for (const name of CORE_SCRIPTS) {
    if (!scripts[name]) {
      process.stdout.write(`[SKIP] ${name} (not defined in package.json)\n`);
      continue;
    }
    process.stdout.write(`[RUN ] bun run ${name}\n`);
    const proc = Bun.spawn(["bun", "run", name], { stdout: "inherit", stderr: "inherit" });
    const code = await proc.exited;
    process.stdout.write(`[${code === 0 ? "PASS" : "FAIL"}] ${name} (exit ${code})\n`);
    if (code !== 0) allPassed = false;
  }
  return allPassed ? 0 : 1;
}

function printHelp(): void {
  process.stdout.write(
    [
      "SolidMatter — Formal Verification Library & CLI for Solid.js 2.0",
      "",
      "Commands:",
      "  audit <dir> [--scaffold <out.spec.ts>] [--json] [--fail-on-hazards]",
      "  verify <spec-file> [--no-quint] [--seeds=30] [--steps=60] [--signals=<path>] [--json]",
      "  check-core",
      "",
    ].join("\n")
  );
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.command === "audit") return runAuditCommand(args);
  if (args.command === "verify") return runVerifyCommand(args);
  if (args.command === "check-core") return runCheckCoreCommand();
  printHelp();
  return args.command === "help" || args.command === "--help" ? 0 : 2;
}

if (import.meta.main) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exit(code);
  });
}
