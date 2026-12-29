import { defineAppSpec } from "../src/index.ts";
import type { AppSpec, PrimitiveDomainValue, RuntimeControls, SolidSignalsModule } from "../src/types.ts";

function expectedDetail(inputs: Record<string, PrimitiveDomainValue>): string {
  return `detail-${inputs.selected}`;
}

function createCleanMasterDetailMount(
  signals: SolidSignalsModule,
  controls: RuntimeControls
) {
  let setSelected!: (v: number) => number;
  let getSelected!: () => number;
  let detailMemo!: () => string;
  let selectAction!: (nextId: number) => Promise<void>;

  let lastPanel: { selected: number; detail: string } = {
    selected: 1,
    detail: "detail-1",
  };
  let lastBusy = false;

  const dispose = signals.createRoot((d) => {
    const [selected, _setSelected] = signals.createSignal<number>(1);
    getSelected = selected;
    setSelected = _setSelected;

    const detail = signals.createMemo(async () => {
      const id = selected();
      return controls.deferAsync("detail", { selected: id }, `detail-${id}`);
    });
    detailMemo = detail;

    // Wrap initial async load in a loading boundary (F-5: subsequent updates hold cleanly on screen).
    const view = signals.createLoadingBoundary
      ? signals.createLoadingBoundary(
          () => ({ selected: selected(), detail: detail() }),
          () => ({ selected: 1, detail: "detail-1" })
        )
      : () => ({ selected: selected(), detail: detail() });

    signals.createRenderEffect(
      () => view(),
      (snap) => {
        lastPanel = { selected: snap.selected, detail: snap.detail };
        controls.recordPaint("panel", lastPanel);
      }
    );

    if (signals.isPending) {
      signals.createRenderEffect(
        () => signals.isPending!(() => detail()),
        (busy) => {
          lastBusy = busy;
        }
      );
    }

    selectAction = signals.action
      ? signals.action(function* (nextId: number) {
          setSelected(nextId);
          yield controls.yieldAction("selectItem");
        })
      : async (nextId: number) => {
          setSelected(nextId);
          await controls.yieldAction("selectItem");
        };

    return d;
  });

  return {
    writeSignal(name: string, value: PrimitiveDomainValue) {
      if (name === "selected") setSelected(Number(value));
    },
    readSignals() {
      const val = signals.latest ? signals.latest(() => getSelected()) : getSelected();
      return { selected: val };
    },
    runAction(actionName: string, args?: Record<string, PrimitiveDomainValue>) {
      if (actionName === "selectItem") {
        return selectAction(Number(args?.selected ?? 1));
      }
    },
    refreshSource(sourceName: string) {
      if (sourceName === "detail" && signals.refresh) {
        return signals.refresh(detailMemo);
      }
    },
    readScreens() {
      return { panel: { ...lastPanel } };
    },
    readVerdicts() {
      return { detailPending: lastBusy };
    },
    dispose,
  };
}

function createBuggyMasterDetailMount(
  signals: SolidSignalsModule,
  controls: RuntimeControls
) {
  let setSelected!: (v: number) => number;
  let getSelected!: () => number;
  let setDetail!: (v: string) => string;
  let getDetail!: () => string;

  let lastPanel: { selected: number; detail: string } = {
    selected: 1,
    detail: "detail-1",
  };

  const triggerUnguardedFetch = (nextId: number): void => {
    setSelected(nextId);
    // Intentional bug: unguarded async write allows stale out-of-order responses to overwrite newer detail.
    controls.deferAsync<string>("detail", { selected: nextId }, `detail-${nextId}`).then((val) => {
      setDetail(val);
      signals.flush();
    });
  };

  const dispose = signals.createRoot((d) => {
    const [selected, _setSelected] = signals.createSignal<number>(1);
    const [detail, _setDetail] = signals.createSignal<string>("detail-1");
    getSelected = selected;
    setSelected = _setSelected;
    getDetail = detail;
    setDetail = _setDetail;

    signals.createRenderEffect(
      () => ({ selected: selected(), detail: detail() }),
      (snap) => {
        lastPanel = snap;
        controls.recordPaint("panel", lastPanel);
      }
    );
    return d;
  });

  return {
    writeSignal(name: string, value: PrimitiveDomainValue) {
      if (name === "selected") triggerUnguardedFetch(Number(value));
    },
    readSignals() {
      return { selected: getSelected() };
    },
    runAction(actionName: string, args?: Record<string, PrimitiveDomainValue>) {
      if (actionName === "selectItem") {
        triggerUnguardedFetch(Number(args?.selected ?? 1));
      }
    },
    refreshSource(sourceName: string) {
      if (sourceName === "detail") triggerUnguardedFetch(getSelected());
    },
    readScreens() {
      return { panel: { selected: lastPanel.selected, detail: getDetail() } };
    },
    readVerdicts() {
      return { detailPending: false };
    },
    dispose,
  };
}

const SHARED_MASTER_DETAIL = {
  signals: [{ name: "selected", domain: [1, 2, 3], initial: 1 }],
  asyncSources: [
    {
      name: "detail",
      dependsOn: ["selected"],
      outcomes: ["detail-1", "detail-2", "detail-3"],
      compute: expectedDetail,
    },
  ],
  actions: [
    {
      name: "selectItem",
      writes: [{ target: "selected", value: "any" as const }],
      yields: true,
      canFail: false,
    },
  ],
  screens: [
    {
      name: "panel",
      reads: [
        { target: "selected", mode: "plain" as const },
        { target: "detail", mode: "plain" as const },
        { target: "detail", mode: "isPending" as const },
      ],
      holdAware: true,
    },
  ],
  invariants: [
    {
      name: "MasterDetailCoherent",
      description: "Displayed detail must always match the displayed selected item (no stale overwrite or torn screen).",
      checkRuntime: (ctx: {
        quiescent: boolean;
        screens: Record<string, Record<string, unknown>>;
      }) => {
        if (!ctx.quiescent) return true;
        const panel = ctx.screens.panel;
        if (!panel) return true;
        return panel.detail === `detail-${panel.selected}`;
      },
      quintExpr: `holdState == "NoHold" implies scr_panel_detail == expected_detail(reqKey_detail(scr_panel_selected))`,
    },
  ],
};

export const cleanMasterDetailSpec: AppSpec = defineAppSpec({
  name: "CleanMasterDetail",
  ...SHARED_MASTER_DETAIL,
  mount: createCleanMasterDetailMount,
});

export const buggyMasterDetailSpec: AppSpec = defineAppSpec({
  name: "BuggyMasterDetail",
  ...SHARED_MASTER_DETAIL,
  quintFaults: {
    allowStaleAsyncOverwrite: true,
  },
  mount: createBuggyMasterDetailMount,
});
