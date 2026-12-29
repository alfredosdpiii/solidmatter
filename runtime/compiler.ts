import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const REF_SOLID_DIR = process.env.SOLIDMATTER_REF_SOLID
  ? resolve(process.env.SOLIDMATTER_REF_SOLID)
  : resolve(import.meta.dir, "../ref/solid");
export const BUNDLE_CACHE_DIR = "/tmp/solidmatter-bundles";
export const HEAD_REV = "1e18a6f";

export type BundleProfile = "core-only" | "core+async" | "full-signals";

export interface SourcePatch {
  id: string;
  file: string;
  find: string;
  replace: string;
}

export interface CompileOptions {
  rev?: string;
  profile?: BundleProfile;
  patch?: SourcePatch;
  dev?: boolean;
  test?: boolean;
  observe?: boolean;
}

export interface CompiledBundle {
  rev: string;
  resolvedSha: string;
  profile: BundleProfile;
  patchId: string;
  path: string;
  sizeBytes: number;
  hasGuessHooks: boolean;
  hasStoreHooks: boolean;
  hasVerdictHooks: boolean;
}

export type SignalsModule = Record<string, any>;

const bundleCache = new Map<string, CompiledBundle>();
let loadNonce = 0;

function runGit(args: string[]): string {
  const proc = Bun.spawnSync(["git", "-C", REF_SOLID_DIR, ...args], {
    stdout: "pipe",
    stderr: "pipe"
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString().trim()}`);
  }
  return proc.stdout.toString().trim();
}

export function resolveRevision(rev: string): string {
  return runGit(["rev-parse", "--verify", `${rev}^{commit}`]);
}

const PROFILE_ENTRIES: Record<BundleProfile, string> = {
  "core-only": `export {
  createRoot,
  createSignal,
  createMemo,
  createRenderEffect,
  createEffect,
  flush,
  untrack,
  onCleanup
} from "./packages/signals/src/index.js";
`,
  "core+async": `export {
  createRoot,
  createSignal,
  createMemo,
  createRenderEffect,
  createEffect,
  flush,
  untrack,
  onCleanup,
  createLoadingBoundary,
  createErrorBoundary,
  action,
  refresh,
  resolve
} from "./packages/signals/src/index.js";
`,
  "full-signals": `export * from "./packages/signals/src/index.js";
`
};

function inspectBundle(
  path: string,
  meta: { rev: string; resolvedSha: string; profile: BundleProfile; patchId: string }
): CompiledBundle {
  const text = readFileSync(path, "utf8");
  return {
    ...meta,
    path,
    sizeBytes: statSync(path).size,
    hasGuessHooks: text.includes("installGuessHooks"),
    hasStoreHooks: text.includes("installStoreHooks"),
    hasVerdictHooks: text.includes("installVerdictHooks")
  };
}

function extractArchive(resolvedSha: string, workDir: string): void {
  const archive = Bun.spawnSync(
    ["git", "-C", REF_SOLID_DIR, "archive", resolvedSha, "packages/signals/src", "packages/signals/package.json"],
    { stdout: "pipe", stderr: "pipe" }
  );
  if (archive.exitCode !== 0) {
    throw new Error(`git archive ${resolvedSha} failed: ${archive.stderr.toString().trim()}`);
  }
  const tar = Bun.spawnSync(["tar", "-x", "-C", workDir], {
    stdin: archive.stdout,
    stdout: "pipe",
    stderr: "pipe"
  });
  if (tar.exitCode !== 0) {
    throw new Error(`tar extract failed: ${tar.stderr.toString().trim()}`);
  }
}

function applySourcePatch(workDir: string, patch: SourcePatch): void {
  const targetFile = join(workDir, patch.file);
  const original = readFileSync(targetFile, "utf8");
  const first = original.indexOf(patch.find);
  if (first === -1) {
    throw new Error(`Patch ${patch.id} target string not found in ${patch.file}`);
  }
  if (original.indexOf(patch.find, first + 1) !== -1) {
    throw new Error(`Patch ${patch.id} target string is ambiguous in ${patch.file}`);
  }
  const updated = original.slice(0, first) + patch.replace + original.slice(first + patch.find.length);
  writeFileSync(targetFile, updated, "utf8");
}

async function bundleWorkDir(
  workDir: string,
  profile: BundleProfile,
  defines: Record<string, string>,
  outPath: string
): Promise<void> {
  const entryPath = join(workDir, "__entry.ts");
  writeFileSync(entryPath, PROFILE_ENTRIES[profile], "utf8");

  const res = await Bun.build({
    entrypoints: [entryPath],
    outdir: join(workDir, "dist"),
    format: "esm",
    target: "bun",
    define: defines
  });
  if (!res.success) {
    throw new Error(`Bun.build failed (${profile}): ${res.logs.map(l => l.message).join("; ")}`);
  }

  const builtText = await res.outputs[0].text();
  const tmpOut = `${outPath}.${process.pid}.${++loadNonce}.tmp`;
  writeFileSync(tmpOut, builtText, "utf8");
  renameSync(tmpOut, outPath);
}

function resolveBundleKey(opts: CompileOptions) {
  const rev = opts.rev ?? HEAD_REV;
  const profile: BundleProfile = opts.profile ?? "full-signals";
  const dev = opts.dev ?? true;
  const test = opts.test ?? true;
  // Solid enforces `__DEV__` as a superset of `__OBSERVE__` at module init.
  const observe = opts.observe ?? dev;
  const patchId = opts.patch ? opts.patch.id.replace(/[^a-zA-Z0-9._-]/g, "_") : "clean";
  const resolvedSha = resolveRevision(rev);
  const flagTag = `${dev ? "d1" : "d0"}${test ? "t1" : "t0"}${observe ? "o1" : "o0"}`;
  const fileTag =
    patchId === "clean" && flagTag === "d1t1o1"
      ? `${resolvedSha.slice(0, 10)}-${profile}.mjs`
      : `${resolvedSha.slice(0, 10)}-${profile}-${patchId}-${flagTag}.mjs`;
  const defines = {
    __DEV__: String(dev),
    __TEST__: String(test),
    __OBSERVE__: String(observe)
  };
  return {
    meta: { rev, resolvedSha, profile, patchId },
    cacheKey: `${resolvedSha}:${profile}:${patchId}:${flagTag}`,
    outPath: join(BUNDLE_CACHE_DIR, fileTag),
    defines
  };
}

export async function compileSignals(opts: CompileOptions = {}): Promise<CompiledBundle> {
  const spec = resolveBundleKey(opts);
  const cached = bundleCache.get(spec.cacheKey);
  if (cached && existsSync(cached.path)) return cached;

  mkdirSync(BUNDLE_CACHE_DIR, { recursive: true });
  if (existsSync(spec.outPath)) {
    const info = inspectBundle(spec.outPath, spec.meta);
    bundleCache.set(spec.cacheKey, info);
    return info;
  }

  const workDir = mkdtempSync(join(tmpdir(), "solidmatter-src-"));
  try {
    extractArchive(spec.meta.resolvedSha, workDir);
    if (opts.patch) applySourcePatch(workDir, opts.patch);
    await bundleWorkDir(workDir, spec.meta.profile, spec.defines, spec.outPath);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  const info = inspectBundle(spec.outPath, spec.meta);
  bundleCache.set(spec.cacheKey, info);
  return info;
}

export async function loadSignals(
  opts: CompileOptions = {}
): Promise<{ bundle: CompiledBundle; mod: SignalsModule }> {
  const bundle = await compileSignals(opts);
  // Query-string cache busting gives every run fresh scheduler module globals.
  const mod = await import(`${bundle.path}?run=${++loadNonce}-${Date.now()}`);
  return { bundle, mod };
}
