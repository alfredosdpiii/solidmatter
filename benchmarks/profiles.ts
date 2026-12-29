import { compileSignals, HEAD_REV, loadSignals, type BundleProfile, type CompiledBundle } from "../runtime/compiler.js";
import { createAsyncDeck, drainHost, TraceRecorder } from "../runtime/driver.js";
import { checkQuiescenceClean, checkStoreViewParity, combineReports, deepEqual, type RuleViolation } from "../runtime/oracle.js";

export interface ProfileCheckResult {
  profile: BundleProfile;
  bundle: CompiledBundle;
  hooksOk: boolean;
  behaviorOk: boolean;
  violations: RuleViolation[];
}

export interface ProfilesReport {
  rev: string;
  results: ProfileCheckResult[];
  sizeOrderOk: boolean;
  allPassed: boolean;
}

function verifyCoreOnlyBehavior(mod: Record<string, any>): RuleViolation[] {
  const rec = new TraceRecorder({ id: "profile-core-only", profile: "core-only" });
  const paints: string[] = [];
  let cleanups = 0;

  let setA!: (v: number) => void;
  let sum!: () => number;
  const dispose = mod.createRoot((d: () => void) => {
    const [a, set] = mod.createSignal(1);
    setA = set;
    const b = mod.createMemo(() => a() * 2);
    const c = mod.createMemo(() => a() * 3);
    sum = mod.createMemo(() => b() + c());

    mod.createRenderEffect(
      () => {
        mod.onCleanup(() => {
          cleanups += 1;
          rec.recordCleanup("sum", a());
        });
        return `${a()}:${sum()}`;
      },
      (v: string) => {
        paints.push(v);
        rec.recordPaint("sum", v);
      }
    );
    return d;
  });

  mod.flush();
  setA(4);
  mod.flush();
  const peeked = mod.untrack(() => sum());
  rec.recordPaint("untrack", peeked);

  const cut = rec.commitCut(0);
  dispose();

  const violations: RuleViolation[] = [];
  if (!deepEqual(paints, ["1:5", "4:20"])) {
    violations.push({
      rule: "F-1",
      message: `Diamond glitch or missed paint on core-only: got ${JSON.stringify(paints)}`
    });
  }
  if (cleanups < 2) {
    violations.push({
      rule: "D-34",
      message: `Expected at least 2 cleanup runs (re-run + dispose), got ${cleanups}`
    });
  }
  violations.push(
    ...checkQuiescenceClean(cut, rec.events, {
      expectedVisible: { sum: "4:20", untrack: 20 }
    })
  );
  return violations;
}

async function verifyCoreAsyncBehavior(mod: Record<string, any>): Promise<RuleViolation[]> {
  const rec = new TraceRecorder({ id: "profile-core-async", profile: "core+async" });
  const deck = createAsyncDeck(rec);

  let runSave!: () => void;
  let reload!: () => void;
  let dispose!: () => void;

  mod.createRoot((d: () => void) => {
    dispose = d;
    const [sel, setSel] = mod.createSignal(1);
    const data = mod.createMemo(() => deck.ask<string>(`item-${sel()}`, "data"));
    const bounded = mod.createLoadingBoundary(data, () => "loading");

    mod.createRenderEffect(bounded, (v: string) => rec.recordPaint("screen", v));
    reload = () => mod.refresh(data);
    runSave = mod.action(function* () {
      setSel(2);
    });
  });

  await drainHost(mod.flush);
  const c0 = rec.commitCut(deck.pendingCount());

  deck.landAll("item-1", "one");
  await drainHost(mod.flush);
  const c1 = rec.commitCut(deck.pendingCount());

  runSave();
  await drainHost(mod.flush);
  deck.landAll("item-2", "two");
  await drainHost(mod.flush);
  const c2 = rec.commitCut(deck.pendingCount());

  reload();
  await drainHost(mod.flush);
  deck.landAll("item-2", "two-refreshed");
  await drainHost(mod.flush);
  const c3 = rec.commitCut(deck.pendingCount());

  const resolved = await mod.resolve(() => "resolved-ok");
  dispose();

  const violations: RuleViolation[] = [];
  if (c0.visible.screen !== "loading") {
    violations.push({ rule: "F-4", message: `Expected loading fallback, got ${JSON.stringify(c0.visible.screen)}` });
  }
  if (c1.visible.screen !== "one") {
    violations.push({ rule: "F-1", message: `Expected initial landing "one", got ${JSON.stringify(c1.visible.screen)}` });
  }
  if (c2.visible.screen !== "two") {
    violations.push({ rule: "F-1", message: `Expected action switch "two", got ${JSON.stringify(c2.visible.screen)}` });
  }
  if (resolved !== "resolved-ok") {
    violations.push({ rule: "F-1", message: `resolve() returned ${JSON.stringify(resolved)}` });
  }
  violations.push(
    ...checkQuiescenceClean(c3, rec.events, {
      expectedVisible: { screen: "two-refreshed" }
    })
  );
  return violations;
}

async function verifyFullSignalsBehavior(mod: Record<string, any>): Promise<RuleViolation[]> {
  const rec = new TraceRecorder({ id: "profile-full-signals", profile: "full-signals" });
  const deck = createAsyncDeck(rec);
  const source = { id: 1, v: 10 };

  let dispose!: () => void;
  let guessAct!: () => void;
  let setStore!: (fn: any) => void;
  let store!: { id: number; v: number };

  mod.createRoot((d: () => void) => {
    dispose = d;
    const [sel, setSel] = mod.createSignal(1);
    const ans = mod.createMemo(() => deck.ask<number>(`q-${sel()}`, "ans"));
    const [opt, setOpt] = mod.createOptimistic(() => ans());
    const [s, setS] = mod.createStore(source);
    store = s;
    setStore = setS;

    mod.createRenderEffect(() => mod.isPending(ans), (p: boolean) => rec.recordVerdict("ans", p));
    mod.createRenderEffect(() => mod.latest(sel), (v: number) => rec.recordPaint("latestSel", v));
    mod.createRenderEffect(opt, (v: number) => rec.recordPaint("opt", v));
    mod.createRenderEffect(() => s.v, (v: number) => rec.recordPaint("storeV", v));

    guessAct = mod.action(function* () {
      setOpt(99);
      yield deck.ask("act", "act");
      setSel(2);
    });
  });

  await drainHost(mod.flush);
  deck.landAll("q-1", 10);
  await drainHost(mod.flush);

  guessAct();
  await drainHost(mod.flush);
  const duringGuess = rec.commitCut(deck.pendingCount());

  deck.landAll("act");
  await drainHost(mod.flush);
  deck.landAll("q-2", 20);
  await drainHost(mod.flush);

  setStore((d: { v: number }) => {
    d.v = 77;
  });
  mod.flush();
  setStore(mod.reconcile(source, "id"));
  mod.flush();

  const finalCut = rec.commitCut(deck.pendingCount());
  dispose();

  const violations: RuleViolation[] = [];
  if (duringGuess.visible.opt !== 99) {
    violations.push({ rule: "F-11", message: `Expected optimistic guess 99, got ${JSON.stringify(duringGuess.visible.opt)}` });
  }
  violations.push(...checkStoreViewParity(store.v, 10, "full-signals reconcile"));
  violations.push(
    ...checkQuiescenceClean(finalCut, rec.events, {
      expectedVisible: { opt: 20, latestSel: 2, storeV: 10 },
      expectedVerdicts: { ans: false }
    })
  );
  return violations;
}

function checkProfileHooks(profile: BundleProfile, bundle: CompiledBundle): RuleViolation[] {
  const violations: RuleViolation[] = [];
  if (profile === "core-only") {
    if (bundle.hasGuessHooks) violations.push({ rule: "C-5", message: "core-only bundle unexpectedly includes installGuessHooks" });
    if (bundle.hasStoreHooks) violations.push({ rule: "C-5", message: "core-only bundle unexpectedly includes installStoreHooks" });
    if (bundle.hasVerdictHooks) violations.push({ rule: "C-5", message: "core-only bundle unexpectedly includes installVerdictHooks" });
  } else if (profile === "core+async") {
    if (bundle.hasStoreHooks) violations.push({ rule: "C-5", message: "core+async bundle unexpectedly includes installStoreHooks" });
    if (bundle.hasGuessHooks) violations.push({ rule: "C-5", message: "core+async bundle unexpectedly includes installGuessHooks" });
  } else if (profile === "full-signals") {
    if (!bundle.hasGuessHooks || !bundle.hasStoreHooks || !bundle.hasVerdictHooks) {
      violations.push({ rule: "C-5", message: "full-signals bundle is missing expected hook installers" });
    }
  }
  return violations;
}

export async function runProfilesBenchmark(rev = HEAD_REV): Promise<ProfilesReport> {
  const profiles: BundleProfile[] = ["core-only", "core+async", "full-signals"];
  const results: ProfileCheckResult[] = [];

  for (const profile of profiles) {
    const { bundle, mod } = await loadSignals({ rev, profile });
    const hookViolations = checkProfileHooks(profile, bundle);
    const behaviorViolations =
      profile === "core-only"
        ? verifyCoreOnlyBehavior(mod)
        : profile === "core+async"
          ? await verifyCoreAsyncBehavior(mod)
          : await verifyFullSignalsBehavior(mod);

    const combined = combineReports(hookViolations, behaviorViolations);
    results.push({
      profile,
      bundle,
      hooksOk: hookViolations.length === 0,
      behaviorOk: behaviorViolations.length === 0,
      violations: combined.violations
    });
  }

  const [core, asyncP, full] = results;
  const sizeOrderOk = core.bundle.sizeBytes < asyncP.bundle.sizeBytes && asyncP.bundle.sizeBytes < full.bundle.sizeBytes;
  const allPassed = sizeOrderOk && results.every(r => r.hooksOk && r.behaviorOk);
  return { rev, results, sizeOrderOk, allPassed };
}

if (import.meta.main) {
  const report = await runProfilesBenchmark();
  console.log(`C-5 Bundle Profile Verification (rev=${report.rev})`);
  console.log("Profile        | Size (B) | GuessHook | StoreHook | VerdictHook | Hooks | Behavior");
  console.log("---------------+----------+-----------+-----------+-------------+-------+---------");
  for (const r of report.results) {
    const b = r.bundle;
    console.log(
      `${r.profile.padEnd(14)} | ${String(b.sizeBytes).padStart(8)} | ${String(b.hasGuessHooks).padEnd(9)} | ${String(b.hasStoreHooks).padEnd(9)} | ${String(b.hasVerdictHooks).padEnd(11)} | ${r.hooksOk ? "PASS " : "FAIL "} | ${r.behaviorOk ? "PASS" : "FAIL"}`
    );
    for (const v of r.violations) console.log(`  [${v.rule}] ${v.message}`);
  }
  console.log(`Size monotonicity (core-only < core+async < full-signals): ${report.sizeOrderOk ? "PASS" : "FAIL"}`);
  if (!report.allPassed) process.exit(1);
}
