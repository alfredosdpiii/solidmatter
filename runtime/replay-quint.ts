import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { resolveDefaultQuintCommand } from "../src/quint-gen.ts";
import { HEAD_REV, loadSignals } from "./compiler.js";
import { createAsyncDeck, drainHost, TraceRecorder, type AsyncDeck, type ScreenCut } from "./driver.js";
import { checkQuiescenceClean, deepEqual, type RuleViolation } from "./oracle.js";

export const HOLD_VERDICT_ITF = "/tmp/solidmatter-traces/hold-verdict.itf.json";
export const GUESS_LANE_ITF = "/tmp/solidmatter-traces/guess-lane.itf.json";

export interface ItfState {
  "#meta"?: { index?: number };
  lastAction?: string;
  [key: string]: unknown;
}

export interface ItfTrace {
  "#meta"?: Record<string, unknown>;
  vars?: string[];
  states: ItfState[];
}

export interface ReplayTraceResult {
  model: "HoldVerdict" | "GuessLane";
  source: "quint-itf" | "canonical-fallback";
  stepsReplayed: number;
  strictAssertions: number;
  ok: boolean;
  violations: RuleViolation[];
}

export interface ReplaySummary {
  rev: string;
  results: ReplayTraceResult[];
  allPassed: boolean;
}

function unwrapTagged(obj: Record<string, unknown>): unknown {
  const tag = String(obj.tag);
  if (!("value" in obj) || obj.value === undefined) return { tag };
  const inner = unwrapItfValue(obj.value);
  const isEmpty = typeof inner === "object" && inner !== null && Object.keys(inner).length === 0;
  return isEmpty ? { tag } : { tag, value: inner };
}

export function unwrapItfValue(v: unknown): unknown {
  if (v === null || v === undefined || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(unwrapItfValue);
  const obj = v as Record<string, unknown>;
  if (typeof obj["#bigint"] === "string") return Number(obj["#bigint"]);
  if (typeof obj.tag === "string") return unwrapTagged(obj);
  const entries = Object.entries(obj)
    .filter(([k]) => k !== "__proto__" && k !== "constructor" && k !== "prototype")
    .map(([k, val]) => [k, unwrapItfValue(val)] as const);
  return Object.fromEntries(entries);
}

function tryGenerateItf(specPath: string, outPath: string): boolean {
  if (!existsSync(specPath)) return false;
  mkdirSync(dirname(outPath), { recursive: true });
  const proc = Bun.spawnSync([...resolveDefaultQuintCommand(), "run", "--max-steps=12", "--out-itf", outPath, specPath], {
    stdout: "pipe",
    stderr: "pipe"
  });
  return proc.exitCode === 0 && existsSync(outPath);
}

const CANONICAL_HOLD_VERDICT_ITF: ItfTrace = {
  vars: ["selVal", "busyScreen", "detailScreen", "lastAction", "lastArg"],
  states: [
    { "#meta": { index: 0 }, lastAction: "init", lastArg: 0, selVal: 0, busyScreen: false, detailScreen: 0 },
    { "#meta": { index: 1 }, lastAction: "action_start", lastArg: 1, selVal: 0, busyScreen: false, detailScreen: 0 },
    { "#meta": { index: 2 }, lastAction: "action_end", lastArg: 1, selVal: 0, busyScreen: false, detailScreen: 0 },
    { "#meta": { index: 3 }, lastAction: "unheld", lastArg: 1, selVal: 1, busyScreen: true, detailScreen: 1 },
    { "#meta": { index: 4 }, lastAction: "resolve", lastArg: 1, selVal: 1, busyScreen: true, detailScreen: 1 },
    { "#meta": { index: 5 }, lastAction: "land", lastArg: 1, selVal: 1, busyScreen: false, detailScreen: 1 }
  ]
};

const CANONICAL_GUESS_LANE_ITF: ItfTrace = {
  vars: ["truth", "cover", "guessScreen", "heldPanelOpen", "otherLatest", "visibleLive", "lastAction"],
  states: [
    { "#meta": { index: 0 }, lastAction: "init", truth: 1, cover: 0, guessScreen: 1, heldPanelOpen: false, otherLatest: 0, visibleLive: true },
    { "#meta": { index: 1 }, lastAction: "optimistic", truth: 1, cover: 2, guessScreen: 1, heldPanelOpen: false, otherLatest: 0, visibleLive: true },
    { "#meta": { index: 2 }, lastAction: "latest", truth: 1, cover: 2, guessScreen: 1, heldPanelOpen: false, otherLatest: 1, visibleLive: true },
    { "#meta": { index: 3 }, lastAction: "seam", truth: 1, cover: 0, guessScreen: 2, heldPanelOpen: false, otherLatest: 1, visibleLive: true },
    { "#meta": { index: 4 }, lastAction: "correct", truth: 3, cover: 0, guessScreen: 2, heldPanelOpen: false, otherLatest: 1, visibleLive: true },
    { "#meta": { index: 5 }, lastAction: "commit", truth: 3, cover: 0, guessScreen: 3, heldPanelOpen: false, otherLatest: 1, visibleLive: true }
  ]
};

function loadOrFallbackTrace(
  tracePath: string,
  specPath: string,
  fallback: ItfTrace
): { trace: ItfTrace; source: "quint-itf" | "canonical-fallback" } {
  if (!existsSync(tracePath)) tryGenerateItf(specPath, tracePath);
  if (existsSync(tracePath)) {
    const parsed = JSON.parse(readFileSync(tracePath, "utf8")) as ItfTrace;
    if (Array.isArray(parsed.states) && parsed.states.length > 0) {
      return { trace: parsed, source: "quint-itf" };
    }
  }
  return { trace: fallback, source: "canonical-fallback" };
}

function normalizeAction(raw: unknown): string {
  return String(unwrapItfValue(raw) ?? "init").toLowerCase();
}

function asNumber(raw: unknown, fallback: number): number {
  const v = unwrapItfValue(raw);
  return typeof v === "number" && !Number.isNaN(v) ? v : fallback;
}

function landPendingKeys(deck: AsyncDeck): void {
  const keys = new Set(deck.pending().map(item => item.flightId.split("#")[0]));
  for (const key of keys) deck.landAll(key, key);
}

interface HoldController {
  startAction: (arg: number) => void;
  setSelected: (id: number) => void;
  deck: AsyncDeck;
  flush: () => void;
  pendingActionEnd: boolean;
}

// Returns true when this transition must flush & drain host microtasks; returns
// false for pre-flush transitions so no spurious `await` tick leaks between steps.
function applyHoldActionSync(actionName: string, rawState: ItfState, ctrl: HoldController): boolean {
  const arg = asNumber(rawState.lastArg, asNumber(rawState.selVal, 1));
  if (actionName === "init") return false;
  if (actionName === "action_start") {
    ctrl.pendingActionEnd = true;
    return false;
  }
  if (actionName === "action_end") {
    // Calling the action stages the write; proposals stay hidden until flush (F-10).
    ctrl.startAction(arg);
    ctrl.pendingActionEnd = false;
    return false;
  }
  if (actionName === "unheld" || actionName === "flush" || actionName === "sync_inline") {
    return true;
  }
  if (actionName === "write" || actionName === "select") {
    ctrl.setSelected(arg);
    return true;
  }
  if (actionName === "resolve") {
    // Resolve promise synchronously; microtask landing happens on the subsequent `land` step.
    landPendingKeys(ctrl.deck);
    return false;
  }
  if (actionName === "land" || actionName === "rerun_continue") {
    landPendingKeys(ctrl.deck);
    return true;
  }
  return false;
}

function assertHoldState(
  step: number,
  actionName: string,
  rawState: ItfState,
  cut: ScreenCut
): { violations: RuleViolation[]; checks: number } {
  const violations: RuleViolation[] = [];
  let checks = 0;
  const busyExpected = unwrapItfValue(rawState.busyScreen);
  const detailExpected = unwrapItfValue(rawState.detailScreen);

  if (typeof busyExpected === "boolean") {
    checks += 1;
    if (cut.verdicts.busyScreen !== busyExpected) {
      violations.push({
        rule: "F-6",
        round: cut.round,
        message: `HoldVerdict step ${step} (${actionName}) busyScreen mismatch: expected ${busyExpected}, got ${cut.verdicts.busyScreen}`
      });
    }
  }
  if (typeof detailExpected === "number") {
    checks += 1;
    if (cut.visible.detailScreen !== detailExpected) {
      violations.push({
        rule: "F-1",
        round: cut.round,
        message: `HoldVerdict step ${step} (${actionName}) detailScreen mismatch: expected ${detailExpected}, got ${JSON.stringify(cut.visible.detailScreen)}`
      });
    }
  }
  return { violations, checks };
}

export async function replayHoldVerdict(rev = HEAD_REV): Promise<ReplayTraceResult> {
  const { trace, source } = loadOrFallbackTrace(HOLD_VERDICT_ITF, "formal/quint/HoldVerdict.qnt", CANONICAL_HOLD_VERDICT_ITF);
  const { mod: S } = await loadSignals({ rev, profile: "full-signals" });
  const rec = new TraceRecorder({ id: "replay-hold-verdict", profile: "full-signals" });
  const deck = createAsyncDeck(rec);
  const violations: RuleViolation[] = [];

  let setSelected!: (id: number) => void;
  let startAction!: (id: number) => void;
  let dispose!: () => void;

  S.createRoot((d: () => void) => {
    dispose = d;
    const [selected, sSel] = S.createSignal(0);
    setSelected = sSel;
    const card = S.createMemo(() => (selected() ? deck.ask<number>(`card-${selected()}`) : 0));
    startAction = S.action(function* (id: number) {
      sSel(id);
    });
    const detail = S.createMemo(() => {
      const s = selected();
      if (!s) return 0;
      S.createRenderEffect(() => S.isPending(card), (b: boolean) => {
        rec.recordVerdict("busyScreen", b);
      });
      return s;
    });
    S.createRenderEffect(() => S.isPending(card), (b: boolean) => {
      rec.recordVerdict("busyScreen", b);
    });
    S.createRenderEffect(detail, (v: number) => {
      rec.recordPaint("detailScreen", v);
    });
  });

  await drainHost(S.flush);

  const ctrl: HoldController = {
    startAction: id => startAction(id),
    setSelected: id => setSelected(id),
    deck,
    flush: S.flush,
    pendingActionEnd: false
  };

  let steps = 0;
  let strictAssertions = 0;
  for (const rawState of trace.states) {
    const actionName = normalizeAction(rawState.lastAction);
    steps += 1;
    const shouldDrain = applyHoldActionSync(actionName, rawState, ctrl);
    if (shouldDrain) await drainHost(S.flush);
    const cut = rec.commitCut(deck.pendingCount());
    const checked = assertHoldState(steps, actionName, rawState, cut);
    strictAssertions += checked.checks;
    violations.push(...checked.violations);
  }

  landPendingKeys(deck);
  await drainHost(S.flush);
  const finalCut = rec.commitCut(deck.pendingCount());
  violations.push(...checkQuiescenceClean(finalCut, rec.events, { expectedVerdicts: { busyScreen: false } }));
  dispose();

  return { model: "HoldVerdict", source, stepsReplayed: steps, strictAssertions, ok: violations.length === 0, violations };
}

interface GuessController {
  stageOptimistic: (val: number) => void;
  setOther: (val: number) => void;
  stageTruth: (val: number) => void;
  openPanel: () => void;
  flushSeam: () => Promise<void>;
  commitAll: (truthVal: number) => Promise<void>;
  revertGuess: () => Promise<void>;
  deck: AsyncDeck;
  flush: () => void;
}

async function applyGuessAction(actionName: string, rawState: ItfState, ctrl: GuessController): Promise<void> {
  if (actionName === "init") return;
  if (actionName === "optimistic") {
    // Stage optimistic cover before flush seam (F-10: proposals stay hidden until flush).
    ctrl.stageOptimistic(asNumber(rawState.cover, 2));
    return;
  }
  if (actionName === "latest") {
    ctrl.setOther(asNumber(rawState.otherLatest, 1));
    return;
  }
  if (actionName === "seam") {
    await ctrl.flushSeam();
    return;
  }
  if (actionName === "correct") {
    ctrl.stageTruth(asNumber(rawState.truth, 3));
    return;
  }
  if (actionName === "commit" || actionName === "land") {
    await ctrl.commitAll(asNumber(rawState.truth, 3));
    return;
  }
  if (actionName === "revert" || actionName === "end_unseen") {
    await ctrl.revertGuess();
    return;
  }
  if (actionName.includes("hold") || actionName.includes("panel")) {
    ctrl.openPanel();
    await drainHost(ctrl.flush);
  }
}

function assertGuessState(
  step: number,
  actionName: string,
  rawState: ItfState,
  cut: ScreenCut,
  visibleLive: boolean
): { violations: RuleViolation[]; checks: number } {
  const violations: RuleViolation[] = [];
  let checks = 0;
  const expectedGuess = unwrapItfValue(rawState.guessScreen);
  const expectedHeldOpen = unwrapItfValue(rawState.heldPanelOpen);
  const expectedOther = unwrapItfValue(rawState.otherLatest);
  const expectedLive = unwrapItfValue(rawState.visibleLive);

  if (typeof expectedGuess === "number") {
    checks += 1;
    if (!deepEqual(cut.visible.guessScreen, expectedGuess)) {
      violations.push({
        rule: "F-11",
        round: cut.round,
        message: `GuessLane step ${step} (${actionName}) guessScreen mismatch: expected ${expectedGuess}, got ${JSON.stringify(cut.visible.guessScreen)}`
      });
    }
  }
  if (typeof expectedHeldOpen === "boolean") {
    checks += 1;
    if (cut.visible.heldPanelOpen !== expectedHeldOpen) {
      violations.push({
        rule: "F-1",
        round: cut.round,
        message: `GuessLane step ${step} (${actionName}) heldPanelOpen mismatch: expected ${expectedHeldOpen}, got ${cut.visible.heldPanelOpen}`
      });
    }
  }
  if (typeof expectedOther === "number") {
    checks += 1;
    if (!deepEqual(cut.visible.otherLatest, expectedOther)) {
      violations.push({
        rule: "F-6",
        round: cut.round,
        message: `GuessLane step ${step} (${actionName}) otherLatest mismatch: expected ${expectedOther}, got ${JSON.stringify(cut.visible.otherLatest)}`
      });
    }
  }
  if (typeof expectedLive === "boolean") {
    checks += 1;
    if (visibleLive !== expectedLive) {
      violations.push({
        rule: "D-34",
        round: cut.round,
        message: `GuessLane step ${step} (${actionName}) visibleLive mismatch: expected ${expectedLive}, got ${visibleLive}`
      });
    }
  }
  return { violations, checks };
}

export async function replayGuessLane(rev = HEAD_REV): Promise<ReplayTraceResult> {
  const { trace, source } = loadOrFallbackTrace(GUESS_LANE_ITF, "formal/quint/GuessLane.qnt", CANONICAL_GUESS_LANE_ITF);
  const { mod: S } = await loadSignals({ rev, profile: "full-signals" });
  const rec = new TraceRecorder({ id: "replay-guess-lane", profile: "full-signals" });
  const deck = createAsyncDeck(rec);
  const violations: RuleViolation[] = [];

  let setTruth!: (v: number) => void;
  let setOther!: (v: number) => void;
  let setPick!: (v: number) => void;
  let startGuess!: (g: number) => void;
  let dispose!: () => void;
  let stagedGuess: number | null = null;
  let stagedTruth: number | null = null;
  let visibleLive = true;

  S.createRoot((d: () => void) => {
    dispose = d;
    const [truth, sTruth] = S.createSignal(1);
    const [other, sOther] = S.createSignal(0);
    const [pick, sPick] = S.createSignal(0);
    setTruth = sTruth;
    setOther = sOther;
    setPick = sPick;

    const [guess, setGuess] = S.createOptimistic(() => truth());
    const panelData = S.createMemo(() => (pick() ? deck.ask<string>(`panel-${pick()}`) : "closed"));

    startGuess = S.action(function* (g: number) {
      setGuess(g);
      yield deck.ask("guess-act");
      if (stagedTruth !== null) {
        sTruth(stagedTruth);
        stagedTruth = null;
      }
    });

    S.createRenderEffect(guess, (v: number) => {
      rec.recordPaint("guessScreen", v);
    });
    S.createRenderEffect(() => panelData() !== "closed", (open: boolean) => {
      rec.recordPaint("heldPanelOpen", open);
    });
    S.createRenderEffect(() => S.latest(other), (v: number) => {
      rec.recordPaint("otherLatest", v);
    });
    S.onCleanup(() => {
      visibleLive = false;
    });
  });

  await drainHost(S.flush);

  const ctrl: GuessController = {
    stageOptimistic: val => {
      stagedGuess = val;
    },
    setOther: val => {
      setOther(val);
      S.flush();
    },
    stageTruth: val => {
      stagedTruth = val;
    },
    openPanel: () => setPick(1),
    flushSeam: async () => {
      if (stagedGuess !== null) {
        const g = stagedGuess;
        stagedGuess = null;
        startGuess(g);
      }
      await drainHost(S.flush);
    },
    commitAll: async truthVal => {
      if (stagedTruth === null) stagedTruth = truthVal;
      deck.landAll("guess-act");
      deck.landAll("panel-1", "open-1");
      await drainHost(S.flush);
      if (rec.latestCut()?.visible.guessScreen !== truthVal) {
        setTruth(truthVal);
        await drainHost(S.flush);
      }
    },
    revertGuess: async () => {
      stagedTruth = null;
      deck.landAll("guess-act");
      await drainHost(S.flush);
    },
    deck,
    flush: S.flush
  };

  let steps = 0;
  let strictAssertions = 0;
  for (const rawState of trace.states) {
    const actionName = normalizeAction(rawState.lastAction);
    steps += 1;
    await applyGuessAction(actionName, rawState, ctrl);
    const cut = rec.commitCut(deck.pendingCount());
    const checked = assertGuessState(steps, actionName, rawState, cut, visibleLive);
    strictAssertions += checked.checks;
    violations.push(...checked.violations);
  }

  deck.landAll("guess-act");
  deck.landAll("panel-1", "open-1");
  await drainHost(S.flush);
  const finalCut = rec.commitCut(deck.pendingCount());
  violations.push(...checkQuiescenceClean(finalCut, rec.events));
  dispose();

  return { model: "GuessLane", source, stepsReplayed: steps, strictAssertions, ok: violations.length === 0, violations };
}

export async function runQuintReplay(rev = HEAD_REV): Promise<ReplaySummary> {
  const results = [await replayHoldVerdict(rev), await replayGuessLane(rev)];
  return { rev, results, allPassed: results.every(r => r.ok) };
}

if (import.meta.main) {
  const summary = await runQuintReplay();
  for (const r of summary.results) {
    console.log(
      `Replay ${r.model} (${r.source}): ${r.stepsReplayed} steps, ${r.strictAssertions} strict assertions — ${r.ok ? "PASS" : `FAIL (${r.violations.length} violations)`}`
    );
    for (const v of r.violations) console.log(`  [${v.rule}] ${v.message}`);
  }
  if (!summary.allPassed) process.exit(1);
}
