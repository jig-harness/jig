import { expect, test } from "bun:test";
import {
  allowedDirs,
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
  ].map((p) => ({ ...p, tasks: [], scripts: [] }));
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
