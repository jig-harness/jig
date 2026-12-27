import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { TURBO_JSON } from "./boundaries.ts";
import {
  bundledSourceProblems,
  cachePolicyProblems,
  isCacheDir,
  isRealDirectory,
  packageTurboProblems,
  rootWorkspaceProblems,
} from "./cache-policy.ts";
import { listPackages } from "./evidence.ts";
import { ROOT_TOOLCHAIN } from "./select.ts";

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

test("the cache key holds the formatter configuration generation reads", () => {
  expect(real.globalDependencies).toContain("biome.json");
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

test("a package's own turbo.json or turbo.jsonc is rejected", () => {
  const present = new Set([
    "packages/app/turbo.json",
    "packages/hub/turbo.jsonc",
  ]);
  const found = packageTurboProblems(
    ["packages/app", "packages/hub", "packages/harness"],
    (path) => present.has(path),
  );
  expect(found.map((f) => f.file)).toEqual([
    "packages/app/turbo.json",
    "packages/hub/turbo.jsonc",
  ]);
  expect(found.every((f) => f.rule === "cache-package-turbo")).toBe(true);
  expect(packageTurboProblems(["packages/app"], () => false)).toEqual([]);
});

test("envMode must be strict", () => {
  expect(edited((t) => (t.envMode = "loose"))).toEqual(["cache-env-mode"]);
  expect(edited((t) => delete t.envMode)).toEqual(["cache-env-mode"]);
});

test("environment variables on a cached task or the key come from the allow-list, with no wildcard", () => {
  expect(
    edited((t) => (t.globalEnv = ["JIG_PACKAGES_PLATFORM", "HOME"])),
  ).toEqual(["cache-env-not-allowed"]);
  expect(edited((t) => (t.globalEnv = ["JIG_PACKAGES_PLATFORM", "*"]))).toEqual(
    ["cache-env-not-allowed"],
  );
  expect(edited((t) => (t.globalPassThroughEnv = ["HOME"]))).toEqual([
    "cache-env-not-allowed",
  ]);
  expect(
    edited((t) => (t.tasks.build = { ...t.tasks.build, env: ["PATH"] })),
  ).toEqual(["cache-env-not-allowed"]);
  expect(
    edited(
      (t) =>
        (t.tasks.typecheck = { ...t.tasks.typecheck, passThroughEnv: ["!X"] }),
    ),
  ).toEqual(["cache-env-not-allowed"]);
  // A task that is never cached may read what it needs.
  expect(
    edited((t) => (t.tasks.replay = { ...t.tasks.replay, env: ["HOME"] })),
  ).toEqual([]);
});

test("the key must hold its named parts", () => {
  expect(
    edited(
      (t) =>
        (t.globalDependencies = (t.globalDependencies as string[]).filter(
          (f) => f !== "bun.lock",
        )),
    ),
  ).toEqual(["cache-key-missing"]);
  expect(edited((t) => (t.globalEnv = []))).toEqual(["cache-key-missing"]);
  expect(
    edited(
      (t) => (t.tasks.build = { ...t.tasks.build, dependsOn: ["generate"] }),
    ),
  ).toEqual(["cache-key-missing"]);
  expect(
    edited(
      (t) => (t.tasks.typecheck = { ...t.tasks.typecheck, dependsOn: [] }),
    ),
  ).toEqual(["cache-key-missing", "cache-key-missing"]);
});

test("a package-specific override and a task's own inputs fail the policy", () => {
  expect(
    edited((t) => (t.tasks["@jig/app#install-test"] = { cache: true })),
  ).toEqual(["cache-task-override"]);
  expect(
    edited((t) => (t.tasks.build = { ...t.tasks.build, inputs: ["src/**"] })),
  ).toEqual(["cache-inputs-override"]);
});

test("the cache directory stays a normalized directory under node_modules/.cache", () => {
  expect(isCacheDir("node_modules/.cache/turbo")).toBe(true);
  expect(isCacheDir("node_modules/.cache/other")).toBe(true);
  for (const dir of [
    "node_modules/.cache/../outside",
    "node_modules/.cache/../../outside",
    "node_modules/.cache/./turbo",
    "node_modules/.cache/",
    "node_modules/.cache//turbo",
    "node_modules\\.cache\\turbo",
    "/node_modules/.cache/turbo",
  ])
    expect(isCacheDir(dir)).toBe(false);
  expect(
    edited((t) => (t.cacheDir = "node_modules/.cache/../outside")),
  ).toEqual(["cache-dir"]);
});

test("the root workspaces must be exactly packages/*", () => {
  expect(rootWorkspaceProblems({ workspaces: ["packages/*"] })).toEqual([]);
  for (const workspaces of [
    undefined,
    ["packages/*", "website"],
    ["packages/*", "packages/*"],
    ["website"],
    { packages: ["packages/*"] },
  ])
    expect(rootWorkspaceProblems({ workspaces }).map((f) => f.rule)).toEqual([
      "workspaces-root",
    ]);
  expect(rootWorkspaceProblems(null).length).toBe(1);
});

test("the cache key holds every module its build scripts import", () => {
  const listed = real.globalDependencies as string[];
  const queue = listed.filter((f) => /\.(ts|mjs)$/.test(f));
  const seen = new Set<string>();
  const scanner = new Bun.Transpiler({ loader: "ts" });
  for (let file = queue.pop(); file; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(join(root, file), "utf8").replace(/^#!.*/, "");
    for (const { path } of scanner.scanImports(text))
      if (path.startsWith("."))
        queue.push(posix.join(posix.dirname(file), path));
  }
  expect([...seen].filter((f) => !listed.includes(f))).toEqual([]);
  // A change to the check itself already selects everything.
  const outside = [...seen].filter((f) => !f.startsWith("tools/packages/"));
  expect(outside.filter((f) => !ROOT_TOOLCHAIN.includes(f))).toEqual([]);
});

describe("bundled sources", () => {
  const turbo = { globalDependencies: ["plugin/shared/**"] };
  const found = (
    packages: { name: string; bundledSources?: string[] }[],
    exists: (path: string) => boolean = () => true,
    held: unknown = turbo,
  ) => bundledSourceProblems(held, packages, exists).map((f) => f.rule);

  test("a declared folder that exists and has a glob is accepted", () => {
    expect(found([{ name: "p", bundledSources: ["plugin/shared"] }])).toEqual(
      [],
    );
    expect(found([{ name: "p" }])).toEqual([]);
  });

  test("a missing folder, a folder inside packages/ and a missing glob each fail", () => {
    const declared = [{ name: "p", bundledSources: ["plugin/shared"] }];
    expect(found(declared, () => false)).toEqual(["bundled-source-missing"]);
    expect(found(declared, () => true, { globalDependencies: [] })).toEqual([
      "cache-key-missing",
    ]);
    expect(
      found([{ name: "p", bundledSources: ["packages/other"] }], () => true, {
        globalDependencies: ["packages/other/**"],
      }),
    ).toEqual(["bundled-source-in-packages"]);
  });
});

describe("a bundled folder that is real", () => {
  const base = mkdtempSync(join(tmpdir(), "bundled-"));
  mkdirSync(join(base, "real", "inner"), { recursive: true });
  writeFileSync(join(base, "real", "file"), "x");
  symlinkSync(join(base, "real"), join(base, "link"));

  test("is a directory with no symbolic link on the way", () => {
    expect(isRealDirectory(base, "real/inner")).toBe(true);
    expect(isRealDirectory(base, "real/file")).toBe(false);
    expect(isRealDirectory(base, "link")).toBe(false);
    expect(isRealDirectory(base, "link/inner")).toBe(false);
    expect(isRealDirectory(base, "missing")).toBe(false);
  });
});
