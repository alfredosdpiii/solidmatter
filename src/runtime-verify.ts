import { verifyAppWithQuint } from "./quint-gen.ts";
import type {
  ActionGate,
  ActionSpec,
  AppHandle,
  AppSpec,
  AsyncSourceSpec,
  ControlledFlight,
  PaintRecord,
  PrimitiveDomainValue,
  RuntimeCommand,
  RuntimeControls,
  RuntimeCounterexample,
  RuntimeErrorRecord,
  RuntimeInvariantContext,
  RuntimeVerifyResult,
  ScreenSpec,
  SolidSignalsModule,
  VerifyAppOptions,
  VerifyAppResult,
} from "./types.ts";

class SeededRng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0 || 1;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  int(maxExclusive: number): number {
    return maxExclusive <= 1 ? 0 : Math.floor(this.next() * maxExclusive);
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(items.length)]!;
  }
}

interface InternalFlight<T = string | number> extends ControlledFlight<T> {
  settled: boolean;
}

interface InternalGate extends ActionGate {
  settled: boolean;
}

interface HarnessState {
  nextId: number;
  step: number;
  paintsThisStep: number;
  flights: InternalFlight[];
  gates: InternalGate[];
  flightOrdinals: Map<string, number>;
  gateOrdinals: Map<string, number>;
  paints: PaintRecord[];
  errors: RuntimeErrorRecord[];
  devViolation: string | null;
  lastScreens: Map<string, Record<string, unknown>>;
}

function createHarnessState(): HarnessState {
  return {
    nextId: 1,
    step: 0,
    paintsThisStep: 0,
    flights: [],
    gates: [],
    flightOrdinals: new Map(),
    gateOrdinals: new Map(),
    paints: [],
    errors: [],
    devViolation: null,
    lastScreens: new Map(),
  };
}

function makeFlight<T extends string | number>(
  state: HarnessState,
  sourceName: string,
  inputs: Record<string, PrimitiveDomainValue>,
  expectedValue?: T
): InternalFlight<T> {
  const ordinal = state.flightOrdinals.get(sourceName) ?? 0;
  state.flightOrdinals.set(sourceName, ordinal + 1);
  let resolveFn!: (v: T) => void;
  let rejectFn!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  promise.catch(() => undefined);
  const flight: InternalFlight<T> = {
    id: state.nextId++,
    source: sourceName,
    ordinal,
    inputs: { ...inputs },
    expectedValue,
    promise,
    settled: false,
    resolve(val: T) {
      if (flight.settled) return;
      flight.settled = true;
      resolveFn(val);
    },
    reject(err: Error) {
      if (flight.settled) return;
      flight.settled = true;
      rejectFn(err);
    },
  };
  state.flights.push(flight as InternalFlight);
  return flight;
}

function makeGate(state: HarnessState, actionName: string): InternalGate {
  const ordinal = state.gateOrdinals.get(actionName) ?? 0;
  state.gateOrdinals.set(actionName, ordinal + 1);
  let resolveFn!: () => void;
  let rejectFn!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  const gate: InternalGate = {
    id: state.nextId++,
    actionName,
    ordinal,
    promise,
    settled: false,
    resume() {
      if (gate.settled) return;
      gate.settled = true;
      resolveFn();
    },
    fail(err: Error) {
      if (gate.settled) return;
      gate.settled = true;
      rejectFn(err);
    },
  };
  state.gates.push(gate);
  return gate;
}

function createControls(state: HarnessState): RuntimeControls {
  return {
    deferAsync<T extends string | number = string | number>(
      sourceName: string,
      inputs: Record<string, PrimitiveDomainValue>,
      expectedValue?: T
    ): Promise<T> {
      return makeFlight(state, sourceName, inputs, expectedValue).promise;
    },
    yieldAction(actionName: string): Promise<void> {
      return makeGate(state, actionName).promise;
    },
    recordPaint(screenName: string, snapshot: Record<string, unknown>): void {
      state.paintsThisStep += 1;
      const copy = { ...snapshot };
      state.lastScreens.set(screenName, copy);
      state.paints.push({ step: state.step, screen: screenName, snapshot: copy });
    },
    recordError(source: string, error: unknown): void {
      const message = error instanceof Error ? error.message : String(error);
      state.errors.push({ step: state.step, source, message });
    },
    getOpenFlights(): readonly ControlledFlight[] {
      return state.flights.filter((f) => !f.settled);
    },
    getOpenActionGates(): readonly ActionGate[] {
      return state.gates.filter((g) => !g.settled);
    },
  };
}

async function hostDrain(signals: SolidSignalsModule): Promise<void> {
  signals.flush();
  await Promise.resolve();
  await Promise.resolve();
  signals.flush();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  signals.flush();
}

function isSolidDevError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("INV-") ||
    msg.includes("ACTION_CALLED_IN_OWNED_SCOPE") ||
    msg.includes("WRITE_IN_COMPUTED") ||
    msg.includes("INVALID_REFRESH_TARGET") ||
    msg.includes("Maximum call stack") ||
    msg.includes("Cycle detected") ||
    msg.includes("Potential Infinite Loop Detected") ||
    msg.includes("REACTIVITY_HALTED")
  );
}

function recordExecutionError(err: unknown, source: string, state: HarnessState): void {
  if (isSolidDevError(err)) {
    state.devViolation = err instanceof Error ? err.message : String(err);
    return;
  }
  state.errors.push({
    step: state.step,
    source,
    message: err instanceof Error ? err.message : String(err),
  });
}

const activeCaptureStates: HarnessState[] = [];
let savedReportError: { hadOwn: boolean; prev: ((e: unknown) => void) | undefined } | null = null;

const onSharedRejection = (cause: unknown): void => {
  const target = activeCaptureStates[activeCaptureStates.length - 1];
  if (target) recordExecutionError(cause, "unhandled_rejection", target);
};

async function withReportErrorCapture<T>(state: HarnessState, fn: () => Promise<T>): Promise<T> {
  const g = globalThis as { reportError?: (e: unknown) => void };
  if (activeCaptureStates.length === 0) {
    savedReportError = { hadOwn: Object.prototype.hasOwnProperty.call(g, "reportError"), prev: g.reportError };
    g.reportError = (cause: unknown) => {
      const target = activeCaptureStates[activeCaptureStates.length - 1];
      if (target) recordExecutionError(cause, "reactivity_halt", target);
    };
    process.on("unhandledRejection", onSharedRejection);
  }
  activeCaptureStates.push(state);
  try {
    return await fn();
  } finally {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const idx = activeCaptureStates.lastIndexOf(state);
    if (idx !== -1) activeCaptureStates.splice(idx, 1);
    if (activeCaptureStates.length === 0 && savedReportError) {
      process.off("unhandledRejection", onSharedRejection);
      if (savedReportError.hadOwn) g.reportError = savedReportError.prev;
      else delete g.reportError;
      savedReportError = null;
    }
  }
}

function watchPromiseForDevError(res: unknown, state: HarnessState): void {
  if (!res || typeof (res as Promise<unknown>).catch !== "function") return;
  (res as Promise<unknown>).catch((err) => {
    if (isSolidDevError(err)) state.devViolation = String(err);
  });
}

function computeFlightOutcome(
  spec: AppSpec,
  flight: ControlledFlight,
  rng?: SeededRng
): string | number {
  if (flight.expectedValue !== undefined) return flight.expectedValue as string | number;
  const src = spec.asyncSources.find((a) => a.name === flight.source);
  if (!src) return "ok";
  if (src.compute) return src.compute(flight.inputs);
  return rng ? rng.pick(src.outcomes) : src.outcomes[0]!;
}

function settleGate(state: HarnessState, target: string, ordinal: number, fail: boolean): void {
  const gate = state.gates.find((g) => g.actionName === target && g.ordinal === ordinal && !g.settled);
  if (!gate) return;
  if (fail) gate.fail(new Error(`Injected action failure: ${target}#${ordinal}`));
  else gate.resume();
}

function settleFlight(
  spec: AppSpec,
  state: HarnessState,
  target: string,
  ordinal: number,
  value?: string | number
): void {
  const flight = state.flights.find((f) => f.source === target && f.ordinal === ordinal && !f.settled);
  if (!flight) return;
  if (value === undefined) {
    flight.reject(new Error(`Injected async failure: ${target}#${ordinal}`));
    return;
  }
  const src = spec.asyncSources.find((a) => a.name === flight.source);
  const resolvedValue =
    flight.expectedValue !== undefined
      ? (flight.expectedValue as string | number)
      : src?.compute
        ? src.compute(flight.inputs)
        : value;
  flight.resolve(resolvedValue);
}

async function dispatchCommand(
  spec: AppSpec,
  cmd: RuntimeCommand,
  handle: AppHandle,
  signals: SolidSignalsModule,
  state: HarnessState
): Promise<void> {
  switch (cmd.op) {
    case "write_signal":
      handle.writeSignal?.(cmd.target, cmd.value);
      signals.flush();
      return;
    case "write_optimistic":
      handle.writeOptimistic?.(cmd.target, cmd.value);
      signals.flush();
      return;
    case "start_action":
      watchPromiseForDevError(handle.runAction?.(cmd.target, cmd.args), state);
      break;
    case "refresh_source":
      watchPromiseForDevError(handle.refreshSource?.(cmd.target), state);
      break;
    case "resume_action":
      settleGate(state, cmd.target, cmd.ordinal, false);
      break;
    case "fail_action":
      settleGate(state, cmd.target, cmd.ordinal, true);
      break;
    case "resolve_flight":
      settleFlight(spec, state, cmd.target, cmd.ordinal, cmd.value);
      break;
    case "reject_flight":
      settleFlight(spec, state, cmd.target, cmd.ordinal);
      break;
    case "drain":
      break;
  }
  await hostDrain(signals);
}

async function executeCommand(
  spec: AppSpec,
  cmd: RuntimeCommand,
  handle: AppHandle,
  signals: SolidSignalsModule,
  state: HarnessState
): Promise<void> {
  try {
    await dispatchCommand(spec, cmd, handle, signals, state);
  } catch (err) {
    recordExecutionError(err, cmd.op, state);
  }
}

function buildInvariantContext(
  handle: AppHandle,
  state: HarnessState,
  history: readonly RuntimeCommand[],
  lastCommand: RuntimeCommand | null
): RuntimeInvariantContext {
  const openFlights = state.flights.filter((f) => !f.settled);
  const openActionGates = state.gates.filter((g) => !g.settled);
  const screens: Record<string, Record<string, unknown>> = Object.fromEntries(
    [...state.lastScreens.entries()].map(([k, v]) => [k, { ...v }])
  );
  for (const [k, v] of Object.entries(handle.readScreens())) screens[k] = { ...v };

  return {
    step: state.step,
    quiescent: openFlights.length === 0 && openActionGates.length === 0,
    lastCommand,
    signals: handle.readSignals(),
    optimistic: handle.readOptimistic ? handle.readOptimistic() : {},
    screens,
    verdicts: handle.readVerdicts ? handle.readVerdicts() : {},
    openFlights,
    openActionGates,
    paints: state.paints,
    errors: state.errors,
    history,
  };
}

interface FailureReport {
  readonly invariant: string;
  readonly description: string;
  readonly context: RuntimeInvariantContext;
}

function checkScreenSourcePair(
  scr: ScreenSpec,
  snap: Record<string, unknown>,
  a: AsyncSourceSpec,
  ctx: RuntimeInvariantContext
): FailureReport | null {
  if (!a.compute || !(a.name in snap)) return null;
  if (!a.dependsOn.every((d) => d in snap)) return null;
  const inputs: Record<string, PrimitiveDomainValue> = Object.fromEntries(
    a.dependsOn.map((d) => [d, snap[d] as PrimitiveDomainValue])
  );
  const expected = a.compute(inputs);
  if (snap[a.name] === expected || snap[a.name] === "__error__") return null;
  return {
    invariant: "Solid_HoldScreenConsistent",
    description: `Screen "${scr.name}" displays torn/stale ${a.name}=${JSON.stringify(snap[a.name])} (expected ${JSON.stringify(expected)} for ${JSON.stringify(inputs)})`,
    context: ctx,
  };
}

function checkHoldScreenConsistency(
  spec: AppSpec,
  ctx: RuntimeInvariantContext
): FailureReport | null {
  if (!ctx.quiescent) return null;
  for (const scr of spec.screens) {
    const snap = scr.holdAware ? ctx.screens[scr.name] : undefined;
    if (!snap) continue;
    for (const a of spec.asyncSources) {
      const fail = checkScreenSourcePair(scr, snap, a, ctx);
      if (fail) return fail;
    }
  }
  return null;
}

function checkAllInvariants(
  spec: AppSpec,
  state: HarnessState,
  ctx: RuntimeInvariantContext,
  maxPaintsPerStep: number
): FailureReport | null {
  if (state.devViolation) {
    return {
      invariant: "Solid_NoDevInvariantViolation",
      description: `Uncaught Solid dev invariant error: ${state.devViolation}`,
      context: ctx,
    };
  }
  if (state.paintsThisStep > maxPaintsPerStep) {
    return {
      invariant: "Solid_NoRunawayFlush",
      description: `Runaway flush loop: ${state.paintsThisStep} paints in step ${ctx.step} (limit ${maxPaintsPerStep})`,
      context: ctx,
    };
  }
  if (ctx.quiescent) {
    const stuck = Object.entries(ctx.verdicts).find(([, pending]) => pending === true);
    if (stuck) {
      return {
        invariant: "Solid_QuiescenceClean",
        description: `Verdict "${stuck[0]}" remained pending after quiescence (F-9)`,
        context: ctx,
      };
    }
  }
  const screenFail = checkHoldScreenConsistency(spec, ctx);
  if (screenFail) return screenFail;

  const failedInv = spec.invariants.find((inv) => !inv.checkRuntime(ctx));
  return failedInv
    ? { invariant: failedInv.name, description: failedInv.description, context: ctx }
    : null;
}

async function stepAndCheck(
  spec: AppSpec,
  handle: AppHandle,
  signals: SolidSignalsModule,
  state: HarnessState,
  commands: RuntimeCommand[],
  cmd: RuntimeCommand,
  maxPaints: number
): Promise<FailureReport | null> {
  state.step += 1;
  state.paintsThisStep = 0;
  commands.push(cmd);
  await executeCommand(spec, cmd, handle, signals, state);
  return checkAllInvariants(
    spec,
    state,
    buildInvariantContext(handle, state, commands, cmd),
    maxPaints
  );
}

async function withMountedApp<T>(
  spec: AppSpec,
  signals: SolidSignalsModule,
  run: (handle: AppHandle, state: HarnessState) => Promise<T>
): Promise<T> {
  const state = createHarnessState();
  signals.resetErrorHalt?.();
  let handle: AppHandle | undefined;
  try {
    return await withReportErrorCapture(state, async () => {
      handle = spec.mount(signals, createControls(state));
      await hostDrain(signals).catch((err) => recordExecutionError(err, "init", state));
      return run(handle, state);
    });
  } finally {
    try {
      handle?.dispose();
    } finally {
      signals.resetErrorHalt?.();
    }
  }
}

export async function replayCommands(
  spec: AppSpec,
  signals: SolidSignalsModule,
  commands: readonly RuntimeCommand[],
  opts: { maxPaintsPerStep?: number } = {}
): Promise<FailureReport | null> {
  const maxPaints = opts.maxPaintsPerStep ?? 80;
  const executed: RuntimeCommand[] = [];
  return withMountedApp(spec, signals, async (handle, state) => {
    const initCheck = checkAllInvariants(
      spec,
      state,
      buildInvariantContext(handle, state, executed, null),
      maxPaints
    );
    if (initCheck) return initCheck;

    for (const cmd of commands) {
      const fail = await stepAndCheck(spec, handle, signals, state, executed, cmd, maxPaints);
      if (fail) return fail;
    }
    return null;
  });
}

function pickActionArgs(spec: AppSpec, act: ActionSpec, rng: SeededRng): Record<string, PrimitiveDomainValue> {
  const entries: Array<[string, PrimitiveDomainValue]> = [];
  for (const w of act.writes) {
    const sig = spec.signals.find((s) => s.name === w.target);
    if (sig) entries.push([w.target, w.value !== undefined && w.value !== "any" ? w.value : rng.pick(sig.domain)]);
  }
  for (const ow of act.optimisticWrites ?? []) {
    const opt = (spec.optimistic ?? []).find((o) => o.name === ow.target);
    if (opt) entries.push([ow.target, ow.value !== undefined && ow.value !== "any" ? ow.value : rng.pick(opt.domain)]);
  }
  return Object.fromEntries(entries);
}

function pickFlightCommand(
  spec: AppSpec,
  openFlights: readonly ControlledFlight[],
  rng: SeededRng
): RuntimeCommand {
  // Bias toward out-of-order completion when multiple flights exist to expose stale overwrites quickly.
  const chosen =
    openFlights.length >= 2 && rng.next() < 0.7
      ? openFlights[rng.next() < 0.5 ? openFlights.length - 1 : 0]!
      : rng.pick(openFlights);
  const srcSpec = spec.asyncSources.find((a) => a.name === chosen.source);
  if (srcSpec?.canFail && rng.next() < 0.25) {
    return { op: "reject_flight", target: chosen.source, ordinal: chosen.ordinal };
  }
  return {
    op: "resolve_flight",
    target: chosen.source,
    ordinal: chosen.ordinal,
    value: computeFlightOutcome(spec, chosen, rng),
  };
}

function pickGateCommand(
  spec: AppSpec,
  openGates: readonly ActionGate[],
  rng: SeededRng
): RuntimeCommand {
  const gate = rng.pick(openGates);
  const actSpec = spec.actions.find((a) => a.name === gate.actionName);
  const canFail = actSpec?.canFail !== false;
  return canFail && rng.next() < 0.4
    ? { op: "fail_action", target: gate.actionName, ordinal: gate.ordinal }
    : { op: "resume_action", target: gate.actionName, ordinal: gate.ordinal };
}

function generateNextCommand(
  spec: AppSpec,
  handle: AppHandle,
  state: HarnessState,
  rng: SeededRng
): RuntimeCommand {
  const openFlights = state.flights.filter((f) => !f.settled);
  const openGates = state.gates.filter((g) => !g.settled);
  const pool: Array<() => RuntimeCommand> = [() => ({ op: "drain" })];

  if (openFlights.length > 0) {
    const fn = () => pickFlightCommand(spec, openFlights, rng);
    pool.push(fn, fn);
  }
  if (openGates.length > 0) {
    const fn = () => pickGateCommand(spec, openGates, rng);
    pool.push(fn, fn);
  }
  if (handle.writeSignal && spec.signals.length > 0) {
    pool.push(() => {
      const sig = rng.pick(spec.signals);
      return { op: "write_signal", target: sig.name, value: rng.pick(sig.domain) };
    });
  }
  if (handle.runAction && spec.actions.length > 0) {
    const fn = () => {
      const act = rng.pick(spec.actions);
      return { op: "start_action", target: act.name, args: pickActionArgs(spec, act, rng) };
    };
    pool.push(fn, fn);
  }
  if (handle.refreshSource && spec.asyncSources.length > 0) {
    pool.push(() => ({ op: "refresh_source", target: rng.pick(spec.asyncSources).name }));
  }
  if (handle.writeOptimistic && (spec.optimistic?.length ?? 0) > 0) {
    pool.push(() => {
      const opt = rng.pick(spec.optimistic!);
      return { op: "write_optimistic", target: opt.name, value: rng.pick(opt.domain) };
    });
  }
  return rng.pick(pool)();
}

function buildQuiescenceDrainCommands(spec: AppSpec, state: HarnessState, rng: SeededRng): RuntimeCommand[] {
  const gateCmds: RuntimeCommand[] = state.gates
    .filter((g) => !g.settled)
    .map((g) => ({ op: "resume_action", target: g.actionName, ordinal: g.ordinal }));
  // Settle newest flights before older ones so stale responses arrive last during quiescence drain.
  const flightCmds: RuntimeCommand[] = state.flights
    .filter((f) => !f.settled)
    .reverse()
    .map((f) => ({
      op: "resolve_flight",
      target: f.source,
      ordinal: f.ordinal,
      value: computeFlightOutcome(spec, f, rng),
    }));
  return [...gateCmds, ...flightCmds, { op: "drain" }];
}

async function settleToQuiescence(
  spec: AppSpec,
  handle: AppHandle,
  signals: SolidSignalsModule,
  state: HarnessState,
  commands: RuntimeCommand[],
  rng: SeededRng,
  maxPaints: number
): Promise<FailureReport | null> {
  for (let pass = 0; pass < 3; pass++) {
    for (const cmd of buildQuiescenceDrainCommands(spec, state, rng)) {
      const fail = await stepAndCheck(spec, handle, signals, state, commands, cmd, maxPaints);
      if (fail) return fail;
    }
    if (state.flights.every((f) => f.settled) && state.gates.every((g) => g.settled)) break;
  }
  return null;
}

async function runSingleSeed(
  spec: AppSpec,
  signals: SolidSignalsModule,
  seed: number,
  steps: number,
  maxPaints: number
): Promise<{ stepsRun: number; commands: RuntimeCommand[]; failure: FailureReport | null }> {
  const rng = new SeededRng(seed);
  const commands: RuntimeCommand[] = [];
  return withMountedApp(spec, signals, async (handle, state) => {
    const initFail = checkAllInvariants(
      spec,
      state,
      buildInvariantContext(handle, state, commands, null),
      maxPaints
    );
    if (initFail) return { stepsRun: 0, commands, failure: initFail };

    for (let i = 0; i < steps; i++) {
      const cmd = generateNextCommand(spec, handle, state, rng);
      const fail = await stepAndCheck(spec, handle, signals, state, commands, cmd, maxPaints);
      if (fail) return { stepsRun: state.step, commands, failure: fail };
    }

    const drainFail = await settleToQuiescence(spec, handle, signals, state, commands, rng, maxPaints);
    return { stepsRun: state.step, commands, failure: drainFail };
  });
}

function normalizeOrdinals(commands: readonly RuntimeCommand[]): RuntimeCommand[] {
  const flightOrd = new Map<string, Map<number, number>>();
  const gateOrd = new Map<string, Map<number, number>>();
  const nextFlight = new Map<string, number>();
  const nextGate = new Map<string, number>();

  const remap = (
    table: Map<string, Map<number, number>>,
    counters: Map<string, number>,
    target: string,
    orig: number
  ): number => {
    let m = table.get(target);
    if (!m) {
      m = new Map();
      table.set(target, m);
    }
    if (!m.has(orig)) {
      const idx = counters.get(target) ?? 0;
      m.set(orig, idx);
      counters.set(target, idx + 1);
    }
    return m.get(orig)!;
  };

  return commands.map((cmd) => {
    if (cmd.op === "resolve_flight" || cmd.op === "reject_flight") {
      return { ...cmd, ordinal: remap(flightOrd, nextFlight, cmd.target, cmd.ordinal) };
    }
    if (cmd.op === "resume_action" || cmd.op === "fail_action") {
      return { ...cmd, ordinal: remap(gateOrd, nextGate, cmd.target, cmd.ordinal) };
    }
    return cmd;
  });
}

async function tryDropRange(
  spec: AppSpec,
  signals: SolidSignalsModule,
  current: readonly RuntimeCommand[],
  start: number,
  length: number,
  targetInvariant: string,
  maxPaints: number
): Promise<{ commands: RuntimeCommand[]; failure: FailureReport } | null> {
  const raw = [...current.slice(0, start), ...current.slice(start + length)];
  for (const candidate of [raw, normalizeOrdinals(raw)]) {
    const res = await replayCommands(spec, signals, candidate, { maxPaintsPerStep: maxPaints });
    if (res && res.invariant === targetInvariant) {
      return { commands: candidate, failure: res };
    }
  }
  return null;
}

async function shrinkByChunks(
  spec: AppSpec,
  signals: SolidSignalsModule,
  initial: { commands: RuntimeCommand[]; failure: FailureReport },
  targetInvariant: string,
  maxPaints: number
): Promise<{ commands: RuntimeCommand[]; failure: FailureReport }> {
  let best = initial;
  for (let size = Math.floor(best.commands.length / 2); size >= 1; size = Math.floor(size / 2)) {
    let i = 0;
    while (i < best.commands.length && best.commands.length > 1) {
      const reduced = await tryDropRange(spec, signals, best.commands, i, size, targetInvariant, maxPaints);
      if (reduced) best = reduced;
      else i += size;
    }
  }
  return best;
}

export async function shrinkCounterexample(
  spec: AppSpec,
  signals: SolidSignalsModule,
  commands: readonly RuntimeCommand[],
  targetInvariant: string,
  opts: { maxPaintsPerStep?: number } = {}
): Promise<{ commands: RuntimeCommand[]; failure: FailureReport }> {
  const maxPaints = opts.maxPaintsPerStep ?? 80;
  const verified = await replayCommands(spec, signals, commands, { maxPaintsPerStep: maxPaints });
  if (!verified || verified.invariant !== targetInvariant) {
    throw new Error(`Counterexample did not reproduce invariant "${targetInvariant}" on fresh replay`);
  }

  let best = await shrinkByChunks(
    spec,
    signals,
    { commands: [...commands], failure: verified },
    targetInvariant,
    maxPaints
  );

  let improved = true;
  while (improved && best.commands.length > 1) {
    improved = false;
    for (let i = best.commands.length - 1; i >= 0; i--) {
      const reduced = await tryDropRange(spec, signals, best.commands, i, 1, targetInvariant, maxPaints);
      if (reduced) {
        best = reduced;
        improved = true;
        break;
      }
    }
  }
  return best;
}

export function emitRegressionTest(
  spec: AppSpec,
  counterexample: Omit<RuntimeCounterexample, "regressionTest">,
  options: {
    specImportPath?: string;
    specExportName?: string;
    signalsImportPath?: string;
  } = {}
): string {
  const defaultExportName =
    spec.name.length > 0 ? `${spec.name[0]!.toLowerCase()}${spec.name.slice(1)}Spec` : "appSpec";
  const specExportName = options.specExportName ?? defaultExportName;
  const specImportPath = options.specImportPath ?? `./${spec.name}.spec.ts`;
  const signalsImportPath = options.signalsImportPath ?? "@solidjs/signals";
  const cmdJson = JSON.stringify(counterexample.commands, null, 2)
    .split("\n")
    .map((line, idx) => (idx === 0 ? line : `    ${line}`))
    .join("\n");
  return [
    `import { describe, expect, test } from "bun:test";`,
    `import { replayCommands } from "solidmatter";`,
    `import { ${specExportName} } from ${JSON.stringify(specImportPath)};`,
    `import * as signals from ${JSON.stringify(signalsImportPath)};`,
    ``,
    `describe(${JSON.stringify(`${spec.name} regression (seed ${counterexample.seed})`)}, () => {`,
    `  test(${JSON.stringify(`preserves invariant ${counterexample.invariant}`)}, async () => {`,
    `    const commands = ${cmdJson} as const;`,
    `    const failure = await replayCommands(${specExportName}, signals, commands);`,
    `    expect(failure).toBeNull();`,
    `  });`,
    `});`,
    ``,
  ].join("\n");
}

function summarizeContext(ctx: RuntimeInvariantContext): RuntimeCounterexample["finalContext"] {
  return {
    step: ctx.step,
    quiescent: ctx.quiescent,
    signals: ctx.signals,
    optimistic: ctx.optimistic,
    screens: ctx.screens,
    verdicts: ctx.verdicts,
    openFlightCount: ctx.openFlights.length,
    openActionGateCount: ctx.openActionGates.length,
    errors: ctx.errors,
  };
}

async function runRuntimeVerification(
  spec: AppSpec,
  signals: SolidSignalsModule,
  opts: VerifyAppOptions
): Promise<RuntimeVerifyResult> {
  const startedAt = performance.now();
  const seeds = opts.seeds ?? 30;
  const steps = opts.steps ?? 60;
  if (!Number.isInteger(seeds) || seeds < 1) {
    throw new RangeError("verifyApp requires seeds >= 1");
  }
  if (!Number.isInteger(steps) || steps < 1) {
    throw new RangeError("verifyApp requires steps >= 1");
  }
  const baseSeed = opts.baseSeed ?? 1;
  const maxPaints = opts.maxPaintsPerStep ?? 80;
  let totalSteps = 0;

  for (let i = 0; i < seeds; i++) {
    const seed = baseSeed + i;
    const run = await runSingleSeed(spec, signals, seed, steps, maxPaints);
    totalSteps += run.stepsRun;
    if (!run.failure) continue;

    const shrunk = await shrinkCounterexample(
      spec,
      signals,
      run.commands,
      run.failure.invariant,
      { maxPaintsPerStep: maxPaints }
    );
    const baseCex: Omit<RuntimeCounterexample, "regressionTest"> = {
      seed,
      invariant: shrunk.failure.invariant,
      description: shrunk.failure.description,
      originalLength: run.commands.length,
      shrunkLength: shrunk.commands.length,
      commands: shrunk.commands,
      finalContext: summarizeContext(shrunk.failure.context),
    };
    return {
      ok: false,
      seedsRun: i + 1,
      totalSteps,
      elapsedMs: Math.round(performance.now() - startedAt),
      counterexample: { ...baseCex, regressionTest: emitRegressionTest(spec, baseCex) },
    };
  }

  return {
    ok: true,
    seedsRun: seeds,
    totalSteps,
    elapsedMs: Math.round(performance.now() - startedAt),
  };
}

export async function verifyApp(
  spec: AppSpec,
  opts: VerifyAppOptions = {}
): Promise<VerifyAppResult> {
  if (opts.runtime === true && opts.signals === undefined) {
    throw new Error("verifyApp runtime verification requires a signals module");
  }
  const runQuint = opts.quint !== false;
  const runRuntime = opts.runtime !== false && opts.signals !== undefined;
  if (!runQuint && !runRuntime) {
    throw new Error(
      "verifyApp requires at least one active verifier (enable quint or pass signals with runtime enabled)"
    );
  }

  const quint = runQuint ? await verifyAppWithQuint(spec, opts.quintOptions) : undefined;
  const runtime = runRuntime ? await runRuntimeVerification(spec, opts.signals!, opts) : undefined;

  const ok = (quint ? quint.ok : true) && (runtime ? runtime.ok : true);
  return { specName: spec.name, ok, quint, runtime };
}
