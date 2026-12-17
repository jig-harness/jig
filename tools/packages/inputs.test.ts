import { expect, test } from "bun:test";
import * as path from "node:path";
import {
  allowedDirs,
  declaredNpm,
  lockKey,
  outsideInputs,
  outsideProblem,
  rootRelative,
} from "./inputs.ts";
import { workspace } from "./snapshot-fixture.ts";

test("a package's allowed directories are its own and its declared dependencies', transitively", () => {
  const { packages } = workspace();
  expect(allowedDirs(packages, "@jig/app")).toEqual([
    "packages/app",
    "packages/protocol",
  ]);
  expect(allowedDirs(packages, "@jig/protocol")).toEqual(["packages/protocol"]);
  expect(allowedDirs(packages, "@jig/missing")).toBeUndefined();
  const chain = [
    { name: "a", dir: "packages/a", deps: ["b"] },
    { name: "b", dir: "packages/b", deps: ["c"] },
    { name: "c", dir: "packages/c", deps: [] },
  ].map((p) => ({ ...p, npmDeps: [], tasks: [], scripts: [] }));
  expect(allowedDirs(chain, "a")).toEqual([
    "packages/a",
    "packages/b",
    "packages/c",
  ]);
  // A dependency that is not in the workspace cannot be allowed.
  expect(
    allowedDirs([{ ...chain[0], deps: ["x"] } as (typeof chain)[0]], "a"),
  ).toBeUndefined();
});

test("a file outside the allowed directories is named, however it is spelled", () => {
  const dirs = ["packages/app", "packages/protocol"];
  expect(
    outsideInputs(
      [
        "packages/app/src/main.ts",
        "packages/protocol/generated/messages.ts",
        "packages/hub/src/main.ts",
        "packages/app/../hub/src/main.ts",
        "packages/appendix/x.ts",
        "../shared/zz.ts",
        "lib/zz.ts",
        "packages\\protocol\\a.ts",
      ],
      dirs,
    ),
  ).toEqual([
    "../shared/zz.ts",
    "lib/zz.ts",
    "packages/appendix/x.ts",
    "packages/hub/src/main.ts",
    "packages/hub/src/main.ts",
  ]);
  expect(outsideProblem("the build", [], dirs)).toEqual([]);
  expect(outsideProblem("the build", ["lib/zz.ts"], dirs).join()).toContain(
    "lib/zz.ts",
  );
});

test("the bundler's paths are made relative to the root, whatever directory it ran in", () => {
  expect(
    rootRelative("/work", ["packages/a/x.ts", "../shared/y.ts"], "/work"),
  ).toEqual(["packages/a/x.ts", "../shared/y.ts"]);
  expect(rootRelative("/work", ["src/x.ts"], "/work/packages/a")).toEqual([
    "packages/a/src/x.ts",
  ]);
  expect(rootRelative("/work", ["../../zz.ts"], "/work/packages/a")).toEqual([
    "zz.ts",
  ]);
});

test("a Windows path is stored with forward slashes", () => {
  expect(
    rootRelative(
      "C:\\work",
      ["src\\x.ts", "..\\shared\\y.ts"],
      "C:\\work\\packages\\a",
      path.win32,
    ),
  ).toEqual(["packages/a/src/x.ts", "packages/shared/y.ts"]);
});

test("registry packages: declared names and what bun.lock records beneath them are allowed", () => {
  const lock = JSON.stringify({
    packages: {
      "js-yaml": [
        "js-yaml@4.3.2",
        "",
        { dependencies: { argparse: "^2" } },
        "x",
      ],
      argparse: ["argparse@2.0.1", "", {}, "x"],
      other: ["other@1.0.0", "", {}, "x"],
      "@s/scoped": [
        "@s/scoped@1.0.0",
        "",
        { dependencies: { "nested-dep": "1" } },
        "x",
      ],
      "@s/scoped/nested-dep": ["nested-dep@1.0.0", "", {}, "x"],
    },
  });
  const packages = [
    {
      name: "a",
      dir: "packages/a",
      deps: ["b"],
      npmDeps: ["js-yaml"],
      tasks: [],
      scripts: [],
    },
    {
      name: "b",
      dir: "packages/b",
      deps: [],
      npmDeps: ["@s/scoped"],
      tasks: [],
      scripts: [],
    },
    {
      name: "c",
      dir: "packages/c",
      deps: [],
      npmDeps: ["other"],
      tasks: [],
      scripts: [],
    },
  ];
  const npm = declaredNpm(packages as never, "a", lock);
  expect([...npm].sort()).toEqual([
    "@s/scoped",
    "@s/scoped/nested-dep",
    "argparse",
    "js-yaml",
  ]);
  expect(
    outsideInputs(
      [
        "node_modules/js-yaml/dist/x.mjs",
        "node_modules/argparse/a.js",
        "node_modules/@s/scoped/i.js",
        "node_modules/other/i.js",
        "node_modules/undeclared/i.js",
      ],
      ["packages/a"],
      npm,
    ),
  ).toEqual(["node_modules/other/i.js", "node_modules/undeclared/i.js"]);
  // A nested instance is valid only under its own parent, not at the root.
  expect(
    outsideInputs(
      [
        "node_modules/@s/scoped/node_modules/nested-dep/index.js",
        "node_modules/nested-dep/index.js",
        "node_modules/other/node_modules/@s/scoped/index.js",
      ],
      ["packages/a"],
      npm,
    ),
  ).toEqual([
    "node_modules/nested-dep/index.js",
    "node_modules/other/node_modules/@s/scoped/index.js",
  ]);
});

test("a file inside the allowed directories must be hashed or a declared generator output", () => {
  const dirs = ["packages/app"];
  expect(
    outsideInputs(
      [
        "packages/app/src/main.ts",
        "packages/app/src/local.ts",
        "packages/app/generated/messages.ts",
      ],
      dirs,
      new Set(),
      (path) => path !== "packages/app/src/local.ts",
    ),
  ).toEqual(["packages/app/src/local.ts"]);
});

test("a nested package key names the package instance, not a basename", () => {
  expect(lockKey("node_modules/js-yaml/dist/x.mjs")).toBe("js-yaml");
  expect(lockKey("node_modules/@s/scoped/i.js")).toBe("@s/scoped");
  expect(lockKey("node_modules/tsx/node_modules/esbuild/lib/main.js")).toBe(
    "tsx/esbuild",
  );
  expect(lockKey("packages/app/src/main.ts")).toBeUndefined();
});

test("a lockfile that does not parse is an error, never an empty lockfile", () => {
  const packages = [
    { name: "a", dir: "packages/a", deps: [], npmDeps: ["js-yaml"] },
  ];
  expect(() => declaredNpm(packages as never, "a", "{ not a lock")).toThrow();
});
