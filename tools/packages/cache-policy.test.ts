import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TURBO_JSON } from "./boundaries.ts";
import { cachePolicyProblems } from "./cache-policy.ts";
import { listPackages } from "./evidence.ts";

const root = join(import.meta.dirname, "..", "..");
/** A turbo.json the tests edit freely: nested values are read and set by name. */
type Loose = {
  tasks: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
};
const real = JSON.parse(readFileSync(join(root, TURBO_JSON), "utf8")) as Loose;
const scripts = Object.fromEntries(
  listPackages(root).map((p) => [p.name, p.scripts]),
);

const edited = (edit: (turbo: Loose) => void) => {
  const turbo = structuredClone(real);
  edit(turbo);
  return cachePolicyProblems(turbo, scripts).map((f) => f.rule);
};

test("the repository's turbo.json and package scripts meet the policy", () => {
  expect(cachePolicyProblems(real, scripts)).toEqual([]);
});

test("only generate, typecheck and build are cached", () => {
  expect(
    Object.entries(real.tasks)
      .filter(([, def]) => (def as { cache?: boolean }).cache !== false)
      .map(([name]) => name)
      .sort(),
  ).toEqual(["build", "generate", "typecheck"]);
});

for (const task of [
  "install-test",
  "replay",
  "live-check",
  "release-verify",
  "sign",
  "publish",
])
  test(`a cacheable ${task} fails`, () => {
    expect(edited((t) => delete t.tasks[task]?.cache)).toEqual([
      "cache-never-cached",
    ]);
  });

test("a package script with no declared task fails", () => {
  const found = cachePolicyProblems(real, {
    ...scripts,
    "@jig/app": ["build", "deploy"],
  });
  expect(found.map((f) => f.rule)).toEqual(["cache-script-undeclared"]);
  expect(found[0]?.problem).toContain("deploy");
});

test("a cached task naming a credential-like variable fails", () => {
  expect(
    edited((t) => (t.tasks.build = { ...t.tasks.build, env: ["NPM_TOKEN"] })),
  ).toEqual(["cache-credential"]);
  expect(
    edited(
      (t) =>
        (t.tasks.typecheck = {
          ...t.tasks.typecheck,
          passThroughEnv: ["SIGNING_PASSWORD"],
        }),
    ),
  ).toEqual(["cache-credential"]);
  expect(
    edited((t) => (t.globalEnv = ["JIG_PACKAGES_PLATFORM", "GITHUB_API_KEY"])),
  ).toEqual(["cache-credential"]);
  // An uncached task may carry what a cached one may not.
  expect(
    edited(
      (t) => (t.tasks.sign = { ...t.tasks.sign, env: ["SIGNING_KEY_TOKEN"] }),
    ),
  ).toEqual([]);
});

test("an undeclared task, a remote cache, a daemon and a shared cache directory fail", () => {
  expect(edited((t) => delete t.tasks.publish)).toEqual(["cache-task-missing"]);
  expect(edited((t) => (t.remoteCache = { enabled: true }))).toEqual([
    "cache-remote",
  ]);
  expect(edited((t) => delete t.remoteCache)).toEqual(["cache-remote"]);
  expect(edited((t) => (t.daemon = true))).toEqual(["cache-daemon"]);
  expect(edited((t) => (t.cacheDir = ".turbo/cache"))).toEqual(["cache-dir"]);
});
