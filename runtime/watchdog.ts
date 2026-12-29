import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const PROBE_DIR = "/tmp/solidmatter-probes";

export type WatchdogStatus = "ok" | "dev_flush_overflow" | "timeout" | "error";

export interface WatchdogResult {
  status: WatchdogStatus;
  exitCode: number | null;
  elapsedMs: number;
  stdout: string;
  stderr: string;
  error?: string;
  data?: unknown;
}

const OVERFLOW_PATTERNS = [
  /Potential Infinite Loop Detected/i,
  /Maximum call stack size exceeded/i,
  /RangeError:\s*Maximum call stack/i
];

let probeNonce = 0;

export function classifyFailure(stdout: string, stderr: string): { status: "dev_flush_overflow" | "error"; error: string } {
  const combined = `${stderr}\n${stdout}`;
  for (const pat of OVERFLOW_PATTERNS) {
    if (pat.test(combined)) {
      const line = combined.split(/\r?\n/).find(l => pat.test(l)) ?? "flush overflow";
      return { status: "dev_flush_overflow", error: line.trim() };
    }
  }
  const firstErr =
    stderr.split(/\r?\n/).map(s => s.trim()).find(Boolean) ??
    stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean) ??
    "subprocess exited with non-zero status";
  return { status: "error", error: firstErr };
}

function parseWatchdogJson(stdout: string): { ok: true; data: unknown } | { ok: false } {
  const lastLine = stdout.trim().split(/\r?\n/).pop() ?? "";
  if (!lastLine.startsWith("__WATCHDOG_JSON__")) return { ok: false };
  const payload = lastLine.slice("__WATCHDOG_JSON__".length);
  return { ok: true, data: JSON.parse(payload) };
}

export async function runWithWatchdog(scriptPath: string, timeoutMs = 2500, args: string[] = []): Promise<WatchdogResult> {
  const started = performance.now();
  const proc = Bun.spawn(["bun", "run", scriptPath, ...args], {
    stdout: "pipe",
    stderr: "pipe"
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (proc.exitCode === null) proc.kill("SIGKILL");
  }, timeoutMs);

  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text()
  ]);
  clearTimeout(timer);
  const elapsedMs = Math.round(performance.now() - started);

  if (timedOut) {
    return { status: "timeout", exitCode, elapsedMs, stdout, stderr, error: `Timed out after ${timeoutMs}ms` };
  }
  if (exitCode === 0) {
    const parsed = parseWatchdogJson(stdout);
    return { status: "ok", exitCode: 0, elapsedMs, stdout, stderr, data: parsed.ok ? parsed.data : undefined };
  }

  const classified = classifyFailure(stdout, stderr);
  return { status: classified.status, exitCode, elapsedMs, stdout, stderr, error: classified.error };
}

// Runs a self-contained probe against a compiled bundle in an isolated Bun
// subprocess so runaway loops or dev flush overflows never hang the parent.
export async function runIsolatedProbe(
  bundlePath: string,
  probeBody: string,
  timeoutMs = 2500
): Promise<WatchdogResult> {
  mkdirSync(PROBE_DIR, { recursive: true });
  const scriptPath = join(PROBE_DIR, `probe-${process.pid}-${++probeNonce}.mjs`);
  const source = [
    `import * as S from ${JSON.stringify(bundlePath)};`,
    `async function drainHost(rounds = 5) {`,
    `  for (let i = 0; i < rounds; i++) {`,
    `    await Promise.resolve();`,
    `    await new Promise(r => { setTimeout(r, 0); });`,
    `    S.flush();`,
    `  }`,
    `  await Promise.resolve();`,
    `}`,
    `async function main() {`,
    probeBody,
    `}`,
    `const res = await main();`,
    `if (res !== undefined) console.log("__WATCHDOG_JSON__" + JSON.stringify(res));`,
    `process.exit(0);`
  ].join("\n");

  writeFileSync(scriptPath, source, "utf8");
  try {
    return await runWithWatchdog(scriptPath, timeoutMs);
  } finally {
    rmSync(scriptPath, { force: true });
  }
}
