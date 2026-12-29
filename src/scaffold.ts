import type { AuditReport, PrimitiveUsage, ScaffoldOptions } from "./types.ts";

interface ScaffoldPlan {
  readonly safeName: string;
  readonly importFrom: string;
  readonly primary: string;
  readonly signals: readonly string[];
  readonly asyncNames: readonly string[];
  readonly optNames: readonly string[];
  readonly actionNames: readonly string[];
  readonly truncationNote: string;
}

interface ScaffoldDecls {
  readonly sigDecls: string;
  readonly asyncDecls: string;
  readonly optDecls: string;
  readonly actDecls: string;
  readonly screenReads: string;
}

function sanitizeIdent(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, "");
  return /^[A-Za-z]/.test(cleaned) ? cleaned : fallback;
}

function uniqueVarNames(
  primitives: readonly PrimitiveUsage[],
  predicate: (p: PrimitiveUsage) => boolean,
  fallback: string
): string[] {
  return [
    ...new Set(
      primitives
        .filter((p) => Boolean(p.variableName) && predicate(p))
        .map((p) => sanitizeIdent(p.variableName!, fallback))
    ),
  ];
}

function claimUniqueNames(
  rawNames: readonly string[],
  limit: number,
  suffix: string,
  used: Set<string>
): string[] {
  const claimed: string[] = [];
  for (const base of rawNames) {
    if (claimed.length >= limit) break;
    let candidate = base;
    if (used.has(candidate)) {
      candidate = `${base}${suffix}`;
      let n = 2;
      while (used.has(candidate)) {
        candidate = `${base}${suffix}${n}`;
        n += 1;
      }
    }
    used.add(candidate);
    claimed.push(candidate);
  }
  return claimed;
}

function formatTruncationNote(counts: readonly { label: string; shown: number; total: number }[]): string {
  const truncated = counts.filter((c) => c.total > c.shown);
  if (truncated.length === 0) return "";
  const parts = truncated.map((c) => `${c.shown}/${c.total} ${c.label}`);
  return `// Capped for Quint/Apalache tractability: showing ${parts.join(", ")}.`;
}

function planScaffold(report: AuditReport, specName: string, options: ScaffoldOptions): ScaffoldPlan {
  const rawSignals = uniqueVarNames(report.primitives, (p) => p.primitive === "createSignal", "sig");
  const rawAsync = uniqueVarNames(
    report.primitives,
    (p) =>
      p.primitive === "createAsync" ||
      p.primitive === "createResource" ||
      (p.primitive === "createMemo" && /\basync\b/.test(p.snippet)),
    "resource"
  );
  const rawOpt = uniqueVarNames(
    report.primitives,
    (p) => p.primitive === "createOptimistic" || p.primitive === "createOptimisticStore",
    "optimistic"
  );
  const rawActions = uniqueVarNames(report.primitives, (p) => p.primitive === "action", "runAction");

  const used = new Set<string>();
  const signals = claimUniqueNames(
    rawSignals.length > 0 ? rawSignals : ["selected"],
    options.maxSignals ?? 4,
    "Signal",
    used
  );
  const asyncNames = claimUniqueNames(rawAsync, options.maxAsyncSources ?? 2, "Async", used);
  const optNames = claimUniqueNames(rawOpt, options.maxOptimistic ?? 2, "Opt", used);
  const actionNames = claimUniqueNames(
    rawActions.length > 0 ? rawActions : ["updateState"],
    options.maxActions ?? 3,
    "Action",
    used
  );

  return {
    safeName: sanitizeIdent(specName, "AuditedSolidApp"),
    importFrom: options.importFrom ?? "solidmatter",
    primary: signals[0]!,
    signals,
    asyncNames,
    optNames,
    actionNames,
    truncationNote: formatTruncationNote([
      { label: "signals", shown: signals.length, total: rawSignals.length },
      { label: "async sources", shown: asyncNames.length, total: rawAsync.length },
      { label: "optimistic slots", shown: optNames.length, total: rawOpt.length },
      { label: "actions", shown: actionNames.length, total: rawActions.length },
    ]),
  };
}

function formatScaffoldDecls(plan: ScaffoldPlan): ScaffoldDecls {
  const { primary } = plan;
  return {
    sigDecls: plan.signals
      .map((s) => `    { name: ${JSON.stringify(s)}, domain: [1, 2, 3], initial: 1 },`)
      .join("\n"),
    asyncDecls: plan.asyncNames
      .map(
        (a) =>
          `    { name: ${JSON.stringify(a)}, dependsOn: [${JSON.stringify(primary)}], outcomes: ["v1", "v2", "v3"], compute: (i) => \`v\${i.${primary}}\` },`
      )
      .join("\n"),
    optDecls: plan.optNames
      .map((o) => `    { name: ${JSON.stringify(o)}, domain: ["idle", "pending"], initial: "idle" },`)
      .join("\n"),
    actDecls: plan.actionNames
      .map(
        (a) =>
          `    { name: ${JSON.stringify(a)}, writes: [{ target: ${JSON.stringify(primary)}, value: "any" }], yields: true },`
      )
      .join("\n"),
    screenReads: [
      `{ target: ${JSON.stringify(primary)}, mode: "plain" }`,
      ...plan.asyncNames.map((a) => `{ target: ${JSON.stringify(a)}, mode: "plain" }`),
      ...plan.optNames.map((o) => `{ target: ${JSON.stringify(o)}, mode: "optimistic" }`),
    ].join(", "),
  };
}

function buildMountStateLines(plan: ScaffoldPlan): string[] {
  const initEntries = [
    `${plan.primary}: 1`,
    ...plan.asyncNames.map((a) => `${a}: "v1"`),
    ...plan.optNames.map((o) => `${o}: "idle"`),
  ].join(", ");
  return [
    ...plan.signals.map((s) => `    const [${s}, set_${s}] = signals.createSignal(1);`),
    ...plan.optNames.map(
      (o) =>
        `    const [${o}, set_${o}] = signals.createOptimistic ? signals.createOptimistic("idle") : signals.createSignal("idle");`
    ),
    `    let lastMain: Record<string, unknown> = { ${initEntries} };`,
    ...plan.asyncNames.map((a) => `    let async_${a}!: () => string;`),
  ];
}

function buildMountRootLines(plan: ScaffoldPlan): string[] {
  const snapEntries = [
    `${plan.primary}: ${plan.primary}()`,
    ...plan.asyncNames.map((a) => `${a}: async_${a}()`),
    ...plan.optNames.map((o) => `${o}: ${o}()`),
  ].join(", ");
  return [
    `    const dispose = signals.createRoot((d) => {`,
    ...plan.asyncNames.map(
      (a) =>
        `      async_${a} = signals.createMemo(async () => { const v = ${plan.primary}(); return controls.deferAsync(${JSON.stringify(a)}, { ${plan.primary}: v }, \`v\${v}\`); });`
    ),
    `      signals.createRenderEffect(() => ({ ${snapEntries} }), (snap) => { lastMain = snap; controls.recordPaint("main", snap); });`,
    `      return d;`,
    `    });`,
  ];
}

function buildMountActionLines(plan: ScaffoldPlan): string[] {
  const { primary } = plan;
  const branches = plan.actionNames.flatMap((act) => [
    `      if (actionName === ${JSON.stringify(act)}) {`,
    `        const run = signals.action`,
    `          ? signals.action(function* () { set_${primary}(next); yield controls.yieldAction(${JSON.stringify(act)}); })`,
    `          : async () => { set_${primary}(next); await controls.yieldAction(${JSON.stringify(act)}); };`,
    `        return run();`,
    `      }`,
  ]);
  return [
    `    const runActionByName = (actionName: string, args?: Record<string, unknown>) => {`,
    `      const next = Number(args?.${primary} ?? 1);`,
    ...branches,
    `    };`,
  ];
}

function buildMountReturnLines(plan: ScaffoldPlan): string[] {
  const writeBranches = plan.signals
    .map((s) => `if (n === ${JSON.stringify(s)}) set_${s}(Number(v));`)
    .join(" else ");
  const readSigEntries = plan.signals
    .map((s) => `${s}: signals.latest ? signals.latest(() => ${s}()) : ${s}()`)
    .join(", ");
  const asyncLines =
    plan.asyncNames.length > 0
      ? [
          `      refreshSource: (n) => { ${plan.asyncNames
            .map((a) => `if (n === ${JSON.stringify(a)} && signals.refresh) return signals.refresh(async_${a});`)
            .join(" else ")} },`,
        ]
      : [];
  const optLines =
    plan.optNames.length > 0
      ? [
          `      writeOptimistic: (n, v) => { ${plan.optNames
            .map((o) => `if (n === ${JSON.stringify(o)}) set_${o}(String(v));`)
            .join(" else ")} },`,
          `      readOptimistic: () => ({ ${plan.optNames.map((o) => `${o}: ${o}()`).join(", ")} }),`,
        ]
      : [];
  return [
    `    return {`,
    `      writeSignal: (n, v) => { ${writeBranches} },`,
    `      readSignals: () => ({ ${readSigEntries} }),`,
    `      runAction: runActionByName,`,
    ...asyncLines,
    ...optLines,
    `      readScreens: () => ({ main: { ...lastMain } }),`,
    `      dispose,`,
    `    };`,
  ];
}

function buildScaffoldMountLines(plan: ScaffoldPlan): string[] {
  return [
    `  mount(signals, controls) {`,
    ...buildMountStateLines(plan),
    ...buildMountRootLines(plan),
    ...buildMountActionLines(plan),
    ...buildMountReturnLines(plan),
    `  },`,
  ];
}

export function scaffoldSpecFromAudit(
  report: AuditReport,
  specName = "AuditedSolidApp",
  options: ScaffoldOptions = {}
): string {
  const plan = planScaffold(report, specName, options);
  const decls = formatScaffoldDecls(plan);
  const { primary } = plan;

  return [
    `import { defineAppSpec } from ${JSON.stringify(plan.importFrom)};`,
    ``,
    `// Scaffolded from ${report.filesScanned} file(s) (${report.summary.totalPrimitives} primitives, ${report.summary.totalHazards} hazards).`,
    ...(plan.truncationNote ? [plan.truncationNote] : []),
    `export const ${plan.safeName}Spec = defineAppSpec({`,
    `  name: ${JSON.stringify(plan.safeName)},`,
    `  signals: [`,
    decls.sigDecls,
    `  ],`,
    `  asyncSources: [`,
    ...(decls.asyncDecls ? [decls.asyncDecls] : []),
    `  ],`,
    ...(plan.optNames.length > 0 ? [`  optimistic: [`, decls.optDecls, `  ],`] : []),
    `  actions: [`,
    decls.actDecls,
    `  ],`,
    `  screens: [`,
    `    { name: "main", reads: [${decls.screenReads}], holdAware: true },`,
    `  ],`,
    `  invariants: [`,
    `    {`,
    `      name: "QuiescentScreenMatchesSignals",`,
    `      description: "At quiescence, displayed screen values match committed signals.",`,
    `      checkRuntime: (ctx) => !ctx.quiescent || ctx.screens.main?.${primary} === ctx.signals.${primary},`,
    `      quintExpr: \`holdState == "NoHold" implies scr_main_${primary} == sig_${primary}\`,`,
    `    },`,
    `  ],`,
    ...buildScaffoldMountLines(plan),
    `});`,
    ``,
  ].join("\n");
}
