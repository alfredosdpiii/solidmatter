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
const JSX_EXTS = new Set([".tsx", ".jsx"]);
const SOLID_PKG_RE = /^(?:solid-js(?:\/.*)?|@solidjs\/.*|solid-start(?:\/.*)?)$/;

const UNAMBIGUOUS_PRIMITIVES = [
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
  "createLoadingBoundary",
  "createErrorBoundary",
] as const;

const AMBIGUOUS_PRIMITIVES = [
  "action",
  "latest",
  "isPending",
  "refresh",
  "reconcile",
] as const;

const UNAMBIGUOUS_SET = new Set<string>(UNAMBIGUOUS_PRIMITIVES);
const CALL_PRIMITIVES = [...UNAMBIGUOUS_PRIMITIVES, ...AMBIGUOUS_PRIMITIVES] as const;
const CALL_PRIM_RE = new RegExp(`\\b(${CALL_PRIMITIVES.join("|")})\\s*(?:<[^>()]*>)?\\s*\\(`, "g");

const GETTER_PRIMITIVES = new Set([
  "createSignal",
  "createMemo",
  "createOptimistic",
  "createAsync",
  "createResource",
]);

const STORE_PRIMITIVES = new Set(["createStore", "createOptimisticStore", "createProjection"]);
const ASYNC_PRIMITIVES = new Set(["createAsync", "createResource"]);
const BOUNDARY_RE =
  /<(?:Loading|Errored|Suspense|ErrorBoundary)\b|\b(?:createLoadingBoundary|createErrorBoundary)\s*\(/;
const JSX_OR_BOUNDARY_RE =
  /<\/[A-Za-z][A-Za-z0-9_.-]*>|\b(?:createLoadingBoundary|createErrorBoundary)\s*\(/;
const GROUP_CLOSE: Record<string, string> = { "(": ")", "[": "]" };
const EXPR_STOP_CHARS = new Set([")", "}", "]", ";", ","]);
const STORE_ALIAS_RE =
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*)*[ \t]*(?=[;\r\n,)]|$)(?!\s*(?:\(|\??\.))/g;

interface SolidImportInfo {
  readonly hasSolidImport: boolean;
  readonly importedSolidNames: Set<string>;
  readonly solidNamespaces: Set<string>;
  readonly nonSolidImportedNames: Set<string>;
}

interface FileBindings {
  readonly getters: Set<string>;
  readonly setters: Set<string>;
  readonly stores: Set<string>;
  readonly storeAliases: Set<string>;
  readonly asyncNames: Set<string>;
}

interface TextSpan {
  readonly start: number;
  readonly end: number;
}

interface FileSource {
  readonly absFile: string;
  readonly relFile: string;
  readonly raw: string;
  readonly masked: string;
  readonly lines: readonly string[];
}

interface FileContext extends FileSource {
  readonly bindings: FileBindings;
}

interface BindingNames {
  readonly variableName?: string;
  readonly setterName?: string;
}

interface MatchedCall {
  readonly openParen: number;
  readonly body: string;
  readonly endIdx: number;
}

interface EffectWriteFinding {
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly suggestion: string;
}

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

/** Replaces comments with spaces while preserving string literals so ES import specifiers stay intact. */
function maskCommentsOnly(src: string): string {
  return src.replace(
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g,
    (match) => (match.startsWith("//") || match.startsWith("/*") ? match.replace(/[^\n]/g, " ") : match)
  );
}

function addNamedImports(clause: string, target: Set<string>): void {
  const namedMatch = clause.match(/\{([\s\S]*?)\}/);
  if (!namedMatch?.[1]) return;
  for (const part of namedMatch[1].split(",")) {
    const trimmed = part.trim();
    if (!trimmed || trimmed.startsWith("type ")) continue;
    const spec = trimmed.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
    if (spec) target.add(spec[2] ?? spec[1]!);
  }
}

function addImportedBindings(clause: string, target: Set<string>): void {
  addNamedImports(clause, target);
  const nsMatch = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
  if (nsMatch?.[1]) target.add(nsMatch[1]);
  const defaultPart = clause.replace(/\{[\s\S]*?\}/g, "").replace(/\*\s+as\s+[A-Za-z_$][\w$]*/g, "").trim();
  const defMatch = defaultPart.match(/^([A-Za-z_$][\w$]*)/);
  if (defMatch?.[1]) target.add(defMatch[1]);
}

function parseSolidImports(raw: string): SolidImportInfo {
  const noComments = maskCommentsOnly(raw);
  let hasSolidImport = false;
  const importedSolidNames = new Set<string>();
  const solidNamespaces = new Set<string>();
  const nonSolidImportedNames = new Set<string>();

  const importRe = /\bimport\s+(type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']/g;
  for (const m of noComments.matchAll(importRe)) {
    if (m[1]) continue;
    const pkg = m[3] ?? "";
    const clause = m[2] ?? "";
    if (SOLID_PKG_RE.test(pkg)) {
      hasSolidImport = true;
      const nsMatch = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
      if (nsMatch?.[1]) solidNamespaces.add(nsMatch[1]);
      addNamedImports(clause, importedSolidNames);
    } else if (pkg && !pkg.startsWith(".") && !pkg.startsWith("/")) {
      addImportedBindings(clause, nonSolidImportedNames);
    }
  }
  return { hasSolidImport, importedSolidNames, solidNamespaces, nonSolidImportedNames };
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

function extractMatchedCall(src: string, match: RegExpMatchArray): MatchedCall | null {
  const openParen = (match.index ?? 0) + match[0].indexOf("(");
  const balanced = extractBalanced(src, openParen, "(", ")");
  return balanced ? { openParen, body: balanced.body, endIdx: balanced.endIdx } : null;
}

function stepBracketDepth(ch: string, depth: number): number {
  if (ch === "(" || ch === "{" || ch === "[") return depth + 1;
  if (ch === ")" || ch === "}" || ch === "]") return depth - 1;
  return depth;
}

function splitTopLevelArgs(body: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === "," && depth === 0) {
      args.push(body.slice(start, i));
      start = i + 1;
    } else {
      depth = stepBracketDepth(ch, depth);
    }
  }
  const tail = body.slice(start);
  if (tail.trim().length > 0 || args.length > 0) args.push(tail);
  return args;
}

function hasTopLevelArrow(code: string): boolean {
  let depth = 0;
  for (let i = 0; i < code.length - 1; i++) {
    const ch = code[i]!;
    if (ch === "=" && code[i + 1] === ">" && depth === 0) return true;
    depth = stepBracketDepth(ch, depth);
  }
  return false;
}

function isCallbackArg(arg: string | undefined): boolean {
  const trimmed = arg?.trim() ?? "";
  if (!trimmed || trimmed.startsWith("{")) return false;
  return /^(?:async\b|function\b)/.test(trimmed) || hasTopLevelArrow(trimmed);
}

function callbackParamCount(arg: string): number {
  const trimmed = arg.trim().replace(/^async\s+/, "");
  const open = trimmed.startsWith("function")
    ? trimmed.indexOf("(")
    : trimmed.startsWith("(")
      ? 0
      : -1;
  if (open >= 0) {
    const params = extractBalanced(trimmed, open, "(", ")");
    if (!params) return 0;
    return params.body.trim() ? splitTopLevelArgs(params.body).length : 0;
  }
  return /^[A-Za-z_$][\w$]*\s*=>/.test(trimmed) ? 1 : 0;
}

function extractBindingNames(lineText: string): BindingNames {
  const tuple = lineText.match(
    /\b(?:const|let|var)\s*\[\s*([A-Za-z_$][\w$]*)?\s*(?:,\s*([A-Za-z_$][\w$]*))?\s*\]\s*=/
  );
  if (tuple) return { variableName: tuple[1], setterName: tuple[2] };
  const single = lineText.match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/);
  return single ? { variableName: single[1] } : {};
}

function recordPrimitiveBinding(bindings: FileBindings, primitive: string, names: BindingNames): void {
  if (names.setterName) bindings.setters.add(names.setterName);
  const name = names.variableName;
  if (!name) return;
  if (STORE_PRIMITIVES.has(primitive)) {
    bindings.stores.add(name);
    bindings.storeAliases.add(name);
  } else if (GETTER_PRIMITIVES.has(primitive)) {
    bindings.getters.add(name);
  }
  if (ASYNC_PRIMITIVES.has(primitive)) bindings.asyncNames.add(name);
}

function propagateStoreAliases(masked: string, bindings: FileBindings): void {
  if (bindings.storeAliases.size === 0) return;
  const matches = [...masked.matchAll(STORE_ALIAS_RE)];
  for (const m of matches) {
    if (bindings.storeAliases.has(m[2]!)) bindings.storeAliases.add(m[1]!);
  }
  for (const m of matches) {
    if (bindings.storeAliases.has(m[2]!)) bindings.storeAliases.add(m[1]!);
  }
}

function isPropertyAccessAt(src: string, matchIdx: number): { isProp: boolean; receiver?: string } {
  const before = src.slice(Math.max(0, matchIdx - 64), matchIdx);
  const prop = before.match(/(?:([A-Za-z_$][\w$]*)\s*)?\??\.\s*$/);
  return prop ? { isProp: true, receiver: prop[1] } : { isProp: false };
}

function isAcceptedPrimitiveCall(
  masked: string,
  match: RegExpMatchArray,
  imports: SolidImportInfo
): boolean {
  const idx = match.index ?? 0;
  const before = masked.slice(Math.max(0, idx - 32), idx);
  if (/\b(?:function|class|interface|type)\s*\*?\s*$/.test(before)) return false;

  const prop = isPropertyAccessAt(masked, idx);
  const viaNs = prop.isProp && Boolean(prop.receiver && imports.solidNamespaces.has(prop.receiver));
  if (prop.isProp && !viaNs) return false;
  const name = match[1]!;
  if (!viaNs && imports.nonSolidImportedNames.has(name) && !imports.importedSolidNames.has(name)) {
    return false;
  }
  if (UNAMBIGUOUS_SET.has(name)) return true;
  return imports.hasSolidImport && (imports.importedSolidNames.has(name) || viaNs);
}

function extractFilePrimitives(
  src: FileSource,
  imports: SolidImportInfo
): { primitives: PrimitiveUsage[]; bindings: FileBindings; hasUnambiguous: boolean } {
  const primitives: PrimitiveUsage[] = [];
  const bindings: FileBindings = {
    getters: new Set(),
    setters: new Set(),
    stores: new Set(),
    storeAliases: new Set(),
    asyncNames: new Set(),
  };
  let hasUnambiguous = false;

  for (const m of src.masked.matchAll(CALL_PRIM_RE)) {
    if (!isAcceptedPrimitiveCall(src.masked, m, imports)) continue;
    const primitive = m[1]!;
    if (UNAMBIGUOUS_SET.has(primitive)) hasUnambiguous = true;

    const line = lineNumberAt(src.raw, m.index ?? 0);
    const snippet = lineSnippet(src.lines, line);
    const names = extractBindingNames(snippet);
    primitives.push({ primitive, file: src.relFile, line, ...names, snippet });
    recordPrimitiveBinding(bindings, primitive, names);
  }

  if (imports.hasSolidImport || hasUnambiguous) {
    for (const m of src.masked.matchAll(/<(Loading|Errored)\b/g)) {
      const line = lineNumberAt(src.raw, m.index ?? 0);
      primitives.push({ primitive: `<${m[1]!}>`, file: src.relFile, line, snippet: lineSnippet(src.lines, line) });
    }
  }

  propagateStoreAliases(src.masked, bindings);
  return { primitives, bindings, hasUnambiguous };
}

function hasReactiveReadInCode(code: string, bindings: FileBindings): boolean {
  if (/\b(?:latest|isPending|createMemo|createAsync|createResource)\s*\(/.test(code)) return true;
  for (const g of bindings.getters) {
    if (new RegExp(`\\b${g}\\s*\\(`).test(code)) return true;
  }
  for (const st of bindings.stores) {
    if (new RegExp(`\\b${st}\\.[A-Za-z_$]`).test(code)) return true;
  }
  return false;
}

function skipArrowReturnType(code: string, colonIdx: number): number {
  let pos = colonIdx + 1;
  while (pos >= 0 && pos < code.length) {
    const ch = code[pos]!;
    if (ch === ";") return -1;
    if (ch === "=" && code[pos + 1] === ">") return pos;
    const closeCh = GROUP_CLOSE[ch] ?? (ch === "{" ? "}" : ch === "<" ? ">" : undefined);
    pos = closeCh ? advanceBalanced(code, pos, ch, closeCh) : pos + 1;
  }
  return -1;
}

function skipParenArrowParams(code: string, openParen: number): number {
  const afterParams = advanceBalanced(code, openParen, "(", ")");
  if (afterParams < 0) return -1;
  const pos = skipWhitespace(code, afterParams);
  return code[pos] === ":" ? skipArrowReturnType(code, pos) : pos;
}

function skipOptionalGenerics(code: string, pos: number): number {
  if (code[pos] !== "<") return pos;
  const next = advanceBalanced(code, pos, "<", ">");
  return next < 0 ? -1 : skipWhitespace(code, next);
}

function findAsyncArrowBody(code: string, arrowPos: number): number {
  if (arrowPos < 0 || !code.startsWith("=>", arrowPos)) return -1;
  const bodyStart = skipWhitespace(code, arrowPos + 2);
  return code[bodyStart] === "{" ? bodyStart : -1;
}

function findAsyncBodyBrace(code: string, start: number): number {
  const afterAsync = skipWhitespace(code, start + 5);
  if (/^function\b/.test(code.slice(afterAsync))) return findFunctionBodyStart(code, afterAsync + 8);
  const pos = skipOptionalGenerics(code, afterAsync);
  if (pos < 0) return -1;
  if (code[pos] === "(") return findAsyncArrowBody(code, skipParenArrowParams(code, pos));
  const ident = code.slice(pos).match(/^[A-Za-z_$][\w$]*/);
  if (!ident) return -1;
  const afterIdent = skipWhitespace(code, pos + ident[0].length);
  if (code[afterIdent] === "(" || code[afterIdent] === "<") {
    return findFunctionBodyStart(code, start + 5);
  }
  return findAsyncArrowBody(code, afterIdent);
}

function isInsideNestedAsyncScope(code: string, offset: number): boolean {
  for (const m of code.matchAll(/\basync\b/g)) {
    const start = m.index ?? 0;
    if (start >= offset) break;
    const openBrace = findAsyncBodyBrace(code, start);
    if (openBrace < 0 || openBrace >= offset) continue;
    const blk = extractBalanced(code, openBrace, "{", "}");
    if (blk && offset < blk.endIdx) return true;
  }
  return false;
}

function scanTryCatchHazardsInSlice(
  ctx: FileContext,
  slice: string,
  sliceBase: number,
  seenLines: Set<number>
): AuditHazard[] {
  const hazards: AuditHazard[] = [];
  for (const m of slice.matchAll(/\btry\s*\{/g)) {
    const relIdx = m.index ?? 0;
    if (isInsideNestedAsyncScope(slice, relIdx)) continue;
    const block = extractBalanced(slice, relIdx + m[0].length - 1, "{", "}");
    if (!block || !slice.slice(block.endIdx + 1).trimStart().startsWith("catch")) continue;
    if (!hasReactiveReadInCode(block.body, ctx.bindings)) continue;

    const line = lineNumberAt(ctx.raw, sliceBase + relIdx);
    if (seenLines.has(line)) continue;
    seenLines.add(line);
    hazards.push({
      id: "HAZARD-D42",
      ruleRef: "D-42 / M4 (F-12)",
      severity: "error",
      file: ctx.relFile,
      line,
      message: "try/catch wraps reactive or async reads; try/catch is not a reactive error channel in Solid 2.0.",
      suggestion: "Remove local try/catch around reactive reads and handle failures with <Errored> or createErrorBoundary().",
      snippet: lineSnippet(ctx.lines, line),
    });
  }
  return hazards;
}

function detectD42TryCatchHazards(ctx: FileContext): AuditHazard[] {
  const hazards: AuditHazard[] = [];
  const seenLines = new Set<number>();
  const compRe =
    /\b(createMemo|createEffect|createRenderEffect|createTrackedEffect|createProjection)\s*(?:<[^>()]*>)?\s*\(/g;

  for (const comp of ctx.masked.matchAll(compRe)) {
    const call = extractMatchedCall(ctx.masked, comp);
    if (!call) continue;
    const [firstArg, secondArg] = splitTopLevelArgs(call.body);
    const isTwoArgEffect =
      (comp[1] === "createEffect" || comp[1] === "createRenderEffect") &&
      firstArg !== undefined &&
      isCallbackArg(secondArg);
    const inspectSlice = isTwoArgEffect ? firstArg : call.body;
    if (/^\s*async\b/.test(inspectSlice)) continue;
    hazards.push(...scanTryCatchHazardsInSlice(ctx, inspectSlice, call.openParen + 1, seenLines));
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

function isTernaryQuestion(code: string, i: number): boolean {
  return code[i] === "?" && code[i + 1] !== "." && code[i + 1] !== "?";
}

function findTopLevelExprEnd(code: string, start: number, stopAtOr: boolean): number {
  let depth = 0;
  for (let i = start; i < code.length; i++) {
    const ch = code[i]!;
    if (depth === 0) {
      if (EXPR_STOP_CHARS.has(ch)) return i;
      if (stopAtOr && code.startsWith("||", i)) return i;
    }
    depth = stepBracketDepth(ch, depth);
  }
  return code.length;
}

function findTopLevelColon(code: string, start: number): number {
  let depth = 0;
  let ternary = 0;
  for (let i = start; i < code.length; i++) {
    const ch = code[i]!;
    if (depth === 0) {
      if (EXPR_STOP_CHARS.has(ch)) return -1;
      if (isTernaryQuestion(code, i)) ternary += 1;
      else if (ch === ":" && ternary-- === 0) return i;
    }
    depth = stepBracketDepth(ch, depth);
  }
  return -1;
}

function findGuardedIsPendingSpan(code: string, callEndIdx: number, negated: boolean): TextSpan | null {
  const opIdx = skipWhitespace(code, callEndIdx + 1);
  if (negated && code[opIdx] === "&" && code[opIdx + 1] === "&") {
    return { start: opIdx + 2, end: findTopLevelExprEnd(code, opIdx + 2, true) };
  }
  if (!negated && code[opIdx] === "|" && code[opIdx + 1] === "|") {
    return { start: opIdx + 2, end: findTopLevelExprEnd(code, opIdx + 2, false) };
  }
  if (!isTernaryQuestion(code, opIdx)) return null;
  const colonIdx = findTopLevelColon(code, opIdx + 1);
  if (colonIdx < 0) return null;
  return negated
    ? { start: opIdx + 1, end: colonIdx }
    : { start: colonIdx + 1, end: findTopLevelExprEnd(code, colonIdx + 1, false) };
}

function extractIsPendingTarget(callBody: string): string | null {
  const inner = callBody.trim();
  return (
    inner.match(/^([A-Za-z_$][\w$]*)$/)?.[1] ??
    inner.match(/^\(\s*\)\s*=>\s*([A-Za-z_$][\w$]*)\s*\(\s*\)$/)?.[1] ??
    null
  );
}

function stripGuardedIsPendingReads(body: string): string {
  let out = body;
  for (const m of body.matchAll(/\bisPending\s*\(/g)) {
    const call = extractMatchedCall(body, m);
    const target = call ? extractIsPendingTarget(call.body) : null;
    if (!call || !target) continue;
    const negated = /(?:^|[^!])!\s*$/.test(body.slice(0, m.index ?? 0));
    const span = findGuardedIsPendingSpan(body, call.endIdx, negated);
    if (!span) continue;
    const blanked = out
      .slice(span.start, span.end)
      .replace(new RegExp(`\\b${target}\\b`, "g"), " ".repeat(target.length));
    out = out.slice(0, span.start) + blanked + out.slice(span.end);
  }
  return out;
}

function detectD25MixedReadHazards(ctx: FileContext): AuditHazard[] {
  const hazards: AuditHazard[] = [];
  for (const m of ctx.masked.matchAll(/\b(createEffect|createRenderEffect|createMemo)\s*(?:<[^>()]*>)?\s*\(/g)) {
    const call = extractMatchedCall(ctx.masked, m);
    if (!call || !/\b(?:latest|isPending)\s*\(/.test(call.body)) continue;
    const base = /\blatest\s*\(/.test(call.body) ? call.body : stripGuardedIsPendingReads(call.body);
    const stripped = stripCalls(base, ["latest", "isPending"]);
    if (!hasReactiveReadInCode(stripped, ctx.bindings)) continue;
    const line = lineNumberAt(ctx.raw, m.index ?? 0);
    hazards.push({
      id: "HAZARD-D25",
      ruleRef: "D-25 / M1 (F-6)",
      severity: "warning",
      file: ctx.relFile,
      line,
      message: `${m[1]} mixes latest()/isPending() with plain reactive reads in the same computation (seat-posture divergence risk).`,
      suggestion: "Separate ahead/verdict reads (latest/isPending) into their own effect or memo away from plain held reads.",
      snippet: lineSnippet(ctx.lines, line),
    });
  }
  return hazards;
}

function findKnownSetterCall(body: string, setters: ReadonlySet<string>): string | null {
  for (const setter of setters) {
    const re = new RegExp(`\\b${setter}\\s*\\(`, "g");
    for (const m of body.matchAll(re)) {
      if (!isPropertyAccessAt(body, m.index ?? 0).isProp) return setter;
    }
  }
  return null;
}

function isUntrackedGuard(body: string): boolean {
  return /\buntrack\s*\(|\brunWithOwner\s*\(\s*null\b/.test(body);
}

function evaluateTwoArgEffect(
  prim: string,
  pair: { readonly compute: string; readonly effect: string },
  setters: ReadonlySet<string>
): EffectWriteFinding | null {
  const computeSetter = isUntrackedGuard(pair.compute)
    ? null
    : findKnownSetterCall(pair.compute, setters);
  if (computeSetter) {
    return {
      severity: "error",
      message: `${prim} calls setter "${computeSetter}()" inside its compute phase without a guard, risking a flush loop or owned-scope write failure.`,
      suggestion: "Derive state with createMemo/createProjection instead of writing signals inside effects, or move writes into action().",
    };
  }
  if (callbackParamCount(pair.effect) === 0 || /\bif\s*\(/.test(pair.effect) || isUntrackedGuard(pair.effect)) {
    return null;
  }
  const effectSetter = findKnownSetterCall(pair.effect, setters);
  if (!effectSetter) return null;
  return {
    severity: "warning",
    message: `${prim} relays derived state into setter "${effectSetter}()" unconditionally inside its effect callback.`,
    suggestion: "Prefer createMemo/createProjection for derived state instead of relaying values via effect writes.",
  };
}

function evaluateOneArgEffect(
  prim: string,
  rawFn: string,
  bindings: FileBindings
): EffectWriteFinding | null {
  const fn = rawFn.trim();
  if (/^on\s*\(/.test(fn) || /\bif\s*\(/.test(fn) || isUntrackedGuard(fn)) return null;
  if (/^async\b/.test(fn) && !hasReactiveReadInCode(fn, bindings)) return null;
  const setter = findKnownSetterCall(fn, bindings.setters);
  if (!setter) return null;
  return {
    severity: "error",
    message: `${prim} calls setter "${setter}()" without a guard, risking a flush loop or owned-scope write failure.`,
    suggestion: "Derive state with createMemo/createProjection instead of writing signals inside effects, or move writes into action().",
  };
}

function detectEffectWriteHazards(ctx: FileContext): AuditHazard[] {
  if (ctx.bindings.setters.size === 0) return [];
  const matches = [...ctx.masked.matchAll(/\b(createEffect|createRenderEffect)\s*(?:<[^>()]*>)?\s*\(/g)];
  return matches.flatMap((m) => {
    const call = extractMatchedCall(ctx.masked, m);
    if (!call) return [];
    const [firstArg, secondArg] = splitTopLevelArgs(call.body);
    if (!firstArg) return [];
    const finding = isCallbackArg(secondArg)
      ? evaluateTwoArgEffect(m[1]!, { compute: firstArg, effect: secondArg! }, ctx.bindings.setters)
      : evaluateOneArgEffect(m[1]!, firstArg, ctx.bindings);
    if (!finding) return [];
    const line = lineNumberAt(ctx.raw, m.index!);
    return [{
      id: "HAZARD-EFFECT-WRITE" as const,
      ruleRef: "BUG-14 (flush-loop / owned-scope write)",
      file: ctx.relFile,
      line,
      snippet: lineSnippet(ctx.lines, line),
      ...finding,
    }];
  });
}

function isFreshReconcileArg(arg: string): boolean {
  const trimmed = arg.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return true;
  return /^(?:structuredClone|JSON\.parse|Object\.assign|clone)\s*\(/.test(trimmed);
}

function detectReconcileRawHazards(ctx: FileContext): AuditHazard[] {
  if (ctx.bindings.storeAliases.size === 0) return [];
  const hazards: AuditHazard[] = [];
  for (const m of ctx.masked.matchAll(/\breconcile\s*\(/g)) {
    const call = extractMatchedCall(ctx.masked, m);
    const firstArg = call?.body.split(",")[0]?.trim() ?? "";
    if (!firstArg || isFreshReconcileArg(firstArg)) continue;
    const rootIdent = firstArg.split(/[.[]/)[0] ?? "";
    if (!ctx.bindings.storeAliases.has(rootIdent)) continue;
    const line = lineNumberAt(ctx.raw, m.index ?? 0);
    hazards.push({
      id: "HAZARD-RECONCILE-RAW",
      ruleRef: "FINDING-1 (current-view identity soundness)",
      severity: "warning",
      file: ctx.relFile,
      line,
      message: `reconcile(${firstArg}) receives a store or store alias reference rather than a fresh snapshot.`,
      suggestion: "Pass a fresh immutable payload or structuredClone(source) into reconcile() so proxy identity and rollback stay sound.",
      snippet: lineSnippet(ctx.lines, line),
    });
  }
  return hazards;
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

function detectUnboundedAsyncHazards(ctx: FileContext): AuditHazard[] {
  if (!JSX_EXTS.has(extname(ctx.absFile).toLowerCase()) && !JSX_OR_BOUNDARY_RE.test(ctx.masked)) {
    return [];
  }

  const scopes = findFunctionScopes(ctx.masked);
  const maskedLines = ctx.masked.split(/\r?\n/);
  const asyncRe =
    /\b(?:createAsync|createResource)\s*(?:<[^>()]*>)?\s*\(|\b(?:createMemo|createStore)\s*(?:<[^>()]*>)?\s*\(\s*async\b/g;

  return [...ctx.masked.matchAll(asyncRe)].flatMap((m) => {
    const call = extractMatchedCall(ctx.masked, m);
    if (call && /\binitialValue\s*:/.test(call.body)) return [];
    const line = lineNumberAt(ctx.raw, m.index!);
    if (hasBoundaryInScope(ctx.masked, maskedLines, scopes, m.index!, line)) return [];
    return [{
      id: "HAZARD-UNBOUNDED-ASYNC" as const,
      ruleRef: "F-3 / F-4 (loading & error boundaries)",
      severity: "warning" as const,
      file: ctx.relFile,
      line,
      message:
        "Async computation declared without a nearby <Loading>/<Suspense>/createLoadingBoundary or <Errored>/<ErrorBoundary>/createErrorBoundary.",
      suggestion: "Wrap async display subtrees in <Loading>/<Suspense> and <Errored>/<ErrorBoundary> boundaries so waits and errors stay scoped.",
      snippet: lineSnippet(ctx.lines, line),
    }];
  });
}

const HAZARD_DETECTORS: ReadonlyArray<(ctx: FileContext) => AuditHazard[]> = [
  detectD42TryCatchHazards,
  detectD25MixedReadHazards,
  detectEffectWriteHazards,
  detectReconcileRawHazards,
  detectUnboundedAsyncHazards,
];

function auditSingleFile(rootDir: string, absFile: string): {
  primitives: PrimitiveUsage[];
  hazards: AuditHazard[];
} {
  const relFile = relative(rootDir, absFile) || absFile;
  const raw = readFileSync(absFile, "utf8");
  const imports = parseSolidImports(raw);
  const src: FileSource = {
    absFile,
    relFile,
    raw,
    masked: maskCommentsAndStrings(raw),
    lines: raw.split(/\r?\n/),
  };
  const { primitives, bindings, hasUnambiguous } = extractFilePrimitives(src, imports);
  if (!imports.hasSolidImport && !hasUnambiguous) {
    return { primitives: [], hazards: [] };
  }
  const ctx: FileContext = { ...src, bindings };
  return { primitives, hazards: HAZARD_DETECTORS.flatMap((detect) => detect(ctx)) };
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

export { scaffoldSpecFromAudit } from "./scaffold.ts";
