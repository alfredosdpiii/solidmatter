import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ActionSpec,
  AppSpec,
  AsyncSourceSpec,
  OptimisticSpec,
  PrimitiveDomainValue,
  QuintTraceStep,
  QuintVerifyOptions,
  QuintVerifyResult,
  ScreenReadSpec,
  ScreenSpec,
  SignalSpec,
} from "./types.ts";

type QuintType = "int" | "str" | "bool";
type VarUpdates = Map<string, string>;

interface StateVarDecl {
  readonly name: string;
  readonly type: QuintType;
}

function quintTypeOf(val: PrimitiveDomainValue): QuintType {
  if (typeof val === "number") return "int";
  if (typeof val === "boolean") return "bool";
  return "str";
}

function quintLit(val: PrimitiveDomainValue): string {
  if (typeof val === "number") return String(Math.trunc(val));
  if (typeof val === "boolean") return val ? "true" : "false";
  return JSON.stringify(val);
}

function optInitial(spec: AppSpec, opt: OptimisticSpec): PrimitiveDomainValue {
  if (opt.initial !== undefined) return opt.initial;
  const base = opt.baseSignal ? spec.signals.find((s) => s.name === opt.baseSignal) : undefined;
  return base && opt.domain.includes(base.initial) ? base.initial : opt.domain[0]!;
}

function readVarName(scr: ScreenSpec, read: ScreenReadSpec): string {
  return read.mode === "isPending"
    ? `scr_${scr.name}_${read.target}_pending`
    : `scr_${scr.name}_${read.target}`;
}

function targetQuintType(spec: AppSpec, target: string): QuintType {
  const sig = spec.signals.find((s) => s.name === target);
  if (sig) return quintTypeOf(sig.initial);
  const src = spec.asyncSources.find((a) => a.name === target);
  if (src) return quintTypeOf(src.outcomes[0]!);
  const opt = (spec.optimistic ?? []).find((o) => o.name === target);
  return opt ? quintTypeOf(opt.domain[0]!) : "str";
}

function reqKeyCall(a: AsyncSourceSpec, valueExprFor: (sigName: string) => string): string {
  return `reqKey_${a.name}(${a.dependsOn.map(valueExprFor).join(", ")})`;
}

function formatActionBlock(
  name: string,
  guards: readonly string[],
  vars: readonly StateVarDecl[],
  updates: VarUpdates,
  nondets: readonly string[] = []
): string {
  const body = [
    ...guards.map((g) => `      ${g},`),
    ...vars.map((v) => `      ${v.name}' = ${updates.get(v.name) ?? v.name},`),
  ];
  return nondets.length === 0
    ? [`  action ${name} = all {`, ...body, `  }`].join("\n")
    : [`  action ${name} = {`, ...nondets, `    all {`, ...body, `    }`, `  }`].join("\n");
}

function forEachScreenRead(
  spec: AppSpec,
  fn: (scr: ScreenSpec, read: ScreenReadSpec, varName: string) => void
): void {
  for (const scr of spec.screens) {
    for (const r of scr.reads) {
      fn(scr, r, readVarName(scr, r));
    }
  }
}

function buildDomainDecls(spec: AppSpec): string[] {
  return [
    ...spec.signals.map(
      (s) =>
        `  pure val DOM_sig_${s.name}: Set[${quintTypeOf(s.initial)}] = Set(${s.domain.map(quintLit).join(", ")})`
    ),
    ...spec.asyncSources.map(
      (a) =>
        `  pure val DOM_async_${a.name}: Set[${quintTypeOf(a.outcomes[0]!)}] = Set(${a.outcomes.map(quintLit).join(", ")})`
    ),
    ...(spec.optimistic ?? []).map(
      (o) =>
        `  pure val DOM_opt_${o.name}: Set[${quintTypeOf(o.domain[0]!)}] = Set(${o.domain.map(quintLit).join(", ")})`
    ),
  ];
}

function buildSignalIndexDefs(spec: AppSpec): string[] {
  return spec.signals.map((s) => {
    const expr = s.domain
      .slice(1)
      .reduceRight(
        (acc, val, idx) => `if (v == ${quintLit(val)}) ${idx + 1} else (${acc})`,
        "0"
      );
    return `  pure def idx_${s.name}(v: ${quintTypeOf(s.initial)}): int = ${expr}`;
  });
}

function cartesianInputs(
  deps: readonly SignalSpec[]
): Array<{ reqKey: number; inputs: Record<string, PrimitiveDomainValue> }> {
  type Entry = { reqKey: number; stride: number; inputs: Record<string, PrimitiveDomainValue> };
  const expanded = deps.reduce<Entry[]>(
    (acc, dep) =>
      acc.flatMap((c) =>
        dep.domain.map((val, i) => ({
          reqKey: c.reqKey + i * c.stride,
          stride: c.stride * dep.domain.length,
          inputs: { ...c.inputs, [dep.name]: val },
        }))
      ),
    [{ reqKey: 0, stride: 1, inputs: {} }]
  );
  return expanded.map(({ reqKey, inputs }) => ({ reqKey, inputs }));
}

function buildSingleAsyncHelper(a: AsyncSourceSpec, sigByName: Map<string, SignalSpec>): string[] {
  const depSpecs = a.dependsOn.map((d) => sigByName.get(d)!);
  const params = depSpecs.map((d) => `p_${d.name}: ${quintTypeOf(d.initial)}`).join(", ");
  const keyExpr = depSpecs.reduce(
    (st, d) => {
      const term =
        st.stride === 1 ? `idx_${d.name}(p_${d.name})` : `(idx_${d.name}(p_${d.name}) * ${st.stride})`;
      return { expr: st.expr === "0" ? term : `(${st.expr} + ${term})`, stride: st.stride * d.domain.length };
    },
    { expr: "0", stride: 1 }
  ).expr;

  const outExpr = cartesianInputs(depSpecs).reduceRight((acc, combo) => {
    const val = a.compute ? a.compute(combo.inputs) : a.outcomes[combo.reqKey % a.outcomes.length]!;
    return `if (rk == ${combo.reqKey}) ${quintLit(val)} else (${acc})`;
  }, quintLit(a.outcomes[0]!));

  return [
    `  pure def reqKey_${a.name}(${params}): int = ${keyExpr}`,
    `  pure def expected_${a.name}(rk: int): ${quintTypeOf(a.outcomes[0]!)} = ${outExpr}`,
  ];
}

function collectScreenVars(spec: AppSpec): StateVarDecl[] {
  const out: StateVarDecl[] = [];
  const seen = new Set<string>();
  forEachScreenRead(spec, (_scr, r, name) => {
    if (seen.has(name)) return;
    seen.add(name);
    out.push({ name, type: r.mode === "isPending" ? "bool" : targetQuintType(spec, r.target) });
  });
  for (const scr of spec.screens) out.push({ name: `scr_${scr.name}_torn`, type: "bool" });
  return out;
}

function collectStateVars(spec: AppSpec): StateVarDecl[] {
  const base: StateVarDecl[] = [
    { name: "holdState", type: "str" },
    { name: "activeAction", type: "str" },
    { name: "verdictHolding", type: "bool" },
    { name: "lastOp", type: "str" },
  ];
  const sigVars = spec.signals.flatMap<StateVarDecl>((s) => {
    const t = quintTypeOf(s.initial);
    return [
      { name: `sig_${s.name}`, type: t },
      { name: `sig_${s.name}_staged`, type: t },
      { name: `sig_${s.name}_dirty`, type: "bool" },
    ];
  });
  const asyncVars = spec.asyncSources.flatMap<StateVarDecl>((a) => {
    const t = quintTypeOf(a.outcomes[0]!);
    return [
      { name: `async_${a.name}_answer`, type: t },
      { name: `async_${a.name}_answerReq`, type: "int" },
      { name: `async_${a.name}_error`, type: "bool" },
      { name: `async_${a.name}_flight`, type: "str" },
      { name: `async_${a.name}_flightReq`, type: "int" },
      { name: `async_${a.name}_flightVal`, type: t },
      { name: `async_${a.name}_hasStale`, type: "bool" },
      { name: `async_${a.name}_staleReq`, type: "int" },
      { name: `async_${a.name}_staleVal`, type: t },
    ];
  });
  const optVars = (spec.optimistic ?? []).flatMap<StateVarDecl>((o) => {
    const t = quintTypeOf(o.domain[0]!);
    return [
      { name: `opt_${o.name}_covered`, type: "bool" },
      { name: `opt_${o.name}_guess`, type: t },
      { name: `opt_${o.name}_base`, type: t },
    ];
  });
  return [...base, ...sigVars, ...asyncVars, ...optVars, ...collectScreenVars(spec)];
}

function initialScreenReadExpr(
  spec: AppSpec,
  initSigs: Map<string, PrimitiveDomainValue>,
  r: ScreenReadSpec
): string {
  if (r.mode === "isPending") return "false";
  if (initSigs.has(r.target)) return quintLit(initSigs.get(r.target)!);
  const src = spec.asyncSources.find((a) => a.name === r.target);
  if (src) return `expected_${src.name}(${reqKeyCall(src, (d) => quintLit(initSigs.get(d)!))})`;
  const opt = (spec.optimistic ?? []).find((o) => o.name === r.target)!;
  return quintLit(optInitial(spec, opt));
}

function buildInitAction(spec: AppSpec, vars: readonly StateVarDecl[]): string {
  const initSigs = new Map(spec.signals.map((s) => [s.name, s.initial]));
  const updates: VarUpdates = new Map([
    ["holdState", `"NoHold"`],
    ["activeAction", `"none"`],
    ["verdictHolding", "false"],
    ["lastOp", `"init"`],
  ]);
  for (const s of spec.signals) {
    const lit = quintLit(s.initial);
    updates.set(`sig_${s.name}`, lit);
    updates.set(`sig_${s.name}_staged`, lit);
    updates.set(`sig_${s.name}_dirty`, "false");
  }
  for (const a of spec.asyncSources) {
    const rk = reqKeyCall(a, (d) => quintLit(initSigs.get(d)!));
    const ans = `expected_${a.name}(${rk})`;
    updates.set(`async_${a.name}_answer`, ans);
    updates.set(`async_${a.name}_answerReq`, rk);
    updates.set(`async_${a.name}_error`, "false");
    updates.set(`async_${a.name}_flight`, `"Idle"`);
    updates.set(`async_${a.name}_flightReq`, rk);
    updates.set(`async_${a.name}_flightVal`, ans);
    updates.set(`async_${a.name}_hasStale`, "false");
    updates.set(`async_${a.name}_staleReq`, rk);
    updates.set(`async_${a.name}_staleVal`, ans);
  }
  for (const o of spec.optimistic ?? []) {
    const lit = quintLit(optInitial(spec, o));
    updates.set(`opt_${o.name}_covered`, "false");
    updates.set(`opt_${o.name}_guess`, lit);
    updates.set(`opt_${o.name}_base`, lit);
  }
  forEachScreenRead(spec, (_scr, r, vn) => {
    updates.set(vn, initialScreenReadExpr(spec, initSigs, r));
  });
  for (const scr of spec.screens) updates.set(`scr_${scr.name}_torn`, "false");
  return formatActionBlock("init", [], vars, updates);
}

function applyAsyncLaunch(
  a: AsyncSourceSpec,
  nextValExpr: (sigName: string) => string,
  updates: VarUpdates
): void {
  const rk = reqKeyCall(a, nextValExpr);
  updates.set(`async_${a.name}_flight`, `"Waiting"`);
  updates.set(`async_${a.name}_flightReq`, rk);
  updates.set(`async_${a.name}_flightVal`, `expected_${a.name}(${rk})`);
  updates.set(
    `async_${a.name}_hasStale`,
    `if (async_${a.name}_flight == "Waiting") true else async_${a.name}_hasStale`
  );
  updates.set(
    `async_${a.name}_staleReq`,
    `if (async_${a.name}_flight == "Waiting") async_${a.name}_flightReq else async_${a.name}_staleReq`
  );
  updates.set(
    `async_${a.name}_staleVal`,
    `if (async_${a.name}_flight == "Waiting") async_${a.name}_flightVal else async_${a.name}_staleVal`
  );
}

function applyPendingScreens(
  spec: AppSpec,
  pendingSources: ReadonlySet<string>,
  updates: VarUpdates,
  nextSigs: Map<string, string>,
  nextOpts: Map<string, string>
): void {
  const tornFault = Boolean(spec.quintFaults?.allowTornDisplay);
  const verdictHoldFault = Boolean(spec.quintFaults?.allowVerdictToHold);
  if (verdictHoldFault && pendingSources.size > 0) {
    updates.set("verdictHolding", "true");
  }
  forEachScreenRead(spec, (scr, r, vn) => {
    if (r.mode === "isPending" && pendingSources.has(r.target)) {
      if (!verdictHoldFault) updates.set(vn, "true");
    } else if (r.mode === "latest" && nextSigs.has(r.target)) {
      updates.set(vn, nextSigs.get(r.target)!);
    } else if (r.mode === "optimistic" && nextOpts.has(r.target)) {
      updates.set(vn, nextOpts.get(r.target)!);
    } else if (r.mode === "plain" && tornFault && nextSigs.has(r.target)) {
      updates.set(vn, nextSigs.get(r.target)!);
      updates.set(`scr_${scr.name}_torn`, "true");
    }
  });
}

function applySyncScreenUpdates(
  spec: AppSpec,
  updates: VarUpdates,
  nextSigs: ReadonlyMap<string, string>,
  nextOpts: ReadonlyMap<string, string>
): void {
  const derivedOptExprs = new Map<string, string>();
  for (const o of spec.optimistic ?? []) {
    if (!nextOpts.has(o.name) && o.baseSignal && nextSigs.has(o.baseSignal)) {
      const baseExpr = nextSigs.get(o.baseSignal)!;
      updates.set(`opt_${o.name}_base`, baseExpr);
      derivedOptExprs.set(
        o.name,
        `if (opt_${o.name}_covered) opt_${o.name}_guess else ${baseExpr}`
      );
    }
  }
  forEachScreenRead(spec, (_scr, r, vn) => {
    if (r.mode === "isPending") return;
    if (nextSigs.has(r.target)) {
      updates.set(vn, nextSigs.get(r.target)!);
    } else if (nextOpts.has(r.target)) {
      updates.set(vn, nextOpts.get(r.target)!);
    } else if (derivedOptExprs.has(r.target)) {
      updates.set(vn, derivedOptExprs.get(r.target)!);
    }
  });
}

function buildDirectSignalSyncUpdates(spec: AppSpec, s: SignalSpec): VarUpdates {
  const updates: VarUpdates = new Map([
    ["lastOp", `"write_${s.name}"`],
    [`sig_${s.name}`, "nextVal"],
    [`sig_${s.name}_staged`, "nextVal"],
    [`sig_${s.name}_dirty`, "false"],
  ]);
  applySyncScreenUpdates(spec, updates, new Map([[s.name, "nextVal"]]), new Map());
  return updates;
}

function buildDirectSignalAsyncUpdates(
  spec: AppSpec,
  s: SignalSpec,
  deps: readonly AsyncSourceSpec[]
): VarUpdates {
  const torn = Boolean(spec.quintFaults?.allowTornDisplay);
  const updates: VarUpdates = new Map([
    ["lastOp", `"write_${s.name}"`],
    [`sig_${s.name}_staged`, "nextVal"],
    [`sig_${s.name}_dirty`, torn ? "false" : "true"],
    ["holdState", torn ? "holdState" : `"ActionHeld"`],
  ]);
  if (torn) updates.set(`sig_${s.name}`, "nextVal");
  for (const a of deps) {
    applyAsyncLaunch(a, (d) => (d === s.name ? "nextVal" : `sig_${d}_staged`), updates);
  }
  applyPendingScreens(
    spec,
    new Set(deps.map((a) => a.name)),
    updates,
    new Map([[s.name, "nextVal"]]),
    new Map()
  );
  return updates;
}

function buildDirectSignalAction(
  spec: AppSpec,
  s: SignalSpec,
  vars: readonly StateVarDecl[]
): string {
  const deps = spec.asyncSources.filter((a) => a.dependsOn.includes(s.name));
  const guard =
    deps.length > 0
      ? `holdState == "NoHold" or holdState == "ActionHeld"`
      : `holdState == "NoHold"`;
  const updates =
    deps.length > 0
      ? buildDirectSignalAsyncUpdates(spec, s, deps)
      : buildDirectSignalSyncUpdates(spec, s);
  return formatActionBlock(
    `write_${s.name}`,
    [guard, `nextVal != sig_${s.name}_staged`],
    vars,
    updates,
    [`    nondet nextVal = oneOf(DOM_sig_${s.name})`]
  );
}

function collectActionNondets(act: ActionSpec): {
  nondets: string[];
  nextSigs: Map<string, string>;
  nextOpts: Map<string, string>;
} {
  const nondets: string[] = [];
  const nextSigs = new Map<string, string>();
  const nextOpts = new Map<string, string>();
  for (const w of act.writes) {
    const isAny = w.value === undefined || w.value === "any";
    if (isAny) nondets.push(`    nondet w_${w.target} = oneOf(DOM_sig_${w.target})`);
    nextSigs.set(w.target, isAny ? `w_${w.target}` : quintLit(w.value!));
  }
  for (const ow of act.optimisticWrites ?? []) {
    const isAny = ow.value === undefined || ow.value === "any";
    if (isAny) nondets.push(`    nondet ow_${ow.target} = oneOf(DOM_opt_${ow.target})`);
    nextOpts.set(ow.target, isAny ? `ow_${ow.target}` : quintLit(ow.value!));
  }
  return { nondets, nextSigs, nextOpts };
}

function buildActionStart(
  spec: AppSpec,
  act: ActionSpec,
  vars: readonly StateVarDecl[]
): string {
  const { nondets, nextSigs, nextOpts } = collectActionNondets(act);
  const updates: VarUpdates = new Map([["lastOp", `"start_${act.name}"`]]);
  const triggered = spec.asyncSources.filter(
    (a) => a.dependsOn.some((d) => nextSigs.has(d)) || (act.refreshes ?? []).includes(a.name)
  );
  const holds = Boolean(act.yields) || triggered.length > 0;
  const torn = Boolean(spec.quintFaults?.allowTornDisplay);

  for (const [target, expr] of nextOpts) {
    updates.set(`opt_${target}_covered`, holds ? "true" : "false");
    updates.set(`opt_${target}_guess`, expr);
    if (!holds) updates.set(`opt_${target}_base`, expr);
  }
  for (const [sigName, expr] of nextSigs) {
    updates.set(`sig_${sigName}_staged`, expr);
    updates.set(`sig_${sigName}_dirty`, holds ? "true" : "false");
    if (!holds || torn) updates.set(`sig_${sigName}`, expr);
  }
  for (const a of triggered) applyAsyncLaunch(a, (d) => nextSigs.get(d) ?? `sig_${d}_staged`, updates);
  if (act.yields) {
    updates.set("holdState", `"ActionOpen"`);
    updates.set("activeAction", `"${act.name}"`);
  } else if (triggered.length > 0) {
    updates.set("holdState", `"ActionHeld"`);
    updates.set("activeAction", `"none"`);
  }

  if (holds) {
    applyPendingScreens(spec, new Set(triggered.map((a) => a.name)), updates, nextSigs, nextOpts);
  } else {
    applySyncScreenUpdates(spec, updates, nextSigs, nextOpts);
  }
  return formatActionBlock(`start_${act.name}`, [`holdState == "NoHold"`], vars, updates, nondets);
}

function commitScreenReadExpr(spec: AppSpec, r: ScreenReadSpec, updates: VarUpdates): string {
  if (r.mode === "isPending") return "false";
  if (spec.signals.some((s) => s.name === r.target)) return `sig_${r.target}_staged`;
  if (spec.asyncSources.some((a) => a.name === r.target)) {
    return `if (async_${r.target}_flight == "Ready") async_${r.target}_flightVal else async_${r.target}_answer`;
  }
  return updates.get(`opt_${r.target}_base`) ?? `opt_${r.target}_base`;
}

function buildCommitUpdates(
  spec: AppSpec,
  opName: string,
  optBaseFromGuess: boolean
): VarUpdates {
  const updates: VarUpdates = new Map([
    ["holdState", `"NoHold"`],
    ["activeAction", `"none"`],
    ["lastOp", `"${opName}"`],
  ]);
  for (const s of spec.signals) {
    updates.set(`sig_${s.name}`, `sig_${s.name}_staged`);
    updates.set(`sig_${s.name}_dirty`, "false");
  }
  for (const a of spec.asyncSources) {
    updates.set(
      `async_${a.name}_answer`,
      `if (async_${a.name}_flight == "Ready") async_${a.name}_flightVal else async_${a.name}_answer`
    );
    updates.set(
      `async_${a.name}_answerReq`,
      `if (async_${a.name}_flight == "Ready") async_${a.name}_flightReq else async_${a.name}_answerReq`
    );
    updates.set(
      `async_${a.name}_error`,
      `if (async_${a.name}_flight == "Ready") false else async_${a.name}_error`
    );
    updates.set(`async_${a.name}_flight`, `"Idle"`);
  }
  for (const o of spec.optimistic ?? []) {
    const nextBase = o.baseSignal
      ? `sig_${o.baseSignal}_staged`
      : optBaseFromGuess
        ? `if (opt_${o.name}_covered) opt_${o.name}_guess else opt_${o.name}_base`
        : `opt_${o.name}_base`;
    updates.set(`opt_${o.name}_base`, nextBase);
    updates.set(`opt_${o.name}_covered`, "false");
  }
  forEachScreenRead(spec, (_scr, r, vn) => updates.set(vn, commitScreenReadExpr(spec, r, updates)));
  for (const scr of spec.screens) updates.set(`scr_${scr.name}_torn`, "false");
  return updates;
}

function buildFailUpdates(spec: AppSpec, actName: string): VarUpdates {
  const leak = Boolean(spec.quintFaults?.leakOptimisticOnReject);
  const updates: VarUpdates = new Map([
    ["holdState", `"NoHold"`],
    ["activeAction", `"none"`],
    ["lastOp", `"fail_${actName}"`],
  ]);
  for (const s of spec.signals) {
    updates.set(`sig_${s.name}_staged`, `sig_${s.name}`);
    updates.set(`sig_${s.name}_dirty`, "false");
  }
  for (const a of spec.asyncSources) updates.set(`async_${a.name}_flight`, `"Idle"`);
  if (!leak) {
    for (const o of spec.optimistic ?? []) updates.set(`opt_${o.name}_covered`, "false");
  }
  forEachScreenRead(spec, (_scr, r, vn) => {
    if (r.mode === "isPending") updates.set(vn, "false");
    else if (r.mode === "optimistic") {
      updates.set(vn, leak ? `opt_${r.target}_guess` : `opt_${r.target}_base`);
    }
  });
  return updates;
}

function buildActionResumeAndFail(
  spec: AppSpec,
  act: ActionSpec,
  vars: readonly StateVarDecl[]
): { names: string[]; defs: string[] } {
  if (!act.yields) return { names: [], defs: [] };
  const names: string[] = [];
  const defs: string[] = [];
  const openGuards = [`holdState == "ActionOpen"`, `activeAction == "${act.name}"`];
  const noWait =
    spec.asyncSources.length === 0
      ? "true"
      : spec.asyncSources.map((a) => `async_${a.name}_flight != "Waiting"`).join(" and ");

  names.push(`resume_${act.name}_commit`);
  defs.push(
    formatActionBlock(
      `resume_${act.name}_commit`,
      [...openGuards, noWait],
      vars,
      buildCommitUpdates(spec, `resume_${act.name}_commit`, true)
    )
  );

  if (spec.asyncSources.length > 0) {
    const anyWait = spec.asyncSources.map((a) => `async_${a.name}_flight == "Waiting"`).join(" or ");
    names.push(`resume_${act.name}_hold`);
    defs.push(
      formatActionBlock(
        `resume_${act.name}_hold`,
        [...openGuards, anyWait],
        vars,
        new Map([
          ["holdState", `"ActionHeld"`],
          ["activeAction", `"none"`],
          ["lastOp", `"resume_${act.name}_hold"`],
        ])
      )
    );
  }

  names.push(`fail_${act.name}`);
  defs.push(
    formatActionBlock(`fail_${act.name}`, openGuards, vars, buildFailUpdates(spec, act.name))
  );
  return { names, defs };
}

function buildStaleAsyncUpdates(spec: AppSpec, a: AsyncSourceSpec): VarUpdates {
  const updates: VarUpdates = new Map([
    [`async_${a.name}_hasStale`, "false"],
    ["lastOp", `"resolve_stale_${a.name}"`],
  ]);
  if (!spec.quintFaults?.allowStaleAsyncOverwrite) return updates;
  updates.set(`async_${a.name}_answer`, `async_${a.name}_staleVal`);
  updates.set(`async_${a.name}_answerReq`, `async_${a.name}_staleReq`);
  updates.set(`async_${a.name}_error`, "false");
  const rkCommitted = reqKeyCall(a, (d) => `sig_${d}`);
  forEachScreenRead(spec, (scr, r, vn) => {
    if (r.target === a.name && r.mode !== "isPending") {
      updates.set(vn, `async_${a.name}_staleVal`);
      updates.set(`scr_${scr.name}_torn`, `(async_${a.name}_staleReq != ${rkCommitted})`);
    }
  });
  return updates;
}

function buildAsyncActions(
  spec: AppSpec,
  a: AsyncSourceSpec,
  vars: readonly StateVarDecl[]
): { names: string[]; defs: string[] } {
  const names: string[] = [`resolve_${a.name}`];
  const defs: string[] = [
    formatActionBlock(
      `resolve_${a.name}`,
      [`async_${a.name}_flight == "Waiting"`],
      vars,
      new Map([
        [`async_${a.name}_flight`, `"Ready"`],
        ["lastOp", `"resolve_${a.name}"`],
      ])
    ),
  ];

  if (a.canFail) {
    names.push(`reject_${a.name}`);
    defs.push(
      formatActionBlock(
        `reject_${a.name}`,
        [`async_${a.name}_flight == "Waiting"`],
        vars,
        new Map([
          [`async_${a.name}_flight`, `"Failed"`],
          [`async_${a.name}_error`, "true"],
          ["lastOp", `"reject_${a.name}"`],
        ])
      )
    );
  }

  names.push(`resolve_stale_${a.name}`);
  defs.push(
    formatActionBlock(
      `resolve_stale_${a.name}`,
      [`async_${a.name}_hasStale`],
      vars,
      buildStaleAsyncUpdates(spec, a)
    )
  );

  const refUpdates: VarUpdates = new Map([
    ["holdState", `"ActionHeld"`],
    ["lastOp", `"refresh_${a.name}"`],
  ]);
  applyAsyncLaunch(a, (d) => `sig_${d}`, refUpdates);
  applyPendingScreens(spec, new Set([a.name]), refUpdates, new Map(), new Map());
  names.push(`refresh_${a.name}`);
  defs.push(formatActionBlock(`refresh_${a.name}`, [`holdState == "NoHold"`], vars, refUpdates));

  return { names, defs };
}

function buildInvariants(spec: AppSpec): string[] {
  const screenClean = spec.screens.map((scr) => `not(scr_${scr.name}_torn)`);
  const asyncMatch = spec.asyncSources.map((a) => {
    const rk = reqKeyCall(a, (d) => `sig_${d}`);
    return `((holdState == "NoHold" and not(async_${a.name}_error)) implies (async_${a.name}_answerReq == ${rk}))`;
  });
  const tornClauses = [...screenClean, ...asyncMatch];
  const quietClauses = [
    `activeAction == "none"`,
    ...spec.signals.map((s) => `not(sig_${s.name}_dirty)`),
    ...(spec.optimistic ?? []).map((o) => `not(opt_${o.name}_covered)`),
  ];

  const userInvs = spec.invariants
    .filter((inv) => Boolean(inv.quintExpr))
    .map((inv) => ({ name: `Inv_User_${inv.name}`, expr: inv.quintExpr! }));

  const allNames = [
    "Inv_NoTornScreen",
    "Inv_VerdictNeverHolds",
    "Inv_QuiescenceClean",
    ...userInvs.map((u) => u.name),
  ];

  const asyncNames = new Set(spec.asyncSources.map((a) => a.name));
  const verdictClauses: string[] = ["not(verdictHolding)"];
  forEachScreenRead(spec, (_scr, r, vn) => {
    if (r.mode === "isPending" && asyncNames.has(r.target)) {
      verdictClauses.push(`((async_${r.target}_flight == "Waiting") implies ${vn})`);
    }
  });

  return [
    `  val Inv_NoTornScreen = ${tornClauses.length > 0 ? tornClauses.join(" and ") : "true"}`,
    `  val Inv_VerdictNeverHolds = ${verdictClauses.join(" and ")}`,
    `  val Inv_QuiescenceClean = ((holdState == "NoHold") implies (${quietClauses.join(" and ")}))`,
    ...userInvs.map((u) => `  val ${u.name} = (${u.expr})`),
    `  val AllInvariants = ${allNames.join(" and ")}`,
  ];
}

export function generateQuintModel(spec: AppSpec): string {
  const vars = collectStateVars(spec);
  const sigByName = new Map(spec.signals.map((s) => [s.name, s]));
  const stepNames: string[] = [];
  const actionDefs: string[] = [];

  for (const s of spec.signals) {
    stepNames.push(`write_${s.name}`);
    actionDefs.push(buildDirectSignalAction(spec, s, vars));
  }
  for (const act of spec.actions) {
    stepNames.push(`start_${act.name}`);
    actionDefs.push(buildActionStart(spec, act, vars));
    const rf = buildActionResumeAndFail(spec, act, vars);
    stepNames.push(...rf.names);
    actionDefs.push(...rf.defs);
  }
  for (const a of spec.asyncSources) {
    const built = buildAsyncActions(spec, a, vars);
    stepNames.push(...built.names);
    actionDefs.push(...built.defs);
  }

  const noWait =
    spec.asyncSources.length === 0
      ? "true"
      : spec.asyncSources.map((a) => `async_${a.name}_flight != "Waiting"`).join(" and ");
  stepNames.push("land_commit", "stutter", ...(spec.quintFaults?.extraActions ?? []));
  actionDefs.push(
    formatActionBlock(
      "land_commit",
      [`holdState == "ActionHeld"`, noWait],
      vars,
      buildCommitUpdates(spec, "land_commit", false)
    ),
    formatActionBlock("stutter", [], vars, new Map([["lastOp", `"stutter"`]]))
  );

  return [
    `module ${spec.name} {`,
    ...buildDomainDecls(spec),
    "",
    ...buildSignalIndexDefs(spec),
    ...spec.asyncSources.flatMap((a) => buildSingleAsyncHelper(a, sigByName)),
    "",
    ...vars.map((v) => `  var ${v.name}: ${v.type}`),
    "",
    buildInitAction(spec, vars),
    "",
    ...actionDefs.flatMap((d) => [d, ""]),
    `  action step = any {`,
    ...stepNames.map((n) => `    ${n},`),
    `  }`,
    "",
    ...buildInvariants(spec),
    `}`,
    "",
  ].join("\n");
}

function decodeItfValue(val: unknown): unknown {
  if (val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(decodeItfValue);
  const rec = val as Record<string, unknown>;
  if (typeof rec["#bigint"] === "string") return Number(rec["#bigint"]);
  if (Array.isArray(rec["#set"])) return rec["#set"].map(decodeItfValue);
  return Object.fromEntries(
    Object.entries(rec)
      .filter(([k]) => k !== "#meta")
      .map(([k, v]) => [k, decodeItfValue(v)])
  );
}

export function parseItfCounterexample(itfJson: string): QuintTraceStep[] {
  const parsed = JSON.parse(itfJson) as { states?: Array<Record<string, unknown>> };
  return (parsed.states ?? []).map((raw, idx) => {
    const meta = raw["#meta"] as { index?: number } | undefined;
    const state = Object.fromEntries(
      Object.entries(raw)
        .filter(([k]) => k !== "#meta")
        .map(([k, v]) => [k, decodeItfValue(v)])
    );
    return { index: meta?.index ?? idx, state };
  });
}

async function runSubprocess(
  cmd: readonly string[],
  cwd: string,
  timeoutMs: number
): Promise<{ exitCode: number; output: string }> {
  const proc = Bun.spawn([...cmd], { cwd, stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  const output = [stdout, stderr].filter(Boolean).join("\n");
  return timedOut
    ? { exitCode: 124, output: `${output}\nTimed out after ${timeoutMs}ms` }
    : { exitCode, output };
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 8822;
      srv.close(() => resolvePort(port));
    });
  });
}

let cachedDefaultQuintCommand: readonly string[] | null = null;

export function resolveDefaultQuintCommand(): string[] {
  const envCmd = process.env.SOLIDMATTER_QUINT_CMD?.trim();
  if (envCmd) return envCmd.split(/\s+/);
  if (cachedDefaultQuintCommand) return [...cachedDefaultQuintCommand];

  const probe = Bun.spawnSync(["quint", "--version"], { stdout: "pipe", stderr: "pipe" });
  if (probe.exitCode === 0) {
    cachedDefaultQuintCommand = ["quint"];
    return ["quint"];
  }

  const stderr = probe.stderr.toString();
  const match = stderr.match(/quint is provided by:\s*([^\s,]+)/);
  if (match?.[1]) {
    const miseProbe = Bun.spawnSync(["mise", "exec", match[1], "--", "quint", "--version"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (miseProbe.exitCode === 0) {
      cachedDefaultQuintCommand = ["mise", "exec", match[1], "--", "quint"];
      return [...cachedDefaultQuintCommand];
    }
  }

  cachedDefaultQuintCommand = ["quint"];
  return ["quint"];
}

export async function verifyAppWithQuint(
  spec: AppSpec,
  opts: QuintVerifyOptions = {}
): Promise<QuintVerifyResult> {
  const startedAt = performance.now();
  const maxSteps = opts.maxSteps ?? 10;
  const invariant = opts.invariant ?? "AllInvariants";
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const quintCmd = opts.quintCommand ?? resolveDefaultQuintCommand();

  const dir = mkdtempSync(join(tmpdir(), `solidmatter-quint-${spec.name}-`));
  const modelPath = join(dir, `${spec.name}.qnt`);
  const itfPath = join(dir, `${spec.name}.cex.itf.json`);
  writeFileSync(modelPath, generateQuintModel(spec), "utf8");

  try {
    const tc = await runSubprocess([...quintCmd, "typecheck", modelPath], dir, timeoutMs);
    if (tc.exitCode !== 0) {
      return {
        ok: false,
        status: "ERROR",
        invariant,
        maxSteps,
        elapsedMs: Math.round(performance.now() - startedAt),
        modelPath,
        counterexample: [],
        rawOutput: tc.output,
        error: `Quint typecheck failed (exit ${tc.exitCode})`,
      };
    }

    const port = await allocateFreePort();
    const ver = await runSubprocess(
      [
        ...quintCmd,
        "verify",
        `--server-endpoint=localhost:${port}`,
        `--max-steps=${maxSteps}`,
        `--invariant=${invariant}`,
        `--out-itf=${itfPath}`,
        modelPath,
      ],
      dir,
      timeoutMs
    );

    const elapsedMs = Math.round(performance.now() - startedAt);
    if (ver.exitCode === 0) {
      return {
        ok: true,
        status: "PASS",
        invariant,
        maxSteps,
        elapsedMs,
        modelPath,
        counterexample: [],
        rawOutput: ver.output,
      };
    }

    const isViolation =
      ver.output.includes("[violation]") || ver.output.includes("found a counterexample");
    const counterexample = existsSync(itfPath)
      ? parseItfCounterexample(readFileSync(itfPath, "utf8"))
      : [];

    return {
      ok: false,
      status: isViolation ? "VIOLATION" : "ERROR",
      invariant,
      maxSteps,
      elapsedMs,
      modelPath,
      counterexample,
      rawOutput: ver.output,
      error: isViolation ? undefined : `Quint verify failed (exit ${ver.exitCode})`,
    };
  } finally {
    if (!opts.keepTempFiles) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
