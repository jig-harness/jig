import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../plugin/shared/guarded-git-spawn.ts";
import { isoFromMs, parseMs } from "../../plugin/shared/time.ts";
import { DAY, analyze } from "./analysis.ts";
import { readGitHistory } from "./git-history.ts";
import { DEFAULT_PROTOCOL } from "./protocol.ts";

let root: string;
const baseMs = parseMs("2026-01-01T00:00:00Z");
let step = 0;

function at(): string {
  const value = isoFromMs(baseMs + step * DAY);
  step++;
  return value;
}

function git(args: string[], date?: string, cwd = root): string {
  const env = {
    ...withoutLeakyGitEnv(),
    ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
  };
  const result = spawnSync("git", args, { cwd, env });
  expectSpawnExit(
    {
      exitCode: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
    },
    0,
    `git ${args.join(" ")}`,
  );
  return result.stdout.trim();
}

function write(path: string, content: string): void {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function commit(message: string, date = at()): string {
  git(["add", "-A"]);
  git(["commit", "-q", "-m", message], date);
  return git(["rev-parse", "HEAD"]);
}

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-post-merge-")));
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@example.com"]);
  const lines = (prefix: string, count: number) =>
    `${Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}`).join("\n")}\n`;
  write(".gitattributes", "dist/** linguist-generated\n");
  write("a.txt", lines("base", 8));
  write("r.txt", lines("r", 3));
  write("ws.txt", "value = 1\n");
  write("dist/gen.js", lines("gen", 5));
  const base = commit("feat: base (#1)");
  write(
    "a.txt",
    `${lines("base", 8).split("\n").slice(6).join("\n")}new-1\nnew-2\n`,
  );
  commit("fix: repair base (#2)");
  git(["checkout", "-q", "-b", "side"]);
  write(
    "a.txt",
    `${lines("base", 8).split("\n").slice(6).join("\n")}new-1\nnew-2\n`,
  );
  write("c.txt", "c1\nc2\n");
  commit("feat: side feature");
  git(["checkout", "-q", "main"]);
  write("b.txt", "b1\nb2\n");
  commit("feat: rebase one (#3)");
  write("b.txt", "b2\nb3\n");
  commit("feat: rebase two (#3)");
  git(
    ["merge", "--no-ff", "-q", "-m", "Merge pull request #4 from side", "side"],
    at(),
  );
  rmSync(join(root, "r.txt"));
  commit(`Revert "feat: base (#1)" (#5)\n\nThis reverts commit ${base}.\n`);
  write("a.txt", "new-1\nnew-2\nregen-1\n");
  commit("fix: regenerate parser tables (#6)");
  write("dist/gen.js", "gen-new\n");
  commit("fix: touch generated file (#7)");
  git(["mv", "b.txt", "b-renamed.txt"]);
  commit("chore: rename b (#8)");
  write("ws.txt", "value  =  1\n");
  commit("chore: whitespace (#9)");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const CUT = parseMs("2026-03-01T00:00:00Z");

describe("reading local git history", () => {
  it("maps squash, merge commit and rebase merges from branch history", async () => {
    const history = await readGitHistory({ repo: root, until: CUT });
    expect(history.branch).toBe("main");
    const byId = new Map(history.changes.map((c) => [c.id, c]));
    expect(byId.get("pr#1")?.mapping).toBe("squash");
    expect(byId.get("pr#3")?.mapping).toBe("rebase");
    expect(byId.get("pr#3")?.commits).toHaveLength(2);
    expect(byId.get("pr#4")?.mapping).toBe("merge");
    expect(byId.get("pr#4")?.edits?.flatMap((e) => e.added)).toHaveLength(2);
    const rebase = byId.get("pr#3")?.edits ?? [];
    expect(rebase).toHaveLength(1);
    expect(rebase[0]?.path).toBe("b.txt");
    expect(rebase[0]?.added).toHaveLength(2);
    expect(rebase[0]?.removed).toHaveLength(0);
  });

  it("reads repository-declared derived paths and leaves them out of tracing", async () => {
    const history = await readGitHistory({ repo: root, until: CUT });
    expect(history.declaredLeftOutPaths).toContain("dist/**");
    const analysis = analyze(history, DEFAULT_PROTOCOL);
    const flagged = (analysis.readings[0]?.pairs ?? []).filter(
      (p) => p.group === "flagged" && p.baseId === "pr#1",
    );
    expect(flagged.map((p) => p.laterId)).toEqual(["pr#2"]);
    const touchedGenerated = (analysis.readings[0]?.pairs ?? []).filter(
      (p) => p.laterId === "pr#7" && p.matched > 0,
    );
    expect(touchedGenerated).toEqual([]);
  });

  it("leaves a mechanical regeneration out of repairs and tracing", async () => {
    const history = await readGitHistory({ repo: root, until: CUT });
    const analysis = analyze(history, DEFAULT_PROTOCOL);
    const mechanical = (analysis.readings[0]?.pairs ?? []).filter(
      (p) => p.laterId === "pr#6",
    );
    expect(mechanical).toEqual([]);
  });

  it("resolves a stated revert by the commit it names", async () => {
    const history = await readGitHistory({ repo: root, until: CUT });
    const revert = history.changes.find((c) => c.id === "pr#5");
    expect(revert?.reverts).toMatch(/^[0-9a-f]{40}$/);
    const analysis = analyze(history, DEFAULT_PROTOCOL);
    expect(analysis.unmatched.reverts).toEqual([]);
    const band = analysis.readings[0]?.overall;
    expect(band?.rates["stated-revert"].over).toBe(1);
  });

  it("records a rename with no line changes and a whitespace-only diff", async () => {
    const history = await readGitHistory({ repo: root, until: CUT });
    const rename = history.changes.find((c) => c.id === "pr#8");
    expect(rename?.mapping).toBe("squash");
    expect(rename?.edits).toEqual([]);
    const whitespace = history.changes.find((c) => c.id === "pr#9");
    expect(whitespace?.edits).toEqual([]);
  });

  it("reads only local files and leaves the repository untouched", async () => {
    const before = git(["status", "--porcelain"]);
    const history = await readGitHistory({ repo: root, until: CUT });
    expect(history.changes.length).toBeGreaterThan(0);
    expect(git(["status", "--porcelain"])).toBe(before);
  });
});
