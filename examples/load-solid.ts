import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { SolidSignalsModule } from "../src/types.ts";

const BUNDLE_OUT_DIR = "/tmp";
const BUNDLE_OUT_FILE = "/tmp/solidmatter-examples-signals.mjs";

const cachedModules = new Map<string, SolidSignalsModule>();

function defaultRefEntry(): string {
  const refRoot = process.env.SOLIDMATTER_REF_SOLID
    ? resolve(process.env.SOLIDMATTER_REF_SOLID)
    : resolve(import.meta.dir, "../ref/solid");
  return resolve(refRoot, "packages/signals/src/index.ts");
}

/**
 * Bundles ref/solid's @solidjs/signals into /tmp/solidmatter-examples-signals.mjs
 * with Solid 2.0 dev/test defines so examples run zero-install in Bun while src/
 * stays 100% decoupled from ref/solid. Falls back to installed @solidjs/signals.
 */
export async function loadSolidSignals(entryPath = defaultRefEntry()): Promise<SolidSignalsModule> {
  const absEntry = resolve(entryPath);
  const cached = cachedModules.get(absEntry);
  if (cached) return cached;

  if (!existsSync(absEntry)) {
    try {
      const mod = (await import("@solidjs/signals")) as SolidSignalsModule;
      cachedModules.set(absEntry, mod);
      return mod;
    } catch {
      throw new Error(
        `Solid signals entry not found at ${absEntry} and package "@solidjs/signals" could not be imported`
      );
    }
  }

  const build = await Bun.build({
    entrypoints: [absEntry],
    outdir: BUNDLE_OUT_DIR,
    naming: "solidmatter-examples-signals.mjs",
    target: "bun",
    format: "esm",
    // Solid 2.0 requires __OBSERVE__ whenever __DEV__ is enabled.
    define: {
      __DEV__: "true",
      __TEST__: "true",
      __OBSERVE__: "true",
    },
  });

  if (!build.success) {
    const logs = build.logs.map((l) => l.message).join("\n");
    throw new Error(`Failed to bundle Solid signals:\n${logs}`);
  }

  const mod = (await import(`${BUNDLE_OUT_FILE}?v=${Date.now()}`)) as SolidSignalsModule;
  cachedModules.set(absEntry, mod);
  return mod;
}
