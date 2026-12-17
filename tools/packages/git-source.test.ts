import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../plugin/artifact.ts";
import { mergeBase, revisionSource } from "./git-source.ts";
import { commitAll } from "./scratch-workspace.ts";

let repo: string;
let first: string;
beforeAll(() => {
  repo = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-git-source-")));
  git(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "a.txt"), "alpha\n");
  first = commitAll(repo, "first");
  git(repo, ["checkout", "-q", "--orphan", "other"]);
  writeFileSync(join(repo, "b.txt"), "beta\n");
  git(repo, ["add", "-A"]);
  commitAll(repo, "unrelated");
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

test("a file absent from the tree is undefined; one in the tree is read", () => {
  const source = revisionSource(repo, first);
  expect(source.read("a.txt")).toBe("alpha\n");
  expect(source.read("missing.txt")).toBeUndefined();
});

test("a file that is listed but cannot be read is an error, not absent", () => {
  const blob = git(repo, ["rev-parse", `${first}:a.txt`]).trim();
  const source = revisionSource(repo, first);
  expect(source.files()).toContain("a.txt");
  // A packed or loose object that has gone missing: git show fails, the listing does not.
  const object = join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2));
  const gone = `${object}.away`;
  renameSync(object, gone);
  try {
    expect(() => source.read("a.txt")).toThrow();
  } finally {
    renameSync(gone, object);
  }
});

test("only exit status 1 means no common ancestor; another failure carries git's message", () => {
  expect(mergeBase(repo, "main")).toBeUndefined();
  expect(() => mergeBase(repo, "no-such-ref")).toThrow(
    /merge-base HEAD no-such-ref exited 128/,
  );
  expect(() => mergeBase(join(repo, "nowhere"), "main")).toThrow();
});
