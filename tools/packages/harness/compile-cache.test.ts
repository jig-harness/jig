// Scope: unit tests for the opt-in content-addressed harness compile cache.
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, test } from "bun:test";
import {
  cacheKey,
  configuredTestCache,
  HARNESS_TEST_CACHE_ENV,
  reuseOrCompile,
} from "./compile-cache.ts";
import { buildName, makeRelease } from "./release.ts";

const ROOT = resolve(import.meta.dir, "..", "..", "..");
const tempDirs: string[] = [];

function scratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

test("configuredTestCache stays disabled unless explicitly opted in", () => {
  expect(configuredTestCache({})).toBeUndefined();
  expect(
    configuredTestCache({ [HARNESS_TEST_CACHE_ENV]: "   " }),
  ).toBeUndefined();
  expect(
    configuredTestCache({ [HARNESS_TEST_CACHE_ENV]: " /tmp/jig-cache " }),
  ).toBe("/tmp/jig-cache");
});

test("reuseOrCompile populates on miss, reuses on hit, and stays isolated when disabled", async () => {
  const work = scratchDir("jig-cache-unit-");
  const cache = join(work, "cache");
  const key = cacheKey("sample", ["payload-a"]);
  let builds = 0;

  const firstOut = join(work, "out-1");
  const firstHit = await reuseOrCompile(cache, key, firstOut, (target) => {
    builds += 1;
    writeFileSync(target, "compiled-bytes-a");
  });
  expect(firstHit).toBe(false);
  expect(builds).toBe(1);
  expect(readFileSync(firstOut, "utf8")).toBe("compiled-bytes-a");
  expect(readdirSync(cache)).toEqual([key]);

  const secondOut = join(work, "out-2");
  const secondHit = await reuseOrCompile(cache, key, secondOut, () => {
    builds += 1;
  });
  expect(secondHit).toBe(true);
  expect(builds).toBe(1);
  expect(readFileSync(secondOut, "utf8")).toBe("compiled-bytes-a");

  // Changing the key misses and builds a distinct entry.
  const thirdOut = join(work, "out-3");
  const otherKey = cacheKey("sample", ["payload-b"]);
  const thirdHit = await reuseOrCompile(cache, otherKey, thirdOut, (target) => {
    builds += 1;
    writeFileSync(target, "compiled-bytes-b");
  });
  expect(thirdHit).toBe(false);
  expect(builds).toBe(2);
  expect(readFileSync(thirdOut, "utf8")).toBe("compiled-bytes-b");

  // Unset cacheDir writes nothing to any cache folder.
  const disabledCache = join(work, "unused-cache");
  const uncachedOut = join(work, "out-uncached");
  const uncachedHit = await reuseOrCompile(
    undefined,
    key,
    uncachedOut,
    (target) => {
      builds += 1;
      writeFileSync(target, "fresh-bytes");
    },
  );
  expect(uncachedHit).toBe(false);
  expect(builds).toBe(3);
  expect(existsSync(disabledCache)).toBe(false);
});

test("makeRelease reuses a cached compiled harness binary and distinguishes edited bundles", async () => {
  const work = scratchDir("jig-release-cache-");
  const cacheDir = join(work, "cache");
  const { privateKey: key } = generateKeyPairSync("ed25519");

  const first = join(work, "rel-1");
  const second = join(work, "rel-2");
  const edited = join(work, "rel-edited");

  const m1 = await makeRelease({
    root: ROOT,
    out: first,
    key,
    sequence: 1,
    tools: [],
    cacheDir,
  });
  const tHit = performance.now();
  const m2 = await makeRelease({
    root: ROOT,
    out: second,
    key,
    sequence: 2,
    tools: [],
    cacheDir,
  });
  const hitMs = performance.now() - tHit;

  expect(m2.harness.builds).toEqual(m1.harness.builds);
  expect(readFileSync(join(second, buildName()))).toEqual(
    readFileSync(join(first, buildName())),
  );
  expect(hitMs).toBeLessThan(1_500);

  const m3 = await makeRelease({
    root: ROOT,
    out: edited,
    key,
    sequence: 3,
    tools: [],
    cacheDir,
    edit: (bundle) => `${bundle}\n// cache-invalidation-marker\n`,
  });
  expect(m3.harness.builds[0]?.digest).not.toBe(m1.harness.builds[0]?.digest);
}, 30_000);
