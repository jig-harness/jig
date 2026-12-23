import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveMarkerSha } from "../../../packages/harness/src/skills/drive-pr/lib/status/reviewed-sha.ts";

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

describe("resolveMarkerSha", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "resolve-marker-"));
    sh(dir, "init", "-q", "--object-format=sha1");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("counts only commits when an abbreviation names multiple objects", async () => {
    // These fixed messages and blob contents give all three objects prefix f47f.
    const tree = sh(dir, "mktree");
    const commit = sh(dir, "commit-tree", tree, "-m", "fixture 427");
    const abbrev = commit.slice(0, 4);
    writeFileSync(join(dir, "blob"), "fixture 32747\n");
    const blob = sh(dir, "hash-object", "-w", "--no-filters", "blob");
    expect(
      sh(dir, "rev-parse", `--disambiguate=${abbrev}`).split("\n").sort(),
    ).toEqual([blob, commit].sort());
    expect(await resolveMarkerSha(abbrev, dir)).toBe(commit);

    const second = sh(dir, "commit-tree", tree, "-m", "fixture 438");
    expect(second.startsWith(abbrev)).toBe(true);
    expect(await resolveMarkerSha(abbrev, dir)).toBe("");
    expect(await resolveMarkerSha(blob.slice(0, 12), dir)).toBe("");
  });

  it("resolves an abbreviation as an object id, never as a ref of that name", async () => {
    sh(dir, "commit", "-q", "--allow-empty", "-m", "one");
    const first = sh(dir, "rev-parse", "HEAD");
    sh(dir, "commit", "-q", "--allow-empty", "-m", "two");
    const second = sh(dir, "rev-parse", "HEAD");
    const abbrev = first.slice(0, 10);
    // A branch spelled like the abbreviation points at another commit.
    sh(dir, "branch", abbrev, second);
    expect(await resolveMarkerSha(abbrev, dir)).toBe(first);
    sh(dir, "tag", "-a", abbrev, second, "-m", "annotation");
    const annotated = sh(dir, "rev-parse", `refs/tags/${abbrev}`);
    expect(await resolveMarkerSha(abbrev, dir)).toBe(first);
    expect(await resolveMarkerSha(annotated.slice(0, 12), dir)).toBe("");
    sh(dir, "tag", "deadbeef0", second);
    sh(dir, "branch", "deadbeef1", second);
    expect(await resolveMarkerSha("deadbeef0", dir)).toBe("");
    expect(await resolveMarkerSha("deadbeef1", dir)).toBe("");
  });

  it("returns nothing for a name that is not hex or an unknown prefix", async () => {
    sh(dir, "commit", "-q", "--allow-empty", "-m", "one");
    expect(await resolveMarkerSha("main", dir)).toBe("");
    expect(await resolveMarkerSha("deadbeef2", dir)).toBe("");
  });
});
