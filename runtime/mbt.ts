import { HEAD_REV, loadSignals, type SignalsModule } from "./compiler.js";
import { createAsyncDeck, drainHost, TraceRecorder } from "./driver.js";
import {
  checkNoTearing,
  checkQuiescenceClean,
  checkStoreViewParity,
  combineReports,
  type OracleReport,
  type RuleViolation
} from "./oracle.js";

export type MbtOp =
  | { kind: "write_sel"; value: number }
  | { kind: "multi_write"; sel: number; base: number }
  | { kind: "settle_card"; latest: boolean; tag: number }
  | { kind: "reject_card" }
  | { kind: "refresh_card" }
  | { kind: "action_guess"; guess: number; newBase?: number }
  | { kind: "resolve_action" }
  | { kind: "store_mutate"; delta: number }
  | { kind: "store_reconcile_same_ref" }
  | { kind: "toggle_mount" }
  | { kind: "drain" };

export interface MbtSeedFailure {
  seed: number;
  originalOps: number;
  shrunkOps: MbtOp[];
  violations: RuleViolation[];
}

export interface MbtRunReport {
  rev: string;
  seeds: number;
  opsPerSeed: number;
  totalOps: number;
  quiescentChecks: number;
  elapsedMs: number;
  failures: MbtSeedFailure[];
}

function createRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nextInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

const OP_WEIGHTS: { limit: number; make: (rng: () => number, idx: number) => MbtOp }[] = [
  { limit: 0.14, make: rng => ({ kind: "write_sel", value: nextInt(rng, 1, 5) }) },
  { limit: 0.24, make: rng => ({ kind: "multi_write", sel: nextInt(rng, 1, 5), base: nextInt(rng, 10, 50) }) },
  { limit: 0.42, make: (rng, i) => ({ kind: "settle_card", latest: rng() < 0.45, tag: i }) },
  { limit: 0.48, make: () => ({ kind: "reject_card" }) },
  { limit: 0.56, make: () => ({ kind: "refresh_card" }) },
  { limit: 0.67, make: rng => ({ kind: "action_guess", guess: nextInt(rng, 100, 199), newBase: rng() < 0.5 ? nextInt(rng, 10, 50) : undefined }) },
  { limit: 0.77, make: () => ({ kind: "resolve_action" }) },
  { limit: 0.85, make: rng => ({ kind: "store_mutate", delta: nextInt(rng, 1, 9) }) },
  { limit: 0.91, make: () => ({ kind: "store_reconcile_same_ref" }) },
  { limit: 0.96, make: () => ({ kind: "toggle_mount" }) },
  { limit: 1.01, make: () => ({ kind: "drain" }) }
];

export function generateOps(seed: number, count: number): MbtOp[] {
  const rng = createRng(seed);
  const ops: MbtOp[] = [];
  for (let i = 0; i < count; i++) {
    const roll = rng();
    const bucket = OP_WEIGHTS.find(w => roll < w.limit) ?? OP_WEIGHTS[OP_WEIGHTS.length - 1];
    ops.push(bucket.make(rng, i));
  }
  return ops;
}

interface CardFlight {
  gen: number;
  sel: number;
  resolve: (v: string) => void;
  reject: (e: Error) => void;
}

interface HarnessState {
  selModel: number;
  baseModel: number;
  mountedModel: boolean;
  storeValModel: number;
  latestCardGen: number;
  cardExpected: string;
  cardErrored: boolean;
  liveMounts: number;
  openActions: (() => void)[];
  cardFlights: CardFlight[];
  quiescentChecks: number;
}

function buildHarness(S: SignalsModule, seed: number) {
  const rec = new TraceRecorder({ id: `mbt-seed-${seed}`, profile: "full-signals" });
  const deck = createAsyncDeck(rec);
  const source = { id: 1, v: 10 };

  const st: HarnessState = {
    selModel: 1,
    baseModel: 10,
    mountedModel: true,
    storeValModel: 10,
    latestCardGen: 0,
    cardExpected: "card-1@init",
    cardErrored: false,
    liveMounts: 0,
    openActions: [],
    cardFlights: [],
    quiescentChecks: 0
  };

  let setSel!: (v: number) => void;
  let setBase!: (v: number) => void;
  let setMounted!: (v: boolean) => void;
  let setOpt!: (v: number) => void;
  let setStore!: (fn: any) => void;
  let refreshCard!: () => void;
  let storeRef!: { id: number; v: number };
  let projRef!: { id: number; label: string }[];

  const dispose = S.createRoot((d: () => void) => {
    const [sel, sSel] = S.createSignal(1);
    const [base, sBase] = S.createSignal(10);
    const [mounted, sMounted] = S.createSignal(true);
    setSel = sSel;
    setBase = sBase;
    setMounted = sMounted;

    const derived = S.createMemo(() => sel() * 10);
    const card = S.createMemo(() => {
      const s = sel();
      const gen = ++st.latestCardGen;
      return new Promise<string>((resolve, reject) => {
        st.cardFlights.push({ gen, sel: s, resolve, reject });
        rec.recordAsk("card", `card-${s}#${gen}`);
      });
    });
    const safeCard = S.createErrorBoundary(card, () => "err");
    const [opt, sOpt] = S.createOptimistic(() => base());
    setOpt = sOpt;

    const [store, sStore] = S.createStore(source);
    storeRef = store;
    setStore = sStore;
    const proj = S.createProjection(() => [{ id: store.id, label: `v=${store.v}` }], [], { key: "id" });
    projRef = proj;

    refreshCard = () => S.refresh(card);

    S.createRenderEffect(sel, (v: number) => {
      rec.recordPaint("sel", v);
    });
    S.createRenderEffect(derived, (v: number) => {
      rec.recordPaint("derived", v);
    });
    S.createRenderEffect(safeCard, (v: string) => {
      rec.recordPaint("card", v);
    });
    S.createRenderEffect(() => S.isPending(card), (p: boolean) => {
      rec.recordVerdict("cardPending", p);
    });
    S.createRenderEffect(() => S.latest(sel), (v: number) => {
      rec.recordPaint("latestSel", v);
    });
    S.createRenderEffect(opt, (v: number) => {
      rec.recordPaint("opt", v);
    });
    S.createRenderEffect(() => `${store.v}|${proj[0]?.label ?? ""}`, (v: string) => {
      rec.recordPaint("storeProj", v);
    });
    S.createRenderEffect(
      () => {
        if (!mounted()) return;
        st.liveMounts += 1;
        S.onCleanup(() => {
          st.liveMounts -= 1;
          rec.recordCleanup("childMount", 1);
        });
        S.createRenderEffect(() => derived(), (v: number) => {
          rec.recordPaint("childDerived", v);
        });
      },
      () => {}
    );
    return d;
  });

  return { rec, deck, source, st, setSel, setBase, setMounted, setOpt, setStore, refreshCard, storeRef, projRef, dispose };
}

type Harness = ReturnType<typeof buildHarness>;

async function microDrain(flushFn: () => void): Promise<void> {
  flushFn();
  await Promise.resolve();
  flushFn();
}

function resolveAllPending(h: Harness, tag: string): void {
  for (const resume of h.st.openActions.splice(0)) resume();
  const pending = h.st.cardFlights.splice(0);
  for (const f of pending) {
    const val = `card-${f.sel}@${tag}`;
    f.resolve(val);
    if (f.gen === h.st.latestCardGen) {
      h.st.cardExpected = val;
      h.st.cardErrored = false;
    }
  }
}

async function verifyQuiescence(S: SignalsModule, h: Harness, tag: string): Promise<RuleViolation[]> {
  for (let pass = 0; pass < 3; pass++) {
    resolveAllPending(h, `${tag}-${pass}`);
    await drainHost(S.flush, 2);
    if (h.st.cardFlights.length === 0 && h.st.openActions.length === 0) break;
  }
  const cut = h.rec.commitCut(h.st.cardFlights.length + h.st.openActions.length);
  h.st.quiescentChecks += 1;

  const expectedCard = h.st.cardErrored ? "err" : h.st.cardExpected;
  const expectedStoreProj = `${h.st.storeValModel}|v=${h.st.storeValModel}`;
  const expectedMounts = h.st.mountedModel ? 1 : 0;

  const vMounts: RuleViolation[] =
    h.st.liveMounts === expectedMounts
      ? []
      : [{ rule: "D-34", round: cut.round, message: `Mounted owner leak: expected ${expectedMounts}, got ${h.st.liveMounts}` }];

  const vTearing = checkNoTearing(cut, [
    { name: "derived equals sel*10", rule: "F-1", check: vis => vis.derived === Number(vis.sel) * 10 },
    {
      name: "card generation matches committed sel when non-errored",
      rule: "F-1",
      check: vis => vis.card === "err" || String(vis.card).startsWith(`card-${vis.sel}@`)
    }
  ]);

  const vQuiesce = checkQuiescenceClean(cut, h.rec.events, {
    expectedVisible: {
      sel: h.st.selModel,
      derived: h.st.selModel * 10,
      latestSel: h.st.selModel,
      card: expectedCard,
      opt: h.st.baseModel,
      storeProj: expectedStoreProj
    },
    expectedVerdicts: { cardPending: false },
    allowErrors: true
  });

  const vStore = checkStoreViewParity(h.storeRef.v, h.st.storeValModel, "mbt store.v");
  return [...vMounts, ...vTearing, ...vQuiesce, ...vStore];
}

type OpHandler = (S: SignalsModule, h: Harness, op: any, idx: number) => Promise<void>;

const OP_HANDLERS: Record<MbtOp["kind"], OpHandler> = {
  write_sel: async (S, h, op: Extract<MbtOp, { kind: "write_sel" }>) => {
    h.st.selModel = op.value;
    h.setSel(op.value);
    await microDrain(S.flush);
  },
  multi_write: async (S, h, op: Extract<MbtOp, { kind: "multi_write" }>) => {
    h.st.selModel = op.sel;
    h.st.baseModel = op.base;
    h.setSel(op.sel);
    h.setBase(op.base);
    await microDrain(S.flush);
  },
  settle_card: async (S, h, op: Extract<MbtOp, { kind: "settle_card" }>) => {
    if (h.st.cardFlights.length === 0) return;
    const f = op.latest ? h.st.cardFlights.pop()! : h.st.cardFlights.shift()!;
    const val = `card-${f.sel}@${op.tag}`;
    f.resolve(val);
    if (f.gen === h.st.latestCardGen) {
      h.st.cardExpected = val;
      h.st.cardErrored = false;
    }
    await microDrain(S.flush);
  },
  reject_card: async (S, h, _op, idx) => {
    if (h.st.cardFlights.length === 0) return;
    const f = h.st.cardFlights.pop()!;
    f.reject(new Error(`net-err-${idx}`));
    if (f.gen === h.st.latestCardGen) {
      h.st.cardErrored = true;
    }
    await microDrain(S.flush);
  },
  refresh_card: async (S, h) => {
    h.refreshCard();
    await microDrain(S.flush);
  },
  action_guess: async (S, h, op: Extract<MbtOp, { kind: "action_guess" }>) => {
    const act = S.action(function* () {
      h.setOpt(op.guess);
      yield new Promise<void>(resolve => {
        h.st.openActions.push(resolve);
      });
      if (op.newBase !== undefined) {
        h.st.baseModel = op.newBase;
        h.setBase(op.newBase);
      }
    });
    act();
    await microDrain(S.flush);
  },
  resolve_action: async (S, h) => {
    const resume = h.st.openActions.shift();
    if (!resume) return;
    resume();
    await microDrain(S.flush);
  },
  store_mutate: async (S, h, op: Extract<MbtOp, { kind: "store_mutate" }>) => {
    h.st.storeValModel = h.source.v + op.delta;
    h.setStore((d: { v: number }) => {
      d.v = h.st.storeValModel;
    });
    await microDrain(S.flush);
  },
  store_reconcile_same_ref: async (S, h) => {
    h.st.storeValModel = h.source.v;
    h.setStore(S.reconcile(h.source, "id"));
    await microDrain(S.flush);
  },
  toggle_mount: async (S, h) => {
    h.st.mountedModel = !h.st.mountedModel;
    h.setMounted(h.st.mountedModel);
    await microDrain(S.flush);
  },
  drain: async S => {
    await drainHost(S.flush, 2);
  }
};

export async function runSeedOps(
  S: SignalsModule,
  seed: number,
  ops: MbtOp[]
): Promise<{ report: OracleReport; quiescentChecks: number }> {
  const h = buildHarness(S, seed);
  const violations: RuleViolation[] = [];

  try {
    await microDrain(S.flush);
    violations.push(...(await verifyQuiescence(S, h, "init")));

    for (let i = 0; i < ops.length && violations.length === 0; i++) {
      const op = ops[i];
      await OP_HANDLERS[op.kind](S, h, op, i);
      if (op.kind === "drain" || (i + 1) % 55 === 0) {
        violations.push(...(await verifyQuiescence(S, h, `chk-${i}`)));
      }
    }

    if (violations.length === 0) {
      violations.push(...(await verifyQuiescence(S, h, "final")));
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    violations.push({ rule: "INV-7", message: `Runtime/invariant exception: ${msg}` });
  } finally {
    h.dispose();
  }

  return { report: combineReports(violations), quiescentChecks: h.st.quiescentChecks };
}

export async function shrinkFailingOps(
  rev: string,
  seed: number,
  ops: MbtOp[]
): Promise<{ shrunkOps: MbtOp[]; violations: RuleViolation[] }> {
  let best = [...ops];
  let bestViolations: RuleViolation[] = [];

  const testCandidate = async (cand: MbtOp[]): Promise<RuleViolation[] | null> => {
    const { mod } = await loadSignals({ rev, profile: "full-signals" });
    const { report } = await runSeedOps(mod, seed, cand);
    return report.ok ? null : report.violations;
  };

  let chunkSize = Math.max(1, Math.floor(best.length / 2));
  while (chunkSize >= 1 && best.length > 1) {
    let shrank = false;
    for (let i = 0; i < best.length; i += chunkSize) {
      const cand = [...best.slice(0, i), ...best.slice(i + chunkSize)];
      if (cand.length === 0) continue;
      const v = await testCandidate(cand);
      if (v) {
        best = cand;
        bestViolations = v;
        shrank = true;
        break;
      }
    }
    if (!shrank) chunkSize = Math.floor(chunkSize / 2);
  }
  return { shrunkOps: best, violations: bestViolations };
}

export async function runMbtSuite(opts: { rev?: string; seeds?: number; opsPerSeed?: number } = {}): Promise<MbtRunReport> {
  const rev = opts.rev ?? HEAD_REV;
  const seeds = opts.seeds ?? 50;
  const opsPerSeed = opts.opsPerSeed ?? 220;
  const started = performance.now();
  const failures: MbtSeedFailure[] = [];
  let quiescentChecks = 0;

  for (let s = 1; s <= seeds; s++) {
    const { mod } = await loadSignals({ rev, profile: "full-signals" });
    const ops = generateOps(s * 9973 + 17, opsPerSeed);
    const { report, quiescentChecks: checks } = await runSeedOps(mod, s, ops);
    quiescentChecks += checks;
    if (!report.ok) {
      const shrunk = await shrinkFailingOps(rev, s, ops);
      failures.push({
        seed: s,
        originalOps: ops.length,
        shrunkOps: shrunk.shrunkOps,
        violations: shrunk.violations.length > 0 ? shrunk.violations : report.violations
      });
    }
  }

  return {
    rev,
    seeds,
    opsPerSeed,
    totalOps: seeds * opsPerSeed,
    quiescentChecks,
    elapsedMs: Math.round(performance.now() - started),
    failures
  };
}

if (import.meta.main) {
  const report = await runMbtSuite();
  console.log(
    `Stateful MBT (rev=${report.rev}): ${report.totalOps} ops across ${report.seeds} seeds (${report.quiescentChecks} quiescent cuts) in ${report.elapsedMs}ms — ${report.failures.length} failures`
  );
  for (const f of report.failures) {
    console.log(`  Seed ${f.seed} FAILED (shrunk ${f.originalOps} -> ${f.shrunkOps.length} ops):`);
    for (const v of f.violations.slice(0, 3)) console.log(`    [${v.rule}] ${v.message}`);
  }
  if (report.failures.length > 0) process.exit(1);
}
