export type PrimitiveDomainValue = string | number | boolean;

export interface SignalSpec<T extends PrimitiveDomainValue = PrimitiveDomainValue> {
  readonly name: string;
  readonly domain: readonly T[];
  readonly initial: T;
}

export interface AsyncSourceSpec<T extends string | number = string | number> {
  readonly name: string;
  readonly dependsOn: readonly string[];
  readonly outcomes: readonly T[];
  readonly canFail?: boolean;
  readonly compute?: (inputs: Record<string, PrimitiveDomainValue>) => T;
}

export interface OptimisticSpec<T extends PrimitiveDomainValue = PrimitiveDomainValue> {
  readonly name: string;
  readonly domain: readonly T[];
  readonly initial?: T;
  readonly baseSignal?: string;
}

export interface ActionWriteSpec {
  readonly target: string;
  readonly value?: PrimitiveDomainValue | "any";
}

export interface ActionSpec {
  readonly name: string;
  readonly writes: readonly ActionWriteSpec[];
  readonly optimisticWrites?: readonly ActionWriteSpec[];
  readonly yields?: boolean;
  readonly refreshes?: readonly string[];
  readonly canFail?: boolean;
}

export type ScreenReadMode = "plain" | "latest" | "isPending" | "optimistic";

export interface ScreenReadSpec {
  readonly target: string;
  readonly mode: ScreenReadMode;
}

export interface ScreenSpec {
  readonly name: string;
  readonly reads: readonly ScreenReadSpec[];
  readonly holdAware?: boolean;
}

export interface QuintModelFaults {
  readonly allowStaleAsyncOverwrite?: boolean;
  readonly allowTornDisplay?: boolean;
  readonly leakOptimisticOnReject?: boolean;
  readonly allowVerdictToHold?: boolean;
  readonly extraActions?: readonly string[];
}

export interface ControlledFlight<T = unknown> {
  readonly id: number;
  readonly source: string;
  readonly ordinal: number;
  readonly inputs: Record<string, PrimitiveDomainValue>;
  readonly expectedValue?: T;
  readonly promise: Promise<T>;
  readonly settled: boolean;
  resolve(value: T): void;
  reject(error: Error): void;
}

export interface ActionGate {
  readonly id: number;
  readonly actionName: string;
  readonly ordinal: number;
  readonly promise: Promise<void>;
  readonly settled: boolean;
  resume(): void;
  fail(error: Error): void;
}

export interface PaintRecord {
  readonly step: number;
  readonly screen: string;
  readonly snapshot: Record<string, unknown>;
}

export interface RuntimeErrorRecord {
  readonly step: number;
  readonly source: string;
  readonly message: string;
}

export type RuntimeCommand =
  | { readonly op: "write_signal"; readonly target: string; readonly value: PrimitiveDomainValue }
  | { readonly op: "start_action"; readonly target: string; readonly args?: Record<string, PrimitiveDomainValue> }
  | { readonly op: "resume_action"; readonly target: string; readonly ordinal: number }
  | { readonly op: "fail_action"; readonly target: string; readonly ordinal: number }
  | { readonly op: "resolve_flight"; readonly target: string; readonly ordinal: number; readonly value: string | number }
  | { readonly op: "reject_flight"; readonly target: string; readonly ordinal: number }
  | { readonly op: "refresh_source"; readonly target: string }
  | { readonly op: "write_optimistic"; readonly target: string; readonly value: PrimitiveDomainValue }
  | { readonly op: "drain" };

export interface RuntimeInvariantContext {
  readonly step: number;
  readonly quiescent: boolean;
  readonly lastCommand: RuntimeCommand | null;
  readonly signals: Record<string, PrimitiveDomainValue>;
  readonly optimistic: Record<string, PrimitiveDomainValue>;
  readonly screens: Record<string, Record<string, unknown>>;
  readonly verdicts: Record<string, boolean>;
  readonly openFlights: readonly ControlledFlight[];
  readonly openActionGates: readonly ActionGate[];
  readonly paints: readonly PaintRecord[];
  readonly errors: readonly RuntimeErrorRecord[];
  readonly history: readonly RuntimeCommand[];
}

export interface InvariantSpec {
  readonly name: string;
  readonly description: string;
  readonly checkRuntime: (ctx: RuntimeInvariantContext) => boolean;
  readonly quintExpr?: string;
}

/** Duck-typed Solid 2.0 signals surface; accepts any injected signals or solid-js module. */
export interface SolidSignalsModule {
  createRoot<T>(fn: (dispose: () => void) => T): T;
  createSignal<T>(value: T, options?: any): [() => T, (v: T | ((prev: T) => T)) => T];
  createMemo<T>(fn: (prev?: T) => T | Promise<T>, options?: any): () => T;
  createRenderEffect<T>(
    compute: (prev?: T) => T,
    effect: (v: T, prev?: T) => void | (() => void),
    options?: any
  ): void;
  createEffect<T>(
    compute: (prev?: T) => T,
    effect: (v: T, prev?: T) => void | (() => void),
    options?: any
  ): void;
  flush(): void;
  resetErrorHalt?(): void;
  action?<Args extends any[], Y, R>(
    genFn: (...args: Args) => Generator<Y, R, any> | AsyncGenerator<Y, R, any>
  ): (...args: Args) => Promise<R>;
  latest?<T>(fn: () => T): T;
  isPending?(fn: () => any): boolean;
  refresh?<T>(target: T): Promise<any>;
  createOptimistic?<T>(valueOrFn: any, options?: any): [() => T, (v: any) => any];
  createStore?<T extends object>(initialOrFn: any, ...rest: any[]): [T, (...args: any[]) => void];
  createOptimisticStore?<T extends object>(
    initialOrFn: any,
    ...rest: any[]
  ): [T, (...args: any[]) => void];
  reconcile?<T>(value: T, key?: any): (state: any) => void;
  createLoadingBoundary?<T, U>(fn: () => T, fallback: () => U, options?: any): () => T | U;
  createErrorBoundary?<T, U>(
    fn: () => T,
    fallback: (err: () => unknown, reset: () => void) => U
  ): () => T | U;
  untrack?<T>(fn: () => T): T;
  onCleanup?(fn: () => void): void;
  DEV?: any;
}

export interface RuntimeControls {
  deferAsync<T extends string | number = string | number>(
    sourceName: string,
    inputs: Record<string, PrimitiveDomainValue>,
    expectedValue?: T
  ): Promise<T>;
  yieldAction(actionName: string): Promise<void>;
  recordPaint(screenName: string, snapshot: Record<string, unknown>): void;
  recordError(source: string, error: unknown): void;
  getOpenFlights(): readonly ControlledFlight[];
  getOpenActionGates(): readonly ActionGate[];
}

export interface AppHandle {
  writeSignal?: (name: string, value: PrimitiveDomainValue) => void;
  readSignals: () => Record<string, PrimitiveDomainValue>;
  runAction?: (
    actionName: string,
    args?: Record<string, PrimitiveDomainValue>
  ) => Promise<unknown> | void;
  refreshSource?: (sourceName: string) => Promise<unknown> | void;
  writeOptimistic?: (name: string, value: PrimitiveDomainValue) => void;
  readOptimistic?: () => Record<string, PrimitiveDomainValue>;
  readScreens: () => Record<string, Record<string, unknown>>;
  readVerdicts?: () => Record<string, boolean>;
  dispose: () => void;
}

export interface AppSpec {
  readonly name: string;
  readonly signals: readonly SignalSpec[];
  readonly asyncSources: readonly AsyncSourceSpec[];
  readonly optimistic?: readonly OptimisticSpec[];
  readonly actions: readonly ActionSpec[];
  readonly screens: readonly ScreenSpec[];
  readonly invariants: readonly InvariantSpec[];
  readonly quintFaults?: QuintModelFaults;
  readonly mount: (signals: SolidSignalsModule, controls: RuntimeControls) => AppHandle;
}

export interface QuintTraceStep {
  readonly index: number;
  readonly state: Record<string, unknown>;
}

export interface QuintVerifyOptions {
  readonly maxSteps?: number;
  readonly invariant?: string;
  readonly keepTempFiles?: boolean;
  readonly quintCommand?: readonly string[];
  readonly timeoutMs?: number;
}

export interface QuintVerifyResult {
  readonly ok: boolean;
  readonly status: "PASS" | "VIOLATION" | "ERROR";
  readonly invariant: string;
  readonly maxSteps: number;
  readonly elapsedMs: number;
  readonly modelPath: string;
  readonly counterexample: readonly QuintTraceStep[];
  readonly rawOutput: string;
  readonly error?: string;
}

export interface RuntimeCounterexample {
  readonly seed: number;
  readonly invariant: string;
  readonly description: string;
  readonly originalLength: number;
  readonly shrunkLength: number;
  readonly commands: readonly RuntimeCommand[];
  readonly finalContext: {
    readonly step: number;
    readonly quiescent: boolean;
    readonly signals: Record<string, PrimitiveDomainValue>;
    readonly optimistic: Record<string, PrimitiveDomainValue>;
    readonly screens: Record<string, Record<string, unknown>>;
    readonly verdicts: Record<string, boolean>;
    readonly openFlightCount: number;
    readonly openActionGateCount: number;
    readonly errors: readonly RuntimeErrorRecord[];
  };
  readonly regressionTest: string;
}

export interface RuntimeVerifyResult {
  readonly ok: boolean;
  readonly seedsRun: number;
  readonly totalSteps: number;
  readonly elapsedMs: number;
  readonly counterexample?: RuntimeCounterexample;
}

export interface VerifyAppOptions {
  readonly signals?: SolidSignalsModule;
  readonly quint?: boolean;
  readonly quintOptions?: QuintVerifyOptions;
  readonly runtime?: boolean;
  readonly seeds?: number;
  readonly steps?: number;
  readonly baseSeed?: number;
  readonly maxPaintsPerStep?: number;
}

export interface VerifyAppResult {
  readonly specName: string;
  readonly ok: boolean;
  readonly quint?: QuintVerifyResult;
  readonly runtime?: RuntimeVerifyResult;
}

export type AuditHazardId =
  | "HAZARD-D42"
  | "HAZARD-D25"
  | "HAZARD-EFFECT-WRITE"
  | "HAZARD-RECONCILE-RAW"
  | "HAZARD-UNBOUNDED-ASYNC";

export interface PrimitiveUsage {
  readonly primitive: string;
  readonly file: string;
  readonly line: number;
  readonly variableName?: string;
  readonly setterName?: string;
  readonly snippet: string;
}

export interface AuditHazard {
  readonly id: AuditHazardId;
  readonly ruleRef: string;
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly line: number;
  readonly message: string;
  readonly suggestion: string;
  readonly snippet: string;
}

export interface AuditReport {
  readonly rootDir: string;
  readonly filesScanned: number;
  readonly primitives: readonly PrimitiveUsage[];
  readonly hazards: readonly AuditHazard[];
  readonly summary: {
    readonly totalPrimitives: number;
    readonly totalHazards: number;
    readonly byHazard: Record<AuditHazardId, number>;
  };
}

export interface ScaffoldOptions {
  readonly importFrom?: string;
  readonly maxSignals?: number;
  readonly maxAsyncSources?: number;
  readonly maxOptimistic?: number;
  readonly maxActions?: number;
}

const QUINT_IDENT_RE = /^[A-Za-z][A-Za-z0-9_]*$/;

function assertIdent(kind: string, name: string): void {
  if (!QUINT_IDENT_RE.test(name)) {
    throw new Error(`Invalid ${kind} name "${name}": must match ${QUINT_IDENT_RE}`);
  }
}

function assertHomogeneousDomain(kind: string, name: string, values: readonly PrimitiveDomainValue[]): void {
  if (values.length === 0) {
    throw new Error(`${kind} "${name}" must declare a non-empty finite domain`);
  }
  const baseType = typeof values[0];
  if (!values.every((v) => typeof v === baseType)) {
    throw new Error(`${kind} "${name}" domain values must share one primitive type`);
  }
}

function collectUniqueNames(kind: string, items: readonly { readonly name: string }[]): Set<string> {
  const names = new Set<string>();
  for (const item of items) {
    assertIdent(kind, item.name);
    if (names.has(item.name)) {
      throw new Error(`Duplicate ${kind} name "${item.name}"`);
    }
    names.add(item.name);
  }
  return names;
}

function validateSignals(signals: readonly SignalSpec[]): Set<string> {
  const names = collectUniqueNames("signal", signals);
  for (const s of signals) {
    assertHomogeneousDomain("Signal", s.name, s.domain);
    if (!s.domain.includes(s.initial)) {
      throw new Error(`Signal "${s.name}" initial value ${JSON.stringify(s.initial)} is not in its domain`);
    }
  }
  return names;
}

function validateAsyncSources(sources: readonly AsyncSourceSpec[], signalNames: Set<string>): Set<string> {
  const names = collectUniqueNames("async source", sources);
  for (const a of sources) {
    assertHomogeneousDomain("Async source", a.name, a.outcomes);
    const badDep = a.dependsOn.find((dep) => !signalNames.has(dep));
    if (badDep) {
      throw new Error(`Async source "${a.name}" depends on unknown signal "${badDep}"`);
    }
  }
  return names;
}

function validateOptimistic(slots: readonly OptimisticSpec[], signalNames: Set<string>): Set<string> {
  const names = collectUniqueNames("optimistic slot", slots);
  for (const o of slots) {
    assertHomogeneousDomain("Optimistic slot", o.name, o.domain);
    if (o.baseSignal && !signalNames.has(o.baseSignal)) {
      throw new Error(`Optimistic slot "${o.name}" references unknown baseSignal "${o.baseSignal}"`);
    }
  }
  return names;
}

function validateActions(
  actions: readonly ActionSpec[],
  signalNames: Set<string>,
  optNames: Set<string>,
  asyncNames: Set<string>
): void {
  collectUniqueNames("action", actions);
  for (const act of actions) {
    const badWrite = act.writes.find((w) => !signalNames.has(w.target));
    if (badWrite) throw new Error(`Action "${act.name}" writes unknown signal "${badWrite.target}"`);
    const badOpt = (act.optimisticWrites ?? []).find((w) => !optNames.has(w.target));
    if (badOpt) throw new Error(`Action "${act.name}" writes unknown optimistic slot "${badOpt.target}"`);
    const badRef = (act.refreshes ?? []).find((r) => !asyncNames.has(r));
    if (badRef) throw new Error(`Action "${act.name}" refreshes unknown async source "${badRef}"`);
  }
}

function validateScreens(screens: readonly ScreenSpec[], allTargets: Set<string>): void {
  collectUniqueNames("screen", screens);
  for (const scr of screens) {
    const badRead = scr.reads.find((r) => !allTargets.has(r.target));
    if (badRead) throw new Error(`Screen "${scr.name}" reads unknown target "${badRead.target}"`);
  }
}

export function defineAppSpec(spec: AppSpec): AppSpec {
  assertIdent("AppSpec", spec.name);
  const signalNames = validateSignals(spec.signals);
  const asyncNames = validateAsyncSources(spec.asyncSources, signalNames);
  const optNames = validateOptimistic(spec.optimistic ?? [], signalNames);
  validateActions(spec.actions, signalNames, optNames, asyncNames);
  validateScreens(spec.screens, new Set([...signalNames, ...asyncNames, ...optNames]));
  collectUniqueNames("invariant", spec.invariants);
  if (typeof spec.mount !== "function") {
    throw new Error(`AppSpec "${spec.name}" must provide a mount(signals, controls) function`);
  }
  return spec;
}
