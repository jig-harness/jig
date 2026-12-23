import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { reviewerPosition } from "../../../packages/harness/src/skills/drive-pr/lib/reviewer-position.ts";

function sh(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
      GIT_AUTHOR_DATE: "1700000000 +0000",
      GIT_COMMITTER_DATE: "1700000000 +0000",
    },
  });
  expectSpawnExit(p, 0);
  return p.stdout.toString().trim();
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "reviewer-position-"));
  sh(dir, "init", "-q", "--object-format=sha1");
  return dir;
}

describe("reviewerPosition", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeRepo();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps a unique commit prefix usable when a non-commit object shares it", () => {
    // These fixed messages and blob contents give the commit and blob prefix f47f.
    const tree = sh(dir, "mktree");
    const commit = sh(dir, "commit-tree", tree, "-m", "fixture 427");
    const abbrev = commit.slice(0, 4);
    writeFileSync(join(dir, "blob"), "fixture 32747\n");
    const blob = sh(dir, "hash-object", "-w", "--no-filters", "blob");
    expect(
      sh(dir, "rev-parse", `--disambiguate=${abbrev}`).split("\n").sort(),
    ).toEqual([blob, commit].sort());

    expect(reviewerPosition(abbrev, commit, dir)).toBe("at");
    expect(reviewerPosition(commit, abbrev, dir)).toBe("at");
  });

  it("re-checks abbreviated prefixes after another commit makes them ambiguous", () => {
    const tree = sh(dir, "mktree");
    const first = sh(dir, "commit-tree", tree, "-m", "fixture 427");
    const child = sh(dir, "commit-tree", tree, "-p", first, "-m", "child");
    const abbrev = first.slice(0, 4);

    expect(reviewerPosition(abbrev, first, dir)).toBe("at");
    expect(reviewerPosition(first, abbrev, dir)).toBe("at");
    expect(reviewerPosition(child, abbrev, dir)).toBe("behind");

    const second = sh(dir, "commit-tree", tree, "-m", "fixture 438");
    expect(second.startsWith(abbrev)).toBe(true);

    expect(reviewerPosition(abbrev, first, dir)).toBe("unknown");
    expect(reviewerPosition(first, abbrev, dir)).toBe("past");
    expect(reviewerPosition(child, abbrev, dir)).toBe("past");
    // Full commit IDs remain valid and unambiguous after the prefix collides.
    expect(reviewerPosition(child, first, dir)).toBe("behind");
    expect(reviewerPosition(first.toUpperCase(), first, dir)).toBe("at");
  });
});

describe("reviewerPosition boundaries", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeRepo();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("leaves ref-only spellings, tag objects and ambiguous prefixes unknown", () => {
    const tree = sh(dir, "mktree");
    const first = sh(dir, "commit-tree", tree, "-m", "fixture 427");
    const second = sh(dir, "commit-tree", tree, "-m", "fixture 438");
    const abbrev = first.slice(0, 4);
    expect(second.startsWith(abbrev)).toBe(true);

    // Ambiguous commit prefix: the marker names no single commit.
    expect(reviewerPosition(abbrev, first, dir)).toBe("unknown");
    expect(reviewerPosition(first, abbrev, dir)).toBe("past");

    // Ref-only spellings resolve through no ref name at all.
    sh(dir, "branch", "reviewed-branch", second);
    sh(dir, "tag", "lightweight-tag", second);
    expect(reviewerPosition("reviewed-branch", first, dir)).toBe("unknown");
    expect(reviewerPosition("lightweight-tag", first, dir)).toBe("unknown");
    expect(reviewerPosition(first, "reviewed-branch", dir)).toBe("past");

    // A tag object names a commit only after peeling, which is refused.
    sh(dir, "tag", "-a", "annotated-tag", second, "-m", "annotation");
    const tagObject = sh(dir, "rev-parse", "refs/tags/annotated-tag");
    expect(reviewerPosition(tagObject, first, dir)).toBe("unknown");
    expect(reviewerPosition(tagObject.slice(0, 12), first, dir)).toBe(
      "unknown",
    );
    expect(reviewerPosition(first, tagObject, dir)).toBe("past");
  });

  it("positions equal, older and rewritten commits", () => {
    const tree = sh(dir, "mktree");
    const parent = sh(dir, "commit-tree", tree, "-m", "one");
    const child = sh(dir, "commit-tree", tree, "-p", parent, "-m", "two");
    const rewritten = sh(dir, "commit-tree", tree, "-m", "three");

    expect(reviewerPosition(child, child, dir)).toBe("at");
    // The reviewed head is strictly before the fix marker.
    expect(reviewerPosition(child, parent, dir)).toBe("behind");
    // Ahead or rewritten away: neither is a marker the reviewer has seen.
    expect(reviewerPosition(parent, child, dir)).toBe("past");
    expect(reviewerPosition(rewritten, child, dir)).toBe("past");
    expect(reviewerPosition(child, rewritten, dir)).toBe("past");
  });
});
