import { defineAppSpec } from "../src/index.ts";
import type { AppSpec, PrimitiveDomainValue, RuntimeControls, SolidSignalsModule } from "../src/types.ts";

interface TodoStoreState {
  count: number;
  items: string[];
}

function buildTodoItems(count: number): string[] {
  return Array.from({ length: count }, (_, idx) => `todo-${idx + 1}`);
}

function createCleanOptimisticTodosMount(
  signals: SolidSignalsModule,
  controls: RuntimeControls
) {
  let store!: TodoStoreState;
  let setStore!: (...args: any[]) => void;
  let optCount!: () => number;
  let setOptCount!: (v: number) => void;
  let addTodoAction!: (nextCount: number) => Promise<void>;

  let lastScreen = { serverCount: 1, pendingCount: 1 };

  const dispose = signals.createRoot((d) => {
    const [st, setSt] = signals.createStore!<TodoStoreState>({
      count: 1,
      items: buildTodoItems(1),
    });
    store = st;
    setStore = setSt;

    // Derived createOptimistic automatically reverts guesses to store.count when an action settles or fails (F-11).
    const [opt, setOpt] = signals.createOptimistic!<number>(() => store.count);
    optCount = opt;
    setOptCount = setOpt;

    signals.createRenderEffect(
      () => ({ serverCount: store.count, pendingCount: optCount() }),
      (snap) => {
        lastScreen = snap;
        controls.recordPaint("list", snap);
      }
    );

    addTodoAction = signals.action!(function* (nextCount: number) {
      setOptCount(nextCount);
      yield controls.yieldAction("addTodo");
      setStore(
        signals.reconcile!({
          count: nextCount,
          items: buildTodoItems(nextCount),
        })
      );
    });

    return d;
  });

  return {
    writeSignal(name: string, value: PrimitiveDomainValue) {
      if (name === "serverCount") {
        const next = Number(value);
        setStore(signals.reconcile!({ count: next, items: buildTodoItems(next) }));
      }
    },
    readSignals() {
      return { serverCount: store.count };
    },
    readOptimistic() {
      return { pendingCount: optCount() };
    },
    runAction(actionName: string, args?: Record<string, PrimitiveDomainValue>) {
      if (actionName === "addTodo") {
        return addTodoAction(Number(args?.pendingCount ?? args?.serverCount ?? 2));
      }
    },
    readScreens() {
      return { list: { ...lastScreen } };
    },
    readVerdicts() {
      return {};
    },
    dispose,
  };
}

function createBuggyOptimisticTodosMount(
  signals: SolidSignalsModule,
  controls: RuntimeControls
) {
  let committedServerCount = 1;
  let store!: TodoStoreState;
  let setStore!: (...args: any[]) => void;
  let lastScreen = { serverCount: 1, pendingCount: 1 };

  const dispose = signals.createRoot((d) => {
    const [st, setSt] = signals.createStore!<TodoStoreState>({
      count: 1,
      items: buildTodoItems(1),
    });
    store = st;
    setStore = setSt;

    signals.createRenderEffect(
      () => ({ serverCount: committedServerCount, pendingCount: store.count }),
      (snap) => {
        lastScreen = snap;
        controls.recordPaint("list", snap);
      }
    );
    return d;
  });

  return {
    writeSignal(name: string, value: PrimitiveDomainValue) {
      if (name === "serverCount") {
        const next = Number(value);
        committedServerCount = next;
        setStore(signals.reconcile!({ count: next, items: buildTodoItems(next) }));
      }
    },
    readSignals() {
      return { serverCount: committedServerCount };
    },
    readOptimistic() {
      return { pendingCount: store.count };
    },
    async runAction(actionName: string, args?: Record<string, PrimitiveDomainValue>) {
      if (actionName !== "addTodo") return;
      const next = Number(args?.pendingCount ?? args?.serverCount ?? 2);
      // Intentional bug: writes directly into store optimistically and forgets to roll back if server rejects.
      setStore(signals.reconcile!({ count: next, items: buildTodoItems(next) }));
      signals.flush();
      await controls.yieldAction("addTodo");
      committedServerCount = next;
    },
    readScreens() {
      return { list: { serverCount: committedServerCount, pendingCount: lastScreen.pendingCount } };
    },
    readVerdicts() {
      return {};
    },
    dispose,
  };
}

const SHARED_OPTIMISTIC_TODOS = {
  signals: [{ name: "serverCount", domain: [1, 2, 3], initial: 1 }],
  asyncSources: [],
  optimistic: [
    {
      name: "pendingCount",
      domain: [1, 2, 3],
      initial: 1,
      baseSignal: "serverCount",
    },
  ],
  actions: [
    {
      name: "addTodo",
      writes: [{ target: "serverCount", value: "any" as const }],
      optimisticWrites: [{ target: "pendingCount", value: "any" as const }],
      yields: true,
      canFail: true,
    },
  ],
  screens: [
    {
      name: "list",
      reads: [
        { target: "serverCount", mode: "plain" as const },
        { target: "pendingCount", mode: "optimistic" as const },
      ],
      holdAware: true,
    },
  ],
  invariants: [
    {
      name: "OptimisticRevertsOnQuiescence",
      description: "Once all actions settle or reject, displayed todo count must equal committed server truth (F-11).",
      checkRuntime: (ctx: {
        quiescent: boolean;
        signals: Record<string, PrimitiveDomainValue>;
        screens: Record<string, Record<string, unknown>>;
      }) => {
        if (!ctx.quiescent) return true;
        return ctx.screens.list?.pendingCount === ctx.signals.serverCount;
      },
      quintExpr: `holdState == "NoHold" implies (not(opt_pendingCount_covered) and scr_list_pendingCount == sig_serverCount)`,
    },
  ],
};

export const cleanOptimisticTodosSpec: AppSpec = defineAppSpec({
  name: "CleanOptimisticTodos",
  ...SHARED_OPTIMISTIC_TODOS,
  mount: createCleanOptimisticTodosMount,
});

export const buggyOptimisticTodosSpec: AppSpec = defineAppSpec({
  name: "BuggyOptimisticTodos",
  ...SHARED_OPTIMISTIC_TODOS,
  quintFaults: {
    leakOptimisticOnReject: true,
  },
  mount: createBuggyOptimisticTodosMount,
});
