// Scope: opt-in content-addressed cache for compiled standalone binaries in
// harness test suites. Disabled unless JIG_HARNESS_TEST_CACHE names a cache
// directory, so local runs stay isolated to their scratch folders by default.
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { inputDigest } from "../evidence.ts";

export const HARNESS_TEST_CACHE_ENV = "JIG_HARNESS_TEST_CACHE";

const RELEASE_SCRIPT = join(import.meta.dir, "release.ts");

/** Returns the opted-in cache directory, or undefined when caching is off. */
export function configuredTestCache(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const value = env[HARNESS_TEST_CACHE_ENV]?.trim();
  return value ? value : undefined;
}

/** Content-addressed key scoped to platform, Bun build, kind and input parts. */
export function cacheKey(
  kind: string,
  parts: readonly (string | Uint8Array)[],
): string {
  const hash = createHash("sha256");
  const feed = (part: string | Uint8Array) => {
    const bytes = typeof part === "string" ? Buffer.from(part, "utf8") : part;
    hash.update(`${bytes.byteLength}:`);
    hash.update(bytes);
    hash.update("\0");
  };
  feed(kind);
  feed(`${process.platform}-${process.arch}`);
  feed(Bun.version);
  feed(Bun.revision);
  for (const part of parts) feed(part);
  return `${kind}-${hash.digest("hex")}`;
}

/** Key covering all inputs of `@jig/harness` plus `release.ts` compile flags. */
export function harnessSourceKey(root: string): string {
  return cacheKey("harness-src-v1", [
    inputDigest(root, "@jig/harness"),
    readFileSync(RELEASE_SCRIPT),
  ]);
}

/** Key covering the bundled harness bytes plus `release.ts` compile flags. */
export function harnessBundleKey(bundleBytes: Uint8Array): string {
  return cacheKey("harness-bundle-v1", [
    bundleBytes,
    readFileSync(RELEASE_SCRIPT),
  ]);
}

/** Key covering an agent entrypoint and its full local import closure. */
export async function agentBundleKey(entrypoint: string): Promise<string> {
  const bundled = await Bun.build({
    entrypoints: [entrypoint],
    target: "bun",
    format: "esm",
  });
  if (!bundled.success || bundled.outputs.length === 0) {
    const details = bundled.logs.map((log) => log.message).join("; ");
    return cacheKey("agent-fallback-v1", [readFileSync(entrypoint), details]);
  }
  const parts = await Promise.all(
    bundled.outputs.map(
      async (output) => new Uint8Array(await output.arrayBuffer()),
    ),
  );
  return cacheKey("agent-v1", parts);
}

/**
 * Reuses a cached executable when `cacheDir` is set and holds `key`; otherwise
 * builds into a unique temporary file, publishes atomically via rename, and
 * copies the result to `out`. Returns true on a cache hit.
 */
export async function reuseOrCompile(
  cacheDir: string | undefined,
  key: string,
  out: string,
  build: (target: string) => Promise<void> | void,
): Promise<boolean> {
  if (!cacheDir) {
    await build(out);
    return false;
  }
  mkdirSync(cacheDir, { recursive: true });
  const cached = join(cacheDir, key);
  try {
    copyFileSync(cached, out);
    chmodSync(out, 0o755);
    return true;
  } catch (error) {
    const code =
      error instanceof Error && "code" in error ? String(error.code) : "";
    if (code !== "ENOENT") throw error;
  }
  const tmp = join(cacheDir, `.${key}.${process.pid}.${randomUUID()}`);
  try {
    await build(tmp);
    chmodSync(tmp, 0o755);
    renameSync(tmp, cached);
  } finally {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
  }
  copyFileSync(cached, out);
  chmodSync(out, 0o755);
  return false;
}
