import type { BundleProfile } from "./compiler.js";

export type LeafId = string | number;
export type Outcome = unknown;

export interface Fixture {
  id: string | number;
  nodes: Record<string, unknown>[];
  owners: Record<string, unknown>[];
  boundaries: Record<string, unknown>[];
  profile: BundleProfile;
}

export type CommandOp =
  | "write"
  | "optimistic"
  | "action_start"
  | "action_yield"
  | "action_resume"
  | "action_end"
  | "resolve"
  | "reject"
  | "refresh"
  | "flush"
  | "drain_microtasks"
  | "mount"
  | "dispose"
  | "reconcile";

export interface Command {
  seq: number;
  segment: string | number;
  op: CommandOp;
  target: string | number;
  payload?: unknown;
  flightId?: string | number;
}

export type EventKind =
  | "paint"
  | "cleanup"
  | "ask"
  | "error"
  | "verdict"
  | "drain_end"
  | "overflow";

export interface Event {
  seq: number;
  round: number;
  kind: EventKind;
  leafId?: LeafId;
  value?: unknown;
  pending?: boolean;
  flightId?: string | number;
}

export interface ScreenCut {
  round: number;
  visible: Record<string, Outcome>;
  verdicts: Record<string, boolean>;
  activeHolds: number;
}

export interface TraceRun {
  fixture: Fixture;
  commands: Command[];
  events: Event[];
  cuts: ScreenCut[];
}

export interface DeferredControl<T = unknown> {
  readonly flightId: string;
  readonly promise: Promise<T>;
  readonly settled: boolean;
  readonly outcome: "pending" | "resolved" | "rejected";
  readonly rejection: unknown;
  resolve(value: T): boolean;
  reject(error: unknown): boolean;
}

let deferredCounter = 0;

export function createDeferredControl<T = unknown>(flightId?: string): DeferredControl<T> {
  const id = flightId ?? `flight-${++deferredCounter}`;
  let resolveFn!: (v: T) => void;
  let rejectFn!: (e: unknown) => void;
  let state: "pending" | "resolved" | "rejected" = "pending";
  let recordedRejection: unknown;
  const promise = new Promise<T>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  // Keep a passive observer so intentional test rejections do not abort the runner before Solid handles them.
  promise.then(undefined, (err: unknown) => {
    recordedRejection = err;
  });
  return {
    get flightId() {
      return id;
    },
    get promise() {
      return promise;
    },
    get settled() {
      return state !== "pending";
    },
    get outcome() {
      return state;
    },
    get rejection() {
      return recordedRejection;
    },
    resolve(value: T) {
      if (state !== "pending") return false;
      state = "resolved";
      resolveFn(value);
      return true;
    },
    reject(error: unknown) {
      if (state !== "pending") return false;
      state = "rejected";
      rejectFn(error);
      return true;
    }
  };
}

export class AsyncDeck {
  private readonly queues = new Map<string, DeferredControl<any>[]>();
  private readonly asked: string[] = [];
  private seq = 0;

  constructor(private readonly recorder?: TraceRecorder) {}

  ask<T = unknown>(key: string, tag?: string): Promise<T> {
    const flightId = `${key}#${++this.seq}`;
    const deferred = createDeferredControl<T>(flightId);
    const list = this.queues.get(key) ?? [];
    list.push(deferred);
    this.queues.set(key, list);
    this.asked.push(key);
    this.recorder?.recordAsk(tag ?? key, flightId);
    return deferred.promise;
  }

  pending(key?: string): DeferredControl<any>[] {
    if (key !== undefined) return [...(this.queues.get(key) ?? [])];
    return [...this.queues.values()].flat();
  }

  pendingCount(key?: string): number {
    if (key !== undefined) return this.queues.get(key)?.length ?? 0;
    let total = 0;
    for (const list of this.queues.values()) total += list.length;
    return total;
  }

  askedKeys(): string[] {
    return [...this.asked];
  }

  private takeOne(key: string, index: number): DeferredControl<any> | undefined {
    const list = this.queues.get(key);
    if (!list || list.length === 0) return undefined;
    const idx = Math.max(0, Math.min(index, list.length - 1));
    return list.splice(idx, 1)[0];
  }

  landAll(key: string, value?: unknown): number {
    const list = this.queues.get(key);
    if (!list || list.length === 0) return 0;
    const items = list.splice(0);
    for (const item of items) item.resolve(value);
    return items.length;
  }

  landOne(key: string, value?: unknown, index = 0): boolean {
    const item = this.takeOne(key, index);
    return item ? item.resolve(value) : false;
  }

  failAll(key: string, error: unknown): number {
    const list = this.queues.get(key);
    if (!list || list.length === 0) return 0;
    const items = list.splice(0);
    for (const item of items) item.reject(error);
    return items.length;
  }

  failOne(key: string, error: unknown, index = 0): boolean {
    const item = this.takeOne(key, index);
    return item ? item.reject(error) : false;
  }
}

export function createAsyncDeck(recorder?: TraceRecorder): AsyncDeck {
  return new AsyncDeck(recorder);
}

// Real host-task drain (microtask + macrotask + flush) so Promise reactions and
// Solid's microtask-scheduled queue continuations run faithfully.
export async function drainHost(flushFn: () => void, rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    flushFn();
  }
  await Promise.resolve();
}

export class TraceRecorder {
  readonly fixture: Fixture;
  readonly commands: Command[] = [];
  readonly events: Event[] = [];
  readonly cuts: ScreenCut[] = [];
  private visible: Record<string, Outcome> = {};
  private verdicts: Record<string, boolean> = {};
  private round = 0;

  constructor(fixture: Partial<Fixture> & { id: string | number; profile: BundleProfile }) {
    this.fixture = {
      id: fixture.id,
      profile: fixture.profile,
      nodes: fixture.nodes ?? [],
      owners: fixture.owners ?? [],
      boundaries: fixture.boundaries ?? []
    };
  }

  get currentRound(): number {
    return this.round;
  }

  command(
    op: CommandOp,
    target: string | number,
    payload?: unknown,
    segment: string | number = 0,
    flightId?: string | number
  ): Command {
    const cmd: Command = { seq: this.commands.length, segment, op, target };
    if (payload !== undefined) cmd.payload = payload;
    if (flightId !== undefined) cmd.flightId = flightId;
    this.commands.push(cmd);
    return cmd;
  }

  recordPaint(leafId: LeafId, value: Outcome): void {
    this.visible[String(leafId)] = value;
    this.events.push({ seq: this.events.length, round: this.round, kind: "paint", leafId, value });
  }

  recordVerdict(leafId: LeafId, pending: boolean): void {
    this.verdicts[String(leafId)] = pending;
    this.events.push({ seq: this.events.length, round: this.round, kind: "verdict", leafId, pending });
  }

  recordCleanup(leafId: LeafId, value?: unknown): void {
    this.events.push({ seq: this.events.length, round: this.round, kind: "cleanup", leafId, value });
  }

  recordAsk(leafId: LeafId, flightId: string | number): void {
    this.events.push({ seq: this.events.length, round: this.round, kind: "ask", leafId, flightId });
  }

  recordError(leafId: LeafId, value: unknown): void {
    this.events.push({ seq: this.events.length, round: this.round, kind: "error", leafId, value });
  }

  recordOverflow(value?: unknown): void {
    this.events.push({ seq: this.events.length, round: this.round, kind: "overflow", value });
  }

  commitCut(activeHolds: number): ScreenCut {
    this.events.push({ seq: this.events.length, round: this.round, kind: "drain_end" });
    const cut: ScreenCut = {
      round: this.round,
      visible: { ...this.visible },
      verdicts: { ...this.verdicts },
      activeHolds
    };
    this.cuts.push(cut);
    this.round += 1;
    return cut;
  }

  latestCut(): ScreenCut | undefined {
    return this.cuts[this.cuts.length - 1];
  }

  snapshot(): ScreenCut {
    return {
      round: this.round,
      visible: { ...this.visible },
      verdicts: { ...this.verdicts },
      activeHolds: 0
    };
  }

  toTraceRun(): TraceRun {
    return {
      fixture: this.fixture,
      commands: [...this.commands],
      events: [...this.events],
      cuts: [...this.cuts]
    };
  }
}
