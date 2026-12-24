// A scratch copy's git repository borrows the checkout's objects: committing
// the copy writes no loose object for a file the checkout already holds, so a
// suite's removal of its copies stays small on a slow disk.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../plugin/artifact.ts";
import { copyWorkspace } from "./scratch-workspace.ts";

const root = join(import.meta.dirname, "..", "..");
const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-copy-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** The `git count-objects -v` field `name` of `repo`. */
function objectCount(repo: string, name: string): number {
  const line = git(repo, ["count-objects", "-v"])
    .split("\n")
    .find((entry) => entry.startsWith(`${name}: `));
  return Number(line?.slice(name.length + 2));
}

test("a scratch copy commits its files without storing the checkout's objects again", () => {
  const ws = join(scratch, "ws");
  mkdirSync(ws);
  const head = copyWorkspace(root, ws, { links: false });
  const files = git(ws, ["ls-files"]).split("\n").filter(Boolean).length;
  expect(files).toBeGreaterThan(1_000);
  // Only what the checkout does not hold yet is written: the commit, the
  // trees that differ and the files changed since the checkout's last commit.
  expect(objectCount(ws, "count")).toBeLessThan(files / 20);
  expect(objectCount(ws, "in-pack")).toBe(0);
  // Every object of the commit is still readable from the copy.
  expect(
    git(ws, ["rev-list", "--objects", "--missing=print", head]),
  ).not.toMatch(/^\?/m);
});
