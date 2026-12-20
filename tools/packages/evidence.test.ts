import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../plugin/artifact.ts";
import { inputDigest } from "./evidence.ts";

let root: string;
beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-digest-")));
  git(root, ["init", "-q", "-b", "main"]);
  mkdirSync(join(root, "packages", "a", "src"), { recursive: true });
  writeFileSync(
    join(root, "packages", "turbo.json"),
    '{ "globalDependencies": [] }',
  );
  writeFileSync(
    join(root, "packages", "a", "package.json"),
    '{ "name": "@jig/a", "version": "0.0.0" }',
  );
  writeFileSync(join(root, "packages", "a", "src", "x.ts"), "export {};\n");
  writeFileSync(join(root, ".gitignore"), "*.scratch\n");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a git-ignored file is not an input, as in Turborepo's key; an untracked file is", () => {
  const before = inputDigest(root, "@jig/a");
  writeFileSync(join(root, "packages", "a", "src", "note.scratch"), "ignored");
  expect(inputDigest(root, "@jig/a")).toBe(before);
  writeFileSync(
    join(root, "packages", "a", "src", "y.ts"),
    "export const y = 1;\n",
  );
  expect(inputDigest(root, "@jig/a")).not.toBe(before);
});

test("a declared bundled source is an input of the package that bundles it, and of no other", () => {
  mkdirSync(join(root, "packages", "b"), { recursive: true });
  mkdirSync(join(root, "shared"), { recursive: true });
  writeFileSync(join(root, "shared", "one.ts"), "export const one = 1;\n");
  writeFileSync(
    join(root, "packages", "b", "package.json"),
    JSON.stringify({
      name: "@jig/b",
      version: "0.0.0",
      bundledSources: ["shared"],
    }),
  );
  const bundling = inputDigest(root, "@jig/b");
  const plain = inputDigest(root, "@jig/a");
  writeFileSync(join(root, "shared", "one.ts"), "export const one = 2;\n");
  expect(inputDigest(root, "@jig/b")).not.toBe(bundling);
  expect(inputDigest(root, "@jig/a")).toBe(plain);
});
