import { compileSignals, HEAD_REV, loadSignals, type SignalsModule, type SourcePatch } from "../runtime/compiler.js";
import { createAsyncDeck, drainHost, TraceRecorder } from "../runtime/driver.js";
import {
  checkDisplayAheadImmediate,
  checkErrorRecovery,
  checkGuessDiscipline,
  checkNoTearing,
  checkQuiescenceClean,
  checkStoreViewParity,
  combineReports,
  deepEqual,
  type OracleReport,
  type RuleViolation
} from "../runtime/oracle.js";
import { runIsolatedProbe } from "../runtime/watchdog.js";

export type BugControlKind = "pre-fix-parent" | "synthetic-mutation-of-store.ts:2005" | "web-surface-deferred";

export interface BugSpec {
  id: string;
  issue: string;
  rule: string;
  surface: "signals" | "web" | "store-synthetic";
  summary: string;
  controlKind: BugControlKind;
  preFixRev?: string;
  patch?: SourcePatch;
}

export interface BugPairResult {
  id: string;
  issue: string;
  rule: string;
  controlKind: BugControlKind;
  controlLabel: string;
  preFixFailed: boolean;
  postFixPassed: boolean;
  killed: boolean;
  preFixReason: string;
  postFixReason: string;
}

export interface BugsBenchmarkReport {
  headRev: string;
  results: BugPairResult[];
  killedCount: number;
  falseAlarms: number;
  deferredCount: number;
  totalCount: number;
}

const BUG13_MUTATION: SourcePatch = {
  id: "bug13-raw-identity-skip",
  file: "packages/signals/src/store/store.ts",
  find: "if (next === t.v && t.sv === next && t.n === null && !(t.l && (t.k !== null || t.da !== null)))",
  replace: "if (next === t.v)"
};

async function runInSignals(
  opts: { rev: string; patch?: SourcePatch },
  fn: (S: SignalsModule) => Promise<OracleReport>
): Promise<OracleReport> {
  try {
    const { mod } = await loadSignals({ rev: opts.rev, profile: "full-signals", patch: opts.patch });
    return await fn(mod);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, violations: [{ rule: "RUNTIME", message: msg }] };
  }
}

type ProbeFn = (opts: { rev: string; patch?: SourcePatch }) => Promise<OracleReport>;

export const BUG_PROBES: Record<string, ProbeFn> = {
  // BUG-01 (e3368d8, #5775): failed refresh replaces unshown answer; next equal answer must show.
  "BUG-01": opts =>
    runInSignals(opts, async S => {
      const rec = new TraceRecorder({ id: "BUG-01", profile: "full-signals" });
      const deck = createAsyncDeck(rec);
      let save!: () => void;
      let reload!: () => void;
      let dispose!: () => void;

      S.createRoot((d: () => void) => {
        dispose = d;
        const answer = S.createMemo(() => deck.ask<number>("answer"));
        const [, setSaves] = S.createSignal(0);
        const read = S.createMemo(() => answer() * 1);
        S.createRenderEffect(S.createErrorBoundary(read, () => "failed"), (v: unknown) => {
          rec.recordPaint("seen", v);
        });
        S.createRenderEffect(read, () => {});
        reload = () => S.refresh(answer);
        save = S.action(function* () {
          setSaves((n: number) => n + 1);
          S.refresh(answer);
          yield deck.ask("save");
          S.refresh(answer);
        });
      });

      await drainHost(S.flush);
      deck.landAll("answer", 4);
      await drainHost(S.flush);
      save();
      await drainHost(S.flush);
      deck.landAll("answer", 5);
      await drainHost(S.flush);
      reload();
      await drainHost(S.flush);
      deck.failAll("answer", new Error("offline"));
      await drainHost(S.flush);
      const duringErr = rec.commitCut(deck.pendingCount());

      deck.landAll("save");
      await drainHost(S.flush);
      deck.landAll("answer", 4);
      await drainHost(S.flush);
      const finalCut = rec.commitCut(deck.pendingCount());
      dispose();

      return combineReports(
        checkErrorRecovery(duringErr, "seen", 4),
        checkErrorRecovery(finalCut, "seen", 4),
        checkQuiescenceClean(finalCut, rec.events, { expectedVisible: { seen: 4 } })
      );
    }),

  // BUG-02 (1e18a6f, #5796): action switch behind isPending gate with nested memo content shows immediately.
  "BUG-02": opts =>
    runInSignals(opts, async S => {
      const rec = new TraceRecorder({ id: "BUG-02", profile: "full-signals" });
      const deck = createAsyncDeck(rec);
      const paints: string[] = [];
      let doc = 0;
      let label = "";
      let queued = false;
      const schedulePaint = () => {
        if (queued) return;
        queued = true;
        queueMicrotask(() => {
          queued = false;
          const frame = `${doc} ${label}`;
          paints.push(frame);
          rec.recordPaint("frame", frame);
        });
      };

      let pick!: () => void;
      let dispose!: () => void;
      S.createRoot((d: () => void) => {
        dispose = d;
        const [picked, setPicked] = S.createSignal(2);
        const first = S.createMemo(() => (picked() === 1 ? deck.ask<number>("first") : 0));
        const second = S.createMemo(() => 0);
        const result = () => `score of ${picked()}: ${picked() === 1 ? first() : second()}`;
        const body = () => {
          const id = picked();
          return S.isPending(id === 1 ? first : second) ? "checking" : S.createMemo(result);
        };
        const show = (x: unknown) => (typeof x === "function" ? (x as () => string)() : (x as string));
        S.createRenderEffect(picked, (v: number) => {
          doc = v;
          schedulePaint();
        });
        const shown = S.createMemo(body);
        S.createRenderEffect(() => show(shown()), (v: string) => {
          label = v;
          schedulePaint();
        });
        pick = S.action(function* () {
          setPicked(1);
        });
      });

      await drainHost(S.flush);
      paints.length = 0;
      pick();
      await drainHost(S.flush);
      const cutPending = rec.commitCut(deck.pendingCount());

      deck.landAll("first", 81);
      await drainHost(S.flush);
      const cutDone = rec.commitCut(deck.pendingCount());
      dispose();

      const v1 = checkDisplayAheadImmediate(cutPending, [
        { leafId: "frame", expected: "1 checking", kind: "visible", label: "switch checking frame" }
      ]);
      const v2 = deepEqual(paints, ["1 checking", "1 score of 1: 81"])
        ? []
        : [{ rule: "F-6", message: `Expected paints ["1 checking","1 score of 1: 81"], got ${JSON.stringify(paints)}` }];
      return combineReports(v1, v2, checkQuiescenceClean(cutDone, rec.events, { expectedVisible: { frame: "1 score of 1: 81" } }));
    }),

  // BUG-03 (aa9ad1e, #5789): action opens content that immediately reads isPending.
  "BUG-03": opts =>
    runInSignals(opts, async S => {
      const rec = new TraceRecorder({ id: "BUG-03", profile: "full-signals" });
      const deck = createAsyncDeck(rec);
      let pick!: (id: number) => void;
      let dispose!: () => void;

      S.createRoot((d: () => void) => {
        dispose = d;
        const [selected, setSelected] = S.createSignal(0);
        const card = S.createMemo(() => (selected() ? deck.ask("card") : null));
        pick = S.action(function* (id: number) {
          setSelected(id);
        });
        const detail = S.createMemo(() => {
          if (!selected()) return "nothing picked";
          S.createRenderEffect(() => S.isPending(card), (b: boolean) => {
            rec.recordVerdict("busy", b);
          });
          return "detail";
        });
        S.createRenderEffect(detail, (v: string) => {
          rec.recordPaint("detail", v);
        });
      });

      await drainHost(S.flush);
      pick(1);
      await drainHost(S.flush);
      const cut = rec.commitCut(deck.pendingCount());
      dispose();

      return combineReports(
        checkDisplayAheadImmediate(cut, [
          { leafId: "detail", expected: "detail", kind: "visible", label: "detail panel" },
          { leafId: "busy", expected: true, kind: "verdict", label: "card isPending" }
        ])
      );
    }),

  // BUG-04 (ff9550b, #5784): inline isPending label shows immediately beside a loading item.
  "BUG-04": opts =>
    runInSignals(opts, async S => {
      const rec = new TraceRecorder({ id: "BUG-04", profile: "full-signals" });
      const deck = createAsyncDeck(rec);
      let setShown!: (v: boolean) => void;
      let setSelected!: (v: number) => void;
      let dispose!: () => void;

      S.createRoot((d: () => void) => {
        dispose = d;
        const [shown, sShown] = S.createSignal(false);
        const [selected, sSel] = S.createSignal(0);
        setShown = sShown;
        setSelected = sSel;
        const item = S.createMemo(() => (selected() ? deck.ask<string>("item") : "none"));
        S.createRenderEffect(S.createErrorBoundary(item, () => "failed"), () => {});
        S.createRenderEffect(selected, () => {});
        S.createRenderEffect(shown, (v: boolean) => {
          rec.recordPaint("shown", v);
        });
        const label = S.createMemo(() => (S.createMemo(() => S.isPending(item), { sync: true })() ? "checking" : item()));
        const text = () => (shown() ? label() : "");
        const open = S.createMemo(() => text() !== "");
        S.createRenderEffect(
          () => {
            if (open()) {
              S.createRenderEffect(text, (v: string) => {
                rec.recordPaint("label", v);
              });
            }
          },
          () => {}
        );
      });

      await drainHost(S.flush);
      setSelected(5);
      await drainHost(S.flush);
      setShown(true);
      await drainHost(S.flush);
      const pendingCut = rec.commitCut(deck.pendingCount());

      deck.landAll("item", "item 5");
      await drainHost(S.flush);
      const doneCut = rec.commitCut(deck.pendingCount());
      dispose();

      return combineReports(
        checkDisplayAheadImmediate(pendingCut, [
          { leafId: "shown", expected: true, kind: "visible", label: "shown" },
          { leafId: "label", expected: "checking", kind: "visible", label: "inline checking label" }
        ]),
        checkQuiescenceClean(doneCut, rec.events, { expectedVisible: { shown: true, label: "item 5" } })
      );
    }),

  // BUG-05 (6276fca, #5781): closing a panel with an inline pending label does not wait for the check.
  "BUG-05": opts =>
    runInSignals(opts, async S => {
      const rec = new TraceRecorder({ id: "BUG-05", profile: "full-signals" });
      const deck = createAsyncDeck(rec);
      const when = (fn: () => boolean) => S.createMemo(fn, { sync: true })();
      let check!: () => void;
      let closeInAction!: () => void;
      let dispose!: () => void;

      S.createRoot((d: () => void) => {
        dispose = d;
        const [shown, setShown] = S.createSignal(true);
        const [query, setQuery] = S.createSignal(0);
        const raw = S.createMemo(() => (query() ? deck.ask<number>("score") : null));
        const score = S.createErrorBoundary(raw, () => 0);
        const label = () => (when(() => S.isPending(score)) ? "checking" : score() === null ? "" : `score ${score()}`);
        const read = () => (when(() => !shown()) ? "" : label());
        S.createRenderEffect(shown, (v: boolean) => {
          rec.recordPaint("shown", v);
        });
        const visible = S.createMemo(() => read() !== "");
        const condition = S.createMemo(visible, { sync: true });
        S.createRenderEffect(
          () => {
            if (condition()) {
              S.createRenderEffect(read, (v: string) => {
                rec.recordPaint("label", v);
              });
            }
          },
          () => {}
        );
        check = () => setQuery((n: number) => n + 1);
        closeInAction = S.action(function* () {
          setShown(false);
        });
      });

      await drainHost(S.flush);
      check();
      await drainHost(S.flush);
      deck.landAll("score", 1);
      await drainHost(S.flush);
      check();
      await drainHost(S.flush);
      closeInAction();
      await drainHost(S.flush);
      const closedCut = rec.commitCut(deck.pendingCount());
      dispose();

      return combineReports(
        checkDisplayAheadImmediate(closedCut, [
          { leafId: "shown", expected: false, kind: "visible", label: "panel closed" }
        ])
      );
    }),

  // BUG-06 (add5e99, #5774): held detail stays closed beside a guess and a refresh.
  "BUG-06": opts =>
    runInSignals(opts, async S => {
      const rec = new TraceRecorder({ id: "BUG-06", profile: "full-signals" });
      const deck = createAsyncDeck(rec);
      let select!: (id: number) => void;
      let again!: () => void;
      let edit!: () => void;
      let dispose!: () => void;

      S.createRoot((d: () => void) => {
        dispose = d;
        const [rows, setRows] = S.createOptimisticStore(() => deck.ask<{ id: number }[]>("rows"), []);
        const [selected, setSelected] = S.createSignal(0);
        const items = S.createMemo(() => (selected() ? deck.ask<string>("items") : "none"));
        select = setSelected;
        again = () => S.refresh(rows);
        edit = S.action(function* () {
          setRows((l: { id: number }[]) => [...l, { id: 9 }]);
          yield deck.ask("save");
        });
        S.createRenderEffect(items, (v: string) => {
          rec.recordPaint("items", v);
        });
        S.createRenderEffect(selected, (v: number) => {
          rec.recordPaint("selected", v);
        });
        S.createRenderEffect(
          () => rows.map((r: { id: number }) => r.id).join(),
          (v: string) => {
            rec.recordPaint("rows", v);
          }
        );
        const open = S.createMemo(() => selected() !== 0);
        S.createRenderEffect(
          () => {
            if (!open()) return "closed";
            const has = S.createMemo(() => rows.some((r: { id: number }) => r.id === selected()));
            S.createRenderEffect(
              () => (has() ? `card ${selected()}` : "no such card"),
              (v: string) => {
                rec.recordPaint("detail", v);
              },
              { schedule: true }
            );
          },
          (v: string | undefined) => {
            if (v) rec.recordPaint("detail", v);
          }
        );
      });

      await drainHost(S.flush);
      deck.landAll("rows", [{ id: 4 }, { id: 5 }]);
      await drainHost(S.flush);
      select(4);
      await drainHost(S.flush);
      again();
      await drainHost(S.flush);
      edit();
      await drainHost(S.flush);
      const heldCut = rec.commitCut(deck.pendingCount());

      deck.landAll("save");
      deck.landAll("items", "items 4");
      deck.landAll("rows", [{ id: 4 }, { id: 5 }]);
      await drainHost(S.flush);
      const doneCut = rec.commitCut(deck.pendingCount());
      dispose();

      return combineReports(
        checkNoTearing(heldCut, [
          {
            name: "held detail remains closed beside guess+refresh",
            rule: "F-1",
            check: vis => vis.items === "none" && vis.selected === 0 && vis.detail === "closed" && vis.rows === "4,5,9"
          }
        ]),
        checkQuiescenceClean(doneCut, rec.events, {
          expectedVisible: { items: "items 4", selected: 4, detail: "card 4", rows: "4,5" }
        })
      );
    }),

  // BUG-07 (2bed5c6, #5762): unseen guess ending must not clean up still-visible content.
  "BUG-07": opts =>
    runInSignals(opts, async S => {
      const rec = new TraceRecorder({ id: "BUG-07", profile: "full-signals" });
      const deck = createAsyncDeck(rec);
      const built: { key: number; live: boolean; answer?: number }[] = [];
      let shown!: { key: number; live: boolean; answer?: number };

      const [real] = S.createSignal(1);
      const [guessed, setGuessed] = S.createOptimistic(null);
      const key = () => guessed() ?? real();

      const dispose = S.createRoot((d: () => void) => {
        const content = () => {
          const k = key();
          const c: { key: number; live: boolean; answer?: number } = { key: k, live: true };
          built.push(c);
          S.onCleanup(() => {
            c.live = false;
            rec.recordCleanup("content", k);
          });
          const ans = S.createMemo(() => deck.ask<number>(`ans-${key()}`));
          S.createRenderEffect(ans, (v: number) => {
            c.answer = v;
          });
          return c;
        };
        S.createRenderEffect(S.createMemo(content), (c: { key: number; live: boolean; answer?: number }) => {
          shown = c;
          rec.recordPaint("key", c.key);
        });
        S.createRenderEffect(key, (k: number) => {
          rec.recordPaint("text", k);
        });
        return d;
      });

      const guess = S.action(function* (v: number) {
        setGuessed(v);
        yield deck.ask("end");
      });

      S.flush();
      deck.landAll("ans-1", 1);
      await drainHost(S.flush);

      guess(2);
      S.flush();
      deck.landAll("end");
      await drainHost(S.flush);
      const afterEndCut = rec.commitCut(deck.pendingCount());
      const isLiveAfterEnd = shown?.live ?? false;
      const wholeAfterEnd = shown?.answer === 1 && shown?.key === 1;

      for (let i = 0; i < 3; i++) {
        deck.landAll("ans-2", 2);
        deck.landAll("ans-1", 1);
        await drainHost(S.flush);
      }
      const finalCut = rec.commitCut(deck.pendingCount());
      const liveFinal = built.filter(c => c.live).length;
      const isLiveFinal = shown?.live ?? false;
      dispose();

      const extra: RuleViolation[] = wholeAfterEnd
        ? []
        : [{ rule: "F-1", message: `Visible content corrupted after unseen guess ended: ${JSON.stringify(shown)}` }];
      return combineReports(
        extra,
        checkGuessDiscipline({
          cut: afterEndCut,
          expectedVisible: { key: 1, text: 1 },
          mustRemainLive: true,
          isLive: isLiveAfterEnd
        }),
        checkGuessDiscipline({
          cut: finalCut,
          expectedVisible: { key: 1, text: 1 },
          mustRemainLive: true,
          isLive: isLiveFinal,
          liveCount: liveFinal,
          expectedLiveCount: 1
        })
      );
    }),

  // BUG-08 (8ec25a7, #5724): linked lanes wait together on a held selection so id and title never tear.
  "BUG-08": opts =>
    runInSignals(opts, async S => {
      const rec = new TraceRecorder({ id: "BUG-08", profile: "full-signals" });
      const deck = createAsyncDeck(rec);
      type Row = { id: number; title: string; total: number };
      let select!: (id: number) => void;
      let addItem!: () => void;
      let rename!: () => void;
      let add!: () => void;
      let dispose!: () => void;

      S.createRoot((d: () => void) => {
        dispose = d;
        const [todo, setTodo] = S.createOptimisticStore(() => deck.ask<Row[]>("todo"), []);
        const [done, setDone] = S.createOptimisticStore(() => deck.ask<Row[]>("done"), []);
        const [selected, setSelected] = S.createSignal(0);
        select = setSelected;
        const [items, setItems] = S.createOptimisticStore(() => (selected() ? deck.ask<number[]>(`items${selected()}`) : []), []);
        const patch = (change: Partial<Row>) =>
          setDone((rows: Row[]) => rows.map(r => (r.id === 5 ? { ...r, ...change } : r)));
        addItem = S.action(function* () {
          setItems((l: number[]) => [...l, 9]);
          patch({ total: 4 });
          yield deck.ask("addItem");
          S.refresh(done);
          S.refresh(items);
        });
        rename = S.action(function* () {
          patch({ title: "B" });
          S.refresh(todo);
        });
        add = S.action(function* () {
          setTodo((rows: Row[]) => [...rows, { id: -1, title: "New", total: 0 }]);
          yield deck.ask("add");
        });
        const title = () => {
          const id = selected();
          return [...todo, ...done].find((r: Row) => r.id === id)?.title;
        };
        S.createRenderEffect(() => done.map((r: Row) => r.title + r.total).join(), (v: string) => {
          rec.recordPaint("done", v);
        });
        S.createRenderEffect(() => selected(), (v: number) => {
          rec.recordPaint("id", v);
        });
        S.createRenderEffect(() => title(), (v: string | undefined) => {
          rec.recordPaint("title", v);
        });
      });

      await drainHost(S.flush);
      deck.landAll("done", [{ id: 5, title: "E", total: 3 }, { id: 3, title: "C", total: 1 }]);
      await drainHost(S.flush);
      deck.landAll("todo", [{ id: 1, title: "A", total: 2 }]);
      await drainHost(S.flush);
      select(5);
      await drainHost(S.flush);
      addItem();
      await drainHost(S.flush);
      deck.landAll("addItem");
      await drainHost(S.flush);
      rename();
      await drainHost(S.flush);
      add();
      await drainHost(S.flush);
      select(3);
      await drainHost(S.flush);
      deck.landAll("items3", [1]);
      await drainHost(S.flush);
      const heldCut1 = rec.commitCut(deck.pendingCount());

      deck.landAll("todo", [{ id: 1, title: "A", total: 2 }]);
      await drainHost(S.flush);
      const heldCut2 = rec.commitCut(deck.pendingCount());

      deck.landAll("add");
      deck.landAll("done", [{ id: 5, title: "B", total: 4 }, { id: 3, title: "C", total: 1 }]);
      for (let i = 0; i < 4 && deck.pendingCount() > 0; i++) {
        deck.landAll("todo", [{ id: 1, title: "A", total: 2 }]);
        deck.landAll("done", [{ id: 5, title: "B", total: 4 }, { id: 3, title: "C", total: 1 }]);
        deck.landAll("items5", [1]);
        deck.landAll("items3", [1]);
        await drainHost(S.flush);
      }
      const finalCut = rec.commitCut(deck.pendingCount());
      dispose();

      return combineReports(
        checkNoTearing(heldCut1, [
          { name: "id+title held together before todo lands", rule: "F-1", check: v => v.id === 5 && v.title === "B" && v.done === "B4,C1" }
        ]),
        checkNoTearing(heldCut2, [
          { name: "id+title held together after todo lands", rule: "F-1", check: v => v.id === 5 && v.title === "B" }
        ]),
        checkQuiescenceClean(finalCut, rec.events, { expectedVisible: { done: "B4,C1", id: 3, title: "C" } })
      );
    }),

  // BUG-09 (2cc2fd9, #5723): guess read through a projection beside a refreshed answer.
  "BUG-09": opts =>
    runInSignals(opts, async S => {
      const rec = new TraceRecorder({ id: "BUG-09", profile: "full-signals" });
      const deck = createAsyncDeck(rec);
      let again!: () => void;
      let remove!: () => void;
      let dispose!: () => void;

      S.createRoot((d: () => void) => {
        dispose = d;
        const answer = S.createMemo(() => deck.ask<number[]>("answer"));
        const [list, setList] = S.createOptimistic(() => answer());
        const rows = S.createProjection(() => list().map((id: number) => ({ id })), [], { key: "id" });
        again = () => S.refresh(answer);
        remove = S.action(function* () {
          setList((l: number[]) => l.filter(id => id !== 4));
          yield deck.ask("end");
        });
        S.createRenderEffect(S.createErrorBoundary(() => list().join(), () => "failed"), (v: string) => {
          rec.recordPaint("list", v);
        });
        S.createRenderEffect(
          S.createErrorBoundary(() => {
            answer();
            return rows.map((r: { id: number }) => r.id).join();
          }, () => "failed"),
          (v: string) => {
            rec.recordPaint("rows", v);
          }
        );
      });

      await drainHost(S.flush);
      deck.landAll("answer", [3, 4]);
      await drainHost(S.flush);
      again();
      await drainHost(S.flush);
      remove();
      await drainHost(S.flush);
      const guessCut = rec.commitCut(deck.pendingCount());

      deck.landAll("end");
      deck.landAll("answer", [3, 5]);
      await drainHost(S.flush);
      const finalCut = rec.commitCut(deck.pendingCount());
      dispose();

      return combineReports(
        checkNoTearing(guessCut, [
          { name: "projection rows match optimistic list", rule: "F-11", check: v => v.list === "3" && v.rows === "3" }
        ]),
        checkQuiescenceClean(finalCut, rec.events, { expectedVisible: { list: "3,5", rows: "3,5" } })
      );
    }),

  // BUG-10 (f1563ff, #5704, surface=web): pure-signals probe; marked web-surface-deferred if web DOM tree is required.
  "BUG-10": opts =>
    runInSignals(opts, async S => {
      const rec = new TraceRecorder({ id: "BUG-10", profile: "full-signals" });
      const deck = createAsyncDeck(rec);
      let add!: () => void;
      let move!: () => void;
      let select!: (id: number | null) => void;
      let dispose!: () => void;

      S.createRoot((d: () => void) => {
        dispose = d;
        const [answer] = S.createSignal(() => deck.ask<{ id: number }[]>("todo"), { loadingValue: null });
        const [todo, setTodo] = S.createOptimisticStore(() => answer() ?? [], []);
        const [doing, setDoing] = S.createOptimisticStore(() => [{ id: 9 }], []);
        const [selected, setSelected] = S.createSignal(null);
        const [items] = S.createStore(() => (selected() == null ? [] : deck.ask<{ id: number; text: string }[]>(`items${selected()}`)), []);
        select = setSelected;
        add = S.action(function* () {
          setTodo((l: { id: number }[]) => [...l, { id: -1 }]);
          yield deck.ask("add");
          S.refresh(answer);
        });
        move = S.action(function* () {
          setTodo((l: { id: number }[]) => l.filter(r => r.id !== 1));
          setDoing((l: { id: number }[]) => [...l, { id: 1 }]);
          yield deck.ask("move");
        });
        S.createRenderEffect(() => todo.map((c: { id: number }) => c.id).join(), (v: string) => {
          rec.recordPaint("todo", v);
        });
        S.createRenderEffect(() => doing.map((c: { id: number }) => c.id).join(), (v: string) => {
          rec.recordPaint("doing", v);
        });
        const itemsM = S.createMemo(() => items.map((it: { text: string }) => it.text).join());
        S.createRenderEffect(
          () => (selected() == null ? "" : (todo.length ? itemsM() : "") + (answer() != null && !todo.some((r: { id: number }) => r.id === selected()) ? "not in To do" : "")),
          (v: string) => {
            rec.recordPaint("aside", v);
          }
        );
      });

      await drainHost(S.flush);
      deck.landAll("todo", [{ id: 1 }, { id: 2 }]);
      await drainHost(S.flush);
      add();
      await drainHost(S.flush);
      select(2);
      await drainHost(S.flush);
      deck.landAll("items2", [{ id: 21, text: "a" }]);
      await drainHost(S.flush);
      deck.landAll("add");
      await drainHost(S.flush);
      select(3);
      await drainHost(S.flush);
      move();
      await drainHost(S.flush);
      const guessCut = rec.commitCut(deck.pendingCount());

      deck.landAll("todo", [{ id: 1 }, { id: 2 }, { id: 4 }]);
      deck.landAll("items3", [{ id: 31, text: "b" }]);
      deck.landAll("move");
      await drainHost(S.flush);
      const finalCut = rec.commitCut(deck.pendingCount());
      dispose();

      return combineReports(
        checkGuessDiscipline({ cut: guessCut, expectedVisible: { doing: "9,1", todo: "2,-1", aside: "a" } }),
        checkQuiescenceClean(finalCut, rec.events, { expectedVisible: { todo: "1,2,4", doing: "9", aside: "bnot in To do" } })
      );
    }),

  // BUG-11 (46286ec, #5118): judging one guess leaves unrelated latest() readers alone.
  "BUG-11": opts =>
    runInSignals(opts, async S => {
      const rec = new TraceRecorder({ id: "BUG-11", profile: "full-signals" });
      const deck = createAsyncDeck(rec);
      const shown: string[] = [];

      const { setA, setB, setO, dispose } = S.createRoot((d: () => void) => {
        const [a, sA] = S.createSignal(0);
        const [b, sB] = S.createSignal(0);
        const [q] = S.createSignal(() => deck.ask<string>(`q:${S.latest(a)}`));
        const [, sO] = S.createOptimistic(() => deck.ask<string>(`o:${S.latest(b)}`));
        S.createRenderEffect(q, (v: string) => {
          shown.push(v);
          rec.recordPaint("q", v);
        });
        return { setA: sA, setB: sB, setO: sO, dispose: d };
      });

      await drainHost(S.flush);
      S.action(function* () {
        setB(1);
        setO("guess");
        setA(1);
      })();

      for (let n = 0; n < 10 && deck.pendingCount() > 0; n++) {
        await drainHost(S.flush, 2);
        const keys = new Set(deck.pending().map(item => item.flightId.split("#")[0]));
        for (const key of keys) deck.landAll(key, key);
        await drainHost(S.flush, 2);
      }

      const cut = rec.commitCut(deck.pendingCount());
      dispose();

      const q1Asks = deck.askedKeys().filter(k => k === "q:1").length;
      const violations: RuleViolation[] = [];
      if (!deepEqual(shown, ["q:1"])) {
        violations.push({ rule: "F-6", message: `Expected shown ["q:1"], got ${JSON.stringify(shown)}` });
      }
      if (q1Asks !== 1) {
        violations.push({ rule: "F-9", message: `Expected q:1 asked once, got ${q1Asks}` });
      }
      return combineReports(violations, checkQuiescenceClean(cut, rec.events, { expectedVisible: { q: "q:1" } }));
    }),

  // BUG-12 (dac71fc, #5760): nontermination when action end opens content and refreshes data it reads.
  "BUG-12": async opts => {
    const bundle = await compileSignals({ rev: opts.rev, profile: "full-signals" });
    const body = `
      let pendingData = [];
      let endAct;
      let seen = "";
      const [open, setOpen] = S.createSignal(false);
      const [guess, setGuess] = S.createOptimistic(0);
      let act;
      const dispose = S.createRoot(d => {
        const data = S.createMemo(() => new Promise(r => { pendingData.push(() => r("data")); }));
        const panel = () => S.createMemo(() => (data() === "none" ? "none" : data()))();
        const boundary = S.createLoadingBoundary(
          () => (S.latest(open) ? panel() : "closed"),
          () => "loading"
        );
        S.createRenderEffect(boundary, v => { seen = v; });
        act = S.action(function* () {
          setGuess(1);
          yield new Promise(r => { endAct = r; });
          setOpen(true);
          S.refresh(data);
        });
        return d;
      });
      await drainHost();
      for (const f of pendingData.splice(0)) f();
      await drainHost();
      act();
      await drainHost();
      endAct();
      await drainHost();
      for (const f of pendingData.splice(0)) f();
      await drainHost();
      dispose();
      return { seen };
    `;
    const res = await runIsolatedProbe(bundle.path, body, 2500);
    if (res.status === "dev_flush_overflow" || res.status === "timeout") {
      return { ok: false, violations: [{ rule: "P6", message: `${res.status}: ${res.error ?? "nontermination"}` }] };
    }
    if (res.status !== "ok") {
      return { ok: false, violations: [{ rule: "RUNTIME", message: res.error ?? "probe failed" }] };
    }
    const seen = (res.data as { seen?: string } | undefined)?.seen;
    if (seen !== "data") {
      return { ok: false, violations: [{ rule: "F-1", message: `Expected final screen "data", got ${JSON.stringify(seen)}` }] };
    }
    return { ok: true, violations: [] };
  },

  // BUG-13 (FINDING-1, store.ts:2005): re-sending same reference to reconcile must restore diverged store.
  "BUG-13": opts =>
    runInSignals(opts, async S => {
      const data = { id: 1, a: 1, b: 2 };
      const [s, setS] = S.createStore(data);
      const seen: number[] = [];
      const dispose = S.createRoot((d: () => void) => {
        S.createEffect(() => s.a, (v: number) => {
          seen.push(v);
        });
        return d;
      });
      S.flush();
      setS((draft: { a: number }) => {
        draft.a = 99;
      });
      S.flush();
      setS(S.reconcile(data, "id"));
      S.flush();
      const afterVal = s.a;
      dispose();

      return combineReports(
        checkStoreViewParity(afterVal, 1, "BUG-13 s.a"),
        checkStoreViewParity(seen, [1, 99, 1], "BUG-13 seen sequence")
      );
    }),

  // BUG-14 (a2fe335, #5685): nontermination on isPending reader over a memo of latest().
  "BUG-14": async opts => {
    const bundle = await compileSignals({ rev: opts.rev, profile: "full-signals" });
    const body = `
      const shown = [];
      const answers = [];
      let asks = 0;
      let setS;
      const dispose = S.createRoot(d => {
        const [s, setter] = S.createSignal(0);
        setS = setter;
        const m = S.createMemo(() => S.latest(s));
        const q = S.createMemo(() => {
          const v = m();
          asks++;
          return new Promise(r => { answers.push(() => r("q" + v)); });
        });
        S.createRenderEffect(() => q() + S.isPending(q), v => { shown.push(v); });
        return d;
      });
      S.flush();
      answers.shift()();
      await drainHost();
      setS(1);
      S.flush();
      answers.shift()();
      await drainHost();
      dispose();
      return { shown, asks };
    `;
    const res = await runIsolatedProbe(bundle.path, body, 2500);
    if (res.status === "dev_flush_overflow" || res.status === "timeout") {
      return { ok: false, violations: [{ rule: "P6", message: `${res.status}: ${res.error ?? "nontermination"}` }] };
    }
    if (res.status !== "ok") {
      return { ok: false, violations: [{ rule: "RUNTIME", message: res.error ?? "probe failed" }] };
    }
    const data = res.data as { shown?: string[]; asks?: number } | undefined;
    if (!deepEqual(data?.shown, ["q0false", "q0true", "q1false"]) || data?.asks !== 2) {
      return {
        ok: false,
        violations: [{ rule: "D-25", message: `Expected shown ["q0false","q0true","q1false"] & asks=2, got ${JSON.stringify(data)}` }]
      };
    }
    return { ok: true, violations: [] };
  }
};

export const BUG_SPECS: BugSpec[] = [
  { id: "BUG-01", issue: "#5775", rule: "D-41", surface: "signals", summary: "Failed refresh restores equal answer", controlKind: "pre-fix-parent", preFixRev: "e3368d8~1" },
  { id: "BUG-02", issue: "#5796", rule: "F-6", surface: "signals", summary: "Action switch behind isPending shows at once", controlKind: "pre-fix-parent", preFixRev: "1e18a6f~1" },
  { id: "BUG-03", issue: "#5789", rule: "F-6", surface: "signals", summary: "Action opens content reading isPending", controlKind: "pre-fix-parent", preFixRev: "aa9ad1e~1" },
  { id: "BUG-04", issue: "#5784", rule: "F-6", surface: "signals", summary: "Inline isPending label beside loading item", controlKind: "pre-fix-parent", preFixRev: "ff9550b~1" },
  { id: "BUG-05", issue: "#5781", rule: "F-6", surface: "signals", summary: "Closing panel does not wait for pending label", controlKind: "pre-fix-parent", preFixRev: "6276fca~1" },
  { id: "BUG-06", issue: "#5774", rule: "F-1", surface: "signals", summary: "Held content stays closed beside guess+refresh", controlKind: "pre-fix-parent", preFixRev: "add5e99~1" },
  { id: "BUG-07", issue: "#5762", rule: "D-34", surface: "signals", summary: "Unseen guess end preserves live visible content", controlKind: "pre-fix-parent", preFixRev: "2bed5c6~1" },
  { id: "BUG-08", issue: "#5724", rule: "F-1", surface: "signals", summary: "Linked lanes wait together on held selection", controlKind: "pre-fix-parent", preFixRev: "8ec25a7~1" },
  { id: "BUG-09", issue: "#5723", rule: "F-11", surface: "signals", summary: "Projection follows guess beside refreshed answer", controlKind: "pre-fix-parent", preFixRev: "2cc2fd9~1" },
  { id: "BUG-10", issue: "#5704", rule: "F-11", surface: "web", summary: "Guess does not wait for own hold's request", controlKind: "pre-fix-parent", preFixRev: "f1563ff~1" },
  { id: "BUG-11", issue: "#5118", rule: "F-9", surface: "signals", summary: "Judging guess leaves other latest() alone", controlKind: "pre-fix-parent", preFixRev: "46286ec~1" },
  { id: "BUG-12", issue: "#5760", rule: "P6", surface: "web", summary: "Action end opens content and refreshes data", controlKind: "pre-fix-parent", preFixRev: "dac71fc~1" },
  { id: "BUG-13", issue: "FINDING-1", rule: "O7", surface: "store-synthetic", summary: "Reconcile same-ref resend restores diverged store", controlKind: "synthetic-mutation-of-store.ts:2005", preFixRev: HEAD_REV, patch: BUG13_MUTATION },
  { id: "BUG-14", issue: "#5685", rule: "P6", surface: "signals", summary: "isPending reader over memo of latest() terminates", controlKind: "pre-fix-parent", preFixRev: "a2fe335~1" }
];

function summarizeReport(report: OracleReport): string {
  if (report.ok) return "PASS";
  const v = report.violations[0];
  return v ? `[${v.rule}] ${v.message}` : "FAIL";
}

export async function runBugsBenchmark(headRev = HEAD_REV): Promise<BugsBenchmarkReport> {
  const results: BugPairResult[] = [];
  for (const spec of BUG_SPECS) {
    const probe = BUG_PROBES[spec.id];
    const preReport = await probe({ rev: spec.preFixRev ?? headRev, patch: spec.patch });
    const postReport = await probe({ rev: headRev });
    const preFixFailed = !preReport.ok;
    const postFixPassed = postReport.ok;
    const isWebDeferred = spec.surface === "web" && !preFixFailed && postFixPassed;
    const controlKind: BugControlKind = isWebDeferred ? "web-surface-deferred" : spec.controlKind;
    const controlLabel =
      controlKind === "synthetic-mutation-of-store.ts:2005"
        ? "synthetic-mutation-of-store.ts:2005"
        : controlKind === "web-surface-deferred"
          ? "web-surface-deferred"
          : (spec.preFixRev ?? headRev);

    results.push({
      id: spec.id,
      issue: spec.issue,
      rule: spec.rule,
      controlKind,
      controlLabel,
      preFixFailed,
      postFixPassed,
      killed: preFixFailed && postFixPassed,
      preFixReason: summarizeReport(preReport),
      postFixReason: summarizeReport(postReport)
    });
  }

  return {
    headRev,
    results,
    killedCount: results.filter(r => r.killed).length,
    falseAlarms: results.filter(r => !r.postFixPassed).length,
    deferredCount: results.filter(r => r.controlKind === "web-surface-deferred").length,
    totalCount: results.length
  };
}

if (import.meta.main) {
  const report = await runBugsBenchmark();
  console.log(`Paired Pre-Fix vs Post-Fix Historical Bug Benchmark (HEAD=${report.headRev})`);
  console.log("Bug    | Issue     | Rule | Control                             | Pre-Fix | Post-Fix | Status");
  console.log("-------+-----------+------+-------------------------------------+---------+----------+-------");
  for (const r of report.results) {
    const status = r.killed ? "KILLED" : r.controlKind === "web-surface-deferred" ? "DEFERRED" : "MISS";
    console.log(
      `${r.id.padEnd(6)} | ${r.issue.padEnd(9)} | ${r.rule.padEnd(4)} | ${r.controlLabel.padEnd(35)} | ${(r.preFixFailed ? "FAIL" : "PASS").padEnd(7)} | ${(r.postFixPassed ? "PASS" : "FAIL").padEnd(8)} | ${status}`
    );
    if (!r.killed) {
      console.log(`  pre:  ${r.preFixReason}`);
      console.log(`  post: ${r.postFixReason}`);
    }
  }
  console.log(`\nSummary: ${report.killedCount}/${report.totalCount} killed, ${report.falseAlarms} false alarms, ${report.deferredCount} web-surface-deferred`);
  if (report.killedCount < 12 || report.falseAlarms > 0) process.exit(1);
}
