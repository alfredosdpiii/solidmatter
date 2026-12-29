import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import type {
  AuditHazard,
  AuditHazardId,
  AuditReport,
  PrimitiveUsage,
} from "./types.ts";

const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "build", "coverage", ".next"]);
const SOURCE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx"]);

const CALL_PRIMITIVES = [
  "createSignal",
  "createMemo",
  "createAsync",
  "createResource",
  "createStore",
  "createOptimistic",
  "createOptimisticStore",
  "createProjection",
  "createEffect",
  "createRenderEffect",
  "createTrackedEffect",
  "action",
  "latest",
  "isPending",
  "refresh",
  "reconcile",
  "createLoadingBoundary",
  "createErrorBoundary",
] as const;

const GETTER_PRIMITIVES = new Set([
  "createSignal",
  "createMemo",
  "createOptimistic",
  "createAsync",
  "createResource",
]);

const STORE_PRIMITIVES = new Set(["createStore", "createOptimisticStore", "createProjection"]);

function collectSourceFiles(rootDir: string): string[] {
  const rootStat = statSync(rootDir);
  if (rootStat.isFile()) return [rootDir];
  const results: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (SKIP_DIRS.has(entry)) continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (SOURCE_EXTS.has(extname(entry))) results.push(full);
    }
  };
  walk(rootDir);
  return results.sort();
}

/** Replaces comments and string literals with spaces while preserving offsets and newlines 1:1. */
function maskCommentsAndStrings(src: string): string {
  return src.replace(
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g,
    (match) => match.replace(/[^\n]/g, " ")
  );
}

function lineNumberAt(src: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < src.length; i++) {
    if (src[i] === "\n") line += 1;
  }
  return line;
}

function lineSnippet(lines: readonly string[], lineNum: number): string {
  return (lines[lineNum - 1] ?? "").trim();
}

function extractBalanced(src: string, openIdx: number, openCh: string, closeCh: string): {
  body: string;
  endIdx: number;
} | null {
  if (src[openIdx] !== openCh) return null;
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === openCh) depth += 1;
    else if (src[i] === closeCh) {
      depth -= 1;
      if (depth === 0) return { body: src.slice(openIdx + 1, i), endIdx: i };
    }
  }
  return null;
}

interface FileBindings {
  readonly getters: Set<string>;
  readonly setters: Set<string>;
  readonly stores: Set<string>;
  readonly asyncNames: Set<string>;
}

function extractBindingNames(lineText: string): { variableName?: string; setterName?: string } {
  const tuple = lineText.match(
    /\b(?:const|let|var)\s*\[\s*([A-Za-z_$][\w$]*)\s*(?:,\s*([A-Za-z_$][\w$]*))?\s*\]\s*=/
  );
  if (tuple) return { variableName: tuple[1], setterName: tuple[2] };
  const single = lineText.match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/);
  return single ? { variableName: single[1] } : {};
}

function recordBinding(
  bindings: FileBindings,
  primitive: string,
  variableName?: string,
  setterName?: string
): void {
  if (setterName) bindings.setters.add(setterName);
  if (!variableName) return;
  if (STORE_PRIMITIVES.has(primitive)) bindings.stores.add(variableName);
  else if (GETTER_PRIMITIVES.has(primitive)) bindings.getters.add(variableName);
  if (primitive === "createAsync" || primitive === "createResource") {
    bindings.asyncNames.add(variableName);
  }
}

function extractFilePrimitives(
  relFile: string,
  raw: string,
  masked: string,
  lines: readonly string[]
): { primitives: PrimitiveUsage[]; bindings: FileBindings } {
  const primitives: PrimitiveUsage[] = [];
  const bindings: FileBindings = {
    getters: new Set(),
    setters: new Set(),
    stores: new Set(),
    asyncNames: new Set(),
  };

  const primPattern = new RegExp(`\\b(${CALL_PRIMITIVES.join("|")})\\s*(?:<[^>()]*>)?\\s*\\(`, "g");
  for (const m of masked.matchAll(primPattern)) {
    const primitive = m[1]!;
    const line = lineNumberAt(raw, m.index ?? 0);
    const snippet = lineSnippet(lines, line);
    const { variableName, setterName } = extractBindingNames(snippet);
    primitives.push({ primitive, file: relFile, line, variableName, setterName, snippet });
    recordBinding(bindings, primitive, variableName, setterName);
  }

  for (const m of masked.matchAll(/<(Loading|Errored)\b/g)) {
    const line = lineNumberAt(raw, m.index ?? 0);
    primitives.push({ primitive: `<${m[1]!}>`, file: relFile, line, snippet: lineSnippet(lines, line) });
  }

  return { primitives, bindings };
}

function hasReactiveReadInCode(code: string, bindings: FileBindings): boolean {
  if (/\b(?:latest|isPending|createMemo|createAsync|createResource)\s*\(/.test(code)) return true;
  if ([...bindings.getters].some((g) => new RegExp(`\\b${g}\\s*\\(`).test(code))) return true;
  return [...bindings.stores].some((st) => new RegExp(`\\b${st}\\.[A-Za-z_$]`).test(code));
}

function detectD42TryCatchHazards(
  relFile: string,
  raw: string,
  masked: string,
  lines: readonly string[],
  bindings: FileBindings
): AuditHazard[] {
  const hazards: AuditHazard[] = [];
  for (const m of masked.matchAll(/\btry\s*\{/g)) {
    const openIdx = (m.index ?? 0) + m[0].length - 1;
    const block = extractBalanced(masked, openIdx, "{", "}");
    if (!block) continue;
    if (!masked.slice(block.endIdx + 1).trimStart().startsWith("catch")) continue;
    if (!hasReactiveReadInCode(block.body, bindings)) continue;
    const line = lineNumberAt(raw, m.index ?? 0);
    hazards.push({
      id: "HAZARD-D42",
      ruleRef: "D-42 / M4 (F-12)",
      severity: "error",
      file: relFile,
      line,
      message: "try/catch wraps reactive or async reads; try/catch is not a reactive error channel in Solid 2.0.",
      suggestion: "Remove local try/catch around reactive reads and handle failures with <Errored> or createErrorBoundary().",
      snippet: lineSnippet(lines, line),
    });
  }
  return hazards;
}

function stripCalls(code: string, fnNames: readonly string[]): string {
  let out = code;
  const re = new RegExp(`\\b(?:${fnNames.join("|")})\\s*\\(`, "g");
  for (let pass = 0; pass < 8; pass++) {
    const match = re.exec(out);
    re.lastIndex = 0;
    if (!match) break;
    const blk = extractBalanced(out, match.index + match[0].length - 1, "(", ")");
    if (!blk) break;
    out = out.slice(0, match.index) + " ".repeat(blk.endIdx - match.index + 1) + out.slice(blk.endIdx + 1);
  }
  return out;
}

function detectD25MixedReadHazards(
  relFile: string,
  raw: string,
  masked: string,
  lines: readonly string[],
  bindings: FileBindings
): AuditHazard[] {
  const hazards: AuditHazard[] = [];
  for (const m of masked.matchAll(/\b(createEffect|createRenderEffect|createMemo)\s*(?:<[^>()]*>)?\s*\(/g)) {
    const call = extractBalanced(masked, (m.index ?? 0) + m[0].length - 1, "(", ")");
    if (!call || !/\b(?:latest|isPending)\s*\(/.test(call.body)) continue;
    if (!hasReactiveReadInCode(stripCalls(call.body, ["latest", "isPending"]), bindings)) continue;
    const line = lineNumberAt(raw, m.index ?? 0);
    hazards.push({
      id: "HAZARD-D25",
      ruleRef: "D-25 / M1 (F-6)",
      severity: "warning",
      file: relFile,
      line,
      message: `${m[1]} mixes latest()/isPending() with plain reactive reads in the same computation (seat-posture divergence risk).`,
      suggestion: "Separate ahead/verdict reads (latest/isPending) into their own effect or memo away from plain held reads.",
      snippet: lineSnippet(lines, line),
    });
  }
  return hazards;
}

function findUnguardedSetter(body: string, setters: ReadonlySet<string>): string | null {
  if (/\buntrack\s*\(/.test(body) || /\bif\s*\(/.test(body)) return null;
  const known = [...setters].find((s) => new RegExp(`\\b${s}\\s*\\(`).test(body));
  if (known) return known;
  const generic = body.match(/\b(set[A-Z][A-Za-z0-9_$]*)\s*\(/);
  return generic ? generic[1]! : null;
}

function detectEffectWriteHazards(
  relFile: string,
  raw: string,
  masked: string,
  lines: readonly string[],
  bindings: FileBindings
): AuditHazard[] {
  const hazards: AuditHazard[] = [];
  for (const m of masked.matchAll(/\b(createEffect|createRenderEffect)\s*(?:<[^>()]*>)?\s*\(/g)) {
    const call = extractBalanced(masked, (m.index ?? 0) + m[0].length - 1, "(", ")");
    if (!call) continue;
    const setter = findUnguardedSetter(call.body, bindings.setters);
    if (!setter) continue;
    const line = lineNumberAt(raw, m.index ?? 0);
    hazards.push({
      id: "HAZARD-EFFECT-WRITE",
      ruleRef: "BUG-14 (flush-loop / owned-scope write)",
      severity: "error",
      file: relFile,
      line,
      message: `${m[1]} calls setter "${setter}()" without a guard, risking a flush loop or owned-scope write failure.`,
      suggestion: "Derive state with createMemo/createProjection instead of writing signals inside effects, or move writes into action().",
      snippet: lineSnippet(lines, line),
    });
  }
  return hazards;
}

function isFreshReconcileArg(arg: string): boolean {
  const trimmed = arg.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return true;
  return /^(?:structuredClone|JSON\.parse|Object\.assign|clone)\s*\(/.test(trimmed);
}

function detectReconcileRawHazards(
  relFile: string,
  raw: string,
  masked: string,
  lines: readonly string[],
  bindings: FileBindings
): AuditHazard[] {
  const hazards: AuditHazard[] = [];
  for (const m of masked.matchAll(/\breconcile\s*\(/g)) {
    const call = extractBalanced(masked, (m.index ?? 0) + m[0].length - 1, "(", ")");
    const firstArg = call?.body.split(",")[0]?.trim() ?? "";
    if (!firstArg || isFreshReconcileArg(firstArg)) continue;
    const rootIdent = firstArg.split(/[.[]/)[0] ?? "";
    const looksMutable =
      bindings.stores.has(rootIdent) ||
      /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(firstArg);
    if (!looksMutable) continue;
    const line = lineNumberAt(raw, m.index ?? 0);
    hazards.push({
      id: "HAZARD-RECONCILE-RAW",
      ruleRef: "FINDING-1 (current-view identity soundness)",
      severity: "warning",
      file: relFile,
      line,
      message: `reconcile(${firstArg}) receives a potentially reused/mutated reference rather than a fresh snapshot.`,
      suggestion: "Pass a fresh immutable payload or structuredClone(source) into reconcile() so proxy identity and rollback stay sound.",
      snippet: lineSnippet(lines, line),
    });
  }
  return hazards;
}

const BOUNDARY_RE = /<(?:Loading|Errored)\b|\b(?:createLoadingBoundary|createErrorBoundary)\s*\(/;
const GROUP_CLOSE: Record<string, string> = { "(": ")", "[": "]" };

interface TextSpan {
  readonly start: number;
  readonly end: number;
}

function skipWhitespace(src: string, idx: number): number {
  let pos = idx;
  while (pos < src.length && /\s/.test(src[pos]!)) pos += 1;
  return pos;
}

function advanceBalanced(src: string, idx: number, openCh: string, closeCh: string): number {
  const grp = extractBalanced(src, idx, openCh, closeCh);
  return grp ? grp.endIdx + 1 : -1;
}

function skipReturnType(masked: string, colonIdx: number): number {
  let pos = colonIdx + 1;
  while (pos >= 0 && pos < masked.length) {
    const ch = masked[pos]!;
    if (ch === ";") return -1;
    const closeCh = GROUP_CLOSE[ch];
    if (closeCh) {
      pos = advanceBalanced(masked, pos, ch, closeCh);
    } else if (ch === "{") {
      const end = advanceBalanced(masked, pos, "{", "}");
      if (end < 0) return -1;
      const after = skipWhitespace(masked, end);
      if (!"{|&[".includes(masked[after] ?? "")) return pos;
      pos = after;
    } else {
      pos += 1;
    }
  }
  return -1;
}

function findFunctionBodyStart(masked: string, fnKeywordEnd: number): number {
  let pos = skipWhitespace(masked, fnKeywordEnd);
  if (masked[pos] === "*") pos = skipWhitespace(masked, pos + 1);
  while (pos < masked.length && /[A-Za-z0-9_$]/.test(masked[pos]!)) pos += 1;
  pos = skipWhitespace(masked, pos);
  if (masked[pos] === "<") {
    pos = advanceBalanced(masked, pos, "<", ">");
    if (pos < 0) return -1;
    pos = skipWhitespace(masked, pos);
  }
  if (masked[pos] !== "(") return -1;
  pos = advanceBalanced(masked, pos, "(", ")");
  if (pos < 0) return -1;
  pos = skipWhitespace(masked, pos);
  if (masked[pos] === "{") return pos;
  return masked[pos] === ":" ? skipReturnType(masked, pos) : -1;
}

function pushScopeAt(masked: string, openIdx: number, seen: Set<number>, scopes: TextSpan[]): void {
  if (openIdx < 0 || seen.has(openIdx)) return;
  const block = extractBalanced(masked, openIdx, "{", "}");
  if (!block) return;
  seen.add(openIdx);
  scopes.push({ start: openIdx, end: block.endIdx });
}

function findFunctionScopes(masked: string): TextSpan[] {
  const scopes: TextSpan[] = [];
  const seen = new Set<number>();
  for (const m of masked.matchAll(/=>\s*\{/g)) {
    pushScopeAt(masked, (m.index ?? 0) + m[0].length - 1, seen, scopes);
  }
  for (const m of masked.matchAll(/\bfunction\b/g)) {
    pushScopeAt(masked, findFunctionBodyStart(masked, (m.index ?? 0) + m[0].length), seen, scopes);
  }
  return scopes;
}

function hasBoundaryInScope(
  masked: string,
  maskedLines: readonly string[],
  scopes: readonly TextSpan[],
  matchIdx: number,
  line: number
): boolean {
  const enclosing = scopes.filter((s) => s.start < matchIdx && matchIdx < s.end);
  if (enclosing.length > 0) {
    const outer = enclosing.reduce((best, cur) =>
      cur.end - cur.start > best.end - best.start ? cur : best
    );
    const prefix = masked
      .slice(Math.max(0, outer.start - 48), outer.start)
      .replace(/\s+$/, "")
      .replace(/\([^()]*\)\s*=>\s*$/, "");
    if (/\b(?:createLoadingBoundary|createErrorBoundary)\s*\($/.test(prefix)) return true;
    return BOUNDARY_RE.test(masked.slice(outer.start, outer.end + 1));
  }
  const from = Math.max(0, line - 1 - 40);
  const to = Math.min(maskedLines.length, line + 40);
  return BOUNDARY_RE.test(maskedLines.slice(from, to).join("\n"));
}

function detectUnboundedAsyncHazards(
  relFile: string,
  raw: string,
  masked: string,
  lines: readonly string[],
  _bindings: FileBindings
): AuditHazard[] {
  const hazards: AuditHazard[] = [];
  const scopes = findFunctionScopes(masked);
  const maskedLines = masked.split(/\r?\n/);
  const asyncRe =
    /\b(?:createAsync|createResource)\s*\(|\b(?:createMemo|createStore)\s*(?:<[^>()]*>)?\s*\(\s*async\b/g;
  for (const m of masked.matchAll(asyncRe)) {
    const matchIdx = m.index ?? 0;
    const line = lineNumberAt(raw, matchIdx);
    if (hasBoundaryInScope(masked, maskedLines, scopes, matchIdx, line)) continue;
    hazards.push({
      id: "HAZARD-UNBOUNDED-ASYNC",
      ruleRef: "F-3 / F-4 (loading & error boundaries)",
      severity: "warning",
      file: relFile,
      line,
      message:
        "Async computation declared without a nearby <Loading>/createLoadingBoundary or <Errored>/createErrorBoundary.",
      suggestion: "Wrap async display subtrees in <Loading> and <Errored> boundaries so waits and errors stay scoped.",
      snippet: lineSnippet(lines, line),
    });
  }
  return hazards;
}

function auditSingleFile(rootDir: string, absFile: string): {
  primitives: PrimitiveUsage[];
  hazards: AuditHazard[];
} {
  const relFile = relative(rootDir, absFile) || absFile;
  const raw = readFileSync(absFile, "utf8");
  const masked = maskCommentsAndStrings(raw);
  const lines = raw.split(/\r?\n/);
  const { primitives, bindings } = extractFilePrimitives(relFile, raw, masked, lines);
  const hazards = [
    ...detectD42TryCatchHazards(relFile, raw, masked, lines, bindings),
    ...detectD25MixedReadHazards(relFile, raw, masked, lines, bindings),
    ...detectEffectWriteHazards(relFile, raw, masked, lines, bindings),
    ...detectReconcileRawHazards(relFile, raw, masked, lines, bindings),
    ...detectUnboundedAsyncHazards(relFile, raw, masked, lines, bindings),
  ];
  return { primitives, hazards };
}

export function auditSolidProject(dir: string): AuditReport {
  const absRoot = resolve(dir);
  const files = collectSourceFiles(absRoot);
  const primitives: PrimitiveUsage[] = [];
  const hazards: AuditHazard[] = [];

  for (const file of files) {
    const res = auditSingleFile(absRoot, file);
    primitives.push(...res.primitives);
    hazards.push(...res.hazards);
  }

  const byHazard: Record<AuditHazardId, number> = {
    "HAZARD-D42": 0,
    "HAZARD-D25": 0,
    "HAZARD-EFFECT-WRITE": 0,
    "HAZARD-RECONCILE-RAW": 0,
    "HAZARD-UNBOUNDED-ASYNC": 0,
  };
  for (const h of hazards) byHazard[h.id] += 1;

  return {
    rootDir: absRoot,
    filesScanned: files.length,
    primitives,
    hazards,
    summary: {
      totalPrimitives: primitives.length,
      totalHazards: hazards.length,
      byHazard,
    },
  };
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

export function scaffoldSpecFromAudit(report: AuditReport, specName = "AuditedSolidApp"): string {
  const safeName = sanitizeIdent(specName, "AuditedSolidApp");
  const sigNames = uniqueVarNames(report.primitives, (p) => p.primitive === "createSignal", "sig");
  const asyncNames = uniqueVarNames(
    report.primitives,
    (p) =>
      p.primitive === "createAsync" ||
      p.primitive === "createResource" ||
      (p.primitive === "createMemo" && /\basync\b/.test(p.snippet)),
    "resource"
  );
  const optNames = uniqueVarNames(
    report.primitives,
    (p) => p.primitive === "createOptimistic" || p.primitive === "createOptimisticStore",
    "optimistic"
  );
  const actionNames = uniqueVarNames(report.primitives, (p) => p.primitive === "action", "runAction");

  const signals = sigNames.length > 0 ? sigNames : ["selected"];
  const primary = signals[0]!;
  const sigDecls = signals
    .map((s) => `    { name: ${JSON.stringify(s)}, domain: [1, 2, 3], initial: 1 },`)
    .join("\n");
  const asyncDecls = asyncNames
    .map(
      (a) =>
        `    { name: ${JSON.stringify(a)}, dependsOn: [${JSON.stringify(primary)}], outcomes: ["v1", "v2", "v3"], compute: (i) => \`v\${i.${primary}}\` },`
    )
    .join("\n");
  const optDecls = optNames
    .map((o) => `    { name: ${JSON.stringify(o)}, domain: ["idle", "pending"], initial: "idle" },`)
    .join("\n");
  const actDecls = (actionNames.length > 0 ? actionNames : ["updateState"])
    .map(
      (a) =>
        `    { name: ${JSON.stringify(a)}, writes: [{ target: ${JSON.stringify(primary)}, value: "any" }], yields: true },`
    )
    .join("\n");
  const screenReads = [
    `{ target: ${JSON.stringify(primary)}, mode: "plain" }`,
    ...asyncNames.map((a) => `{ target: ${JSON.stringify(a)}, mode: "plain" }`),
    ...optNames.map((o) => `{ target: ${JSON.stringify(o)}, mode: "optimistic" }`),
  ].join(", ");

  return [
    `import { defineAppSpec } from "solidmatter";`,
    ``,
    `// Scaffolded from ${report.filesScanned} file(s) (${report.summary.totalPrimitives} primitives, ${report.summary.totalHazards} hazards).`,
    `export const ${safeName}Spec = defineAppSpec({`,
    `  name: ${JSON.stringify(safeName)},`,
    `  signals: [`,
    sigDecls,
    `  ],`,
    `  asyncSources: [`,
    asyncDecls,
    `  ],`,
    ...(optNames.length > 0 ? [`  optimistic: [`, optDecls, `  ],`] : []),
    `  actions: [`,
    actDecls,
    `  ],`,
    `  screens: [`,
    `    { name: "main", reads: [${screenReads}], holdAware: true },`,
    `  ],`,
    `  invariants: [`,
    `    {`,
    `      name: "QuiescentScreenMatchesSignals",`,
    `      description: "At quiescence, displayed screen values match committed signals.",`,
    `      checkRuntime: (ctx) => !ctx.quiescent || ctx.screens.main?.${primary} === ctx.signals.${primary},`,
    `      quintExpr: \`holdState == "NoHold" implies scr_main_${primary} == sig_${primary}\`,`,
    `    },`,
    `  ],`,
    `  mount(signals, controls) {`,
    `    const [${primary}, set_${primary}] = signals.createSignal(1);`,
    `    const dispose = signals.createRoot((d) => {`,
    `      signals.createRenderEffect(() => ${primary}(), (v) => controls.recordPaint("main", { ${primary}: v }));`,
    `      return d;`,
    `    });`,
    `    return {`,
    `      writeSignal: (n, v) => { if (n === ${JSON.stringify(primary)}) set_${primary}(Number(v)); },`,
    `      readSignals: () => ({ ${primary}: ${primary}() }),`,
    `      readScreens: () => ({ main: { ${primary}: ${primary}() } }),`,
    `      dispose,`,
    `    };`,
    `  },`,
    `});`,
    ``,
  ].join("\n");
}
