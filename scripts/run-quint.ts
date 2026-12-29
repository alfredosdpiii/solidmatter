import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { resolveDefaultQuintCommand } from "../src/quint-gen.ts";

const traceDir = "/tmp/solidmatter-traces";
const quintDir = resolve(import.meta.dir, "../formal/quint");
const quintCmd = resolveDefaultQuintCommand();
const fastMode = process.argv.includes("--fast");
const simulation = ["--seed=42", "--n-threads=1", "--max-samples=200", "--max-steps=12"];

// Quint reuses a server on the default port, even one another worktree is shutting down.
const listener = createServer().listen(0, "127.0.0.1");
await once(listener, "listening");
const address = listener.address();
listener.close();
await once(listener, "close");
if (!address || typeof address === "string") throw new Error("Expected a local TCP port");
const symbolic = ["--backend=apalache", "--max-steps=10", `--server-endpoint=localhost:${address.port}`];

const specs = [
  {
    name: "HoldVerdict",
    invariant: "AllInvariants",
    trace: "hold-verdict",
    replay: ["Surrender", "Landed"],
    witnesses: ["Restart", "Surrender", "Queued", "Landed", "InlineWake", "Reblocked", "Retried"],
    mutants: {
      NoUnheldSurrender: "Inv_F6_VerdictNeverHolds",
      AbortedSuffixPublish: "Inv_NoAbortedSuffixPublish",
      LostRerunWake: "Inv_NoLostWakeAfterRerun",
      HeldPendingLeak: "Inv_INV7_QuiescenceClean",
    },
  },
  {
    name: "GuessLane",
    invariant: "GuessInvariants",
    trace: "guess-lane",
    replay: ["Judged", "CorrectedCommit"],
    witnesses: ["Discarded", "LinkedWait", "LinkedShow", "OwnShow", "Judged", "Reverted", "PanelLanded"],
    mutants: {
      UnshownGuessCleansVisible: "Inv_UnshownGuessNoCleanup",
      UnlinkedLaneEarlyReveal: "Inv_LinkedLanesRevealTogether",
      GuessOverwritesOtherLatest: "Inv_OtherLatestPreserved",
    },
  },
];

type Expectation = "pass" | "kill" | readonly string[];

function check(label: string, args: string[], expect: Expectation = "pass") {
  const start = performance.now();
  // Apalache writes its server logs in the working directory.
  const result = Bun.spawnSync([...quintCmd, ...args], {
    cwd: traceDir,
    timeout: 60_000,
  });
  const elapsed = performance.now() - start;
  const rawOutput = result.stdout.toString() + result.stderr.toString();
  const output = rawOutput.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
  const killed = result.exitCode === 1 && /\[violation\]|Found an issue/i.test(output);
  const missing = typeof expect === "string" ? [] : expect.filter(name =>
    !new RegExp(`^${name} was witnessed in [1-9]`, "m").test(output)
  );
  const passed = result.exitCode === 0 && missing.length === 0;
  const ok = elapsed < 60_000 && (expect === "kill" ? killed : passed);
  const success = killed ? "KILLED" : "PASS";
  const status = ok ? success : "FAIL";
  console.log(`${label.padEnd(47)} ${status.padEnd(7)} ${Math.round(elapsed).toString().padStart(6)} ms`);
  if (!ok) {
    console.error(output.trim());
    if (elapsed >= 60_000) console.error("Exceeded the 60 s check budget");
    if (missing.length) console.error("Unreached:", missing.join(", "));
    process.exitCode = 1;
  }
}

mkdirSync(traceDir, { recursive: true });
console.log("Quint 200 samples × 12 steps | Apalache depth 10 | limit 60 s");
for (const { name, invariant, trace, replay, witnesses, mutants } of specs) {
  const file = `${quintDir}/${name}.qnt`;
  const variants = `${quintDir}/${name}Mutants.qnt`;
  const flags = [`--invariant=${invariant}`, "--verbosity=1"];
  check(`${name} typecheck`, ["typecheck", file]);
  check(`${name}Mutants typecheck`, ["typecheck", variants]);
  check(`${name} run + ${witnesses.length} witnesses`, [
    "run", file, ...flags, ...simulation, "--witnesses", ...witnesses,
  ], witnesses);
  check(`${name} replay trace`, [
    "run", file, ...flags, "--step=replay", "--max-samples=1", "--max-steps=5",
    `--out-itf=${traceDir}/${trace}.itf.json`, "--witnesses", ...replay,
  ], replay);
  check(`${name} verify`, ["verify", file, ...flags, ...symbolic]);
  for (const [fault, property] of Object.entries(mutants)) {
    const main = `Mutant_${fault}`;
    const target = [variants, `--main=${main}`, `--invariant=${property}`, "--verbosity=1"];
    check(`${main} run`, ["run", ...target, ...simulation], "kill");
    if (!fastMode) {
      check(`${main} verify`, ["verify", ...target, ...symbolic], "kill");
    }
  }
}
