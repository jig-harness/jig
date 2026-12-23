import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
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
import {
  offlineGitEnv,
  readGitHistory,
  usableGitVersion,
} from "./git-history.ts";
import { DEFAULT_PROTOCOL } from "./protocol.ts";
import type { StudyResult } from "./report.ts";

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

function writeIn(dir: string, path: string, content: string): void {
  const full = join(dir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "main"], undefined, dir);
  git(["config", "user.name", "Test"], undefined, dir);
  git(["config", "user.email", "test@example.com"], undefined, dir);
}

function commitIn(dir: string, message: string, date: string): string {
  git(["add", "-A"], undefined, dir);
  git(["commit", "-q", "-m", message], date, dir);
  return git(["rev-parse", "HEAD"], undefined, dir);
}

function makeLines(prefix: string, count: number): string {
  return `${Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}`).join("\n")}\n`;
}

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-post-merge-")));
  initRepo(root);
  writeIn(root, ".gitattributes", "dist/** linguist-generated\n");
  writeIn(root, "a.txt", makeLines("base", 8));
  writeIn(root, "r.txt", makeLines("r", 3));
  writeIn(root, "ws.txt", "value = 1\n");
  writeIn(root, "dist/gen.js", makeLines("gen", 5));
  const base = commitIn(root, "feat: base (#1)", at());
  writeIn(
    root,
    "a.txt",
    `${makeLines("base", 8).split("\n").slice(6).join("\n")}new-1\nnew-2\n`,
  );
  commitIn(root, "fix: repair base (#2)", at());
  git(["checkout", "-q", "-b", "side"]);
  writeIn(
    root,
    "a.txt",
    `${makeLines("base", 8).split("\n").slice(6).join("\n")}new-1\nnew-2\n`,
  );
  writeIn(root, "c.txt", "c1\nc2\n");
  commitIn(root, "feat: side feature", at());
  git(["checkout", "-q", "main"]);
  writeIn(root, "b.txt", "b1\nb2\n");
  commitIn(root, "feat: rebase one (#3)", at());
  writeIn(root, "b.txt", "b2\nb3\n");
  commitIn(root, "feat: rebase two (#3)", at());
  git(
    ["merge", "--no-ff", "-q", "-m", "Merge pull request #4 from side", "side"],
    at(),
  );
  rmSync(join(root, "r.txt"));
  commitIn(
    root,
    `Revert "feat: base (#1)" (#5)\n\nThis reverts commit ${base}.\n`,
    at(),
  );
  writeIn(root, "a.txt", "new-1\nnew-2\nregen-1\n");
  commitIn(root, "fix: regenerate parser tables (#6)", at());
  writeIn(root, "dist/gen.js", "gen-new\n");
  commitIn(root, "fix: touch generated file (#7)", at());
  git(["mv", "b.txt", "b-renamed.txt"]);
  commitIn(root, "chore: rename b (#8)", at());
  writeIn(root, "ws.txt", "value  =  1\n");
  commitIn(root, "chore: whitespace (#9)", at());
  writeIn(root, "direct.txt", "d1\nd2\n");
  commitIn(root, "feat: direct commit without pr number", at());
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const CUT = parseMs("2026-03-01T00:00:00Z");

function runStudy(
  repo: string,
  args: string[] = [],
  env = withoutLeakyGitEnv(),
) {
  const result = spawnSync(
    process.execPath,
    [
      join(import.meta.dir, "study.ts"),
      "--repo",
      repo,
      "--until",
      isoFromMs(CUT),
      "--json",
      ...args,
    ],
    { env, timeout: 15_000 },
  );
  return {
    exitCode: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function study(repo: string, ...args: string[]): StudyResult {
  const result = runStudy(repo, args);
  expectSpawnExit(result, 0, "study of local Git history");
  return JSON.parse(result.stdout) as StudyResult;
}

describe("reading local git history", () => {
  it("maps squash, merge commit, rebase and direct commits from branch history", async () => {
    const history = await readGitHistory({ repo: root, until: CUT });
    expect(history.branch).toBe("main");
    const byId = new Map(history.changes.map((c) => [c.id, c]));
    expect(byId.get("pr#1")?.mapping).toBe("squash");
    expect(byId.get("pr#3")?.mapping).toBe("rebase");
    expect(byId.get("pr#3")?.commits).toHaveLength(2);
    expect(byId.get("pr#4")?.mapping).toBe("merge");
    expect(byId.get("pr#4")?.commitType).toBe("feat");
    expect(byId.get("pr#4")?.edits?.flatMap((e) => e.added)).toHaveLength(2);
    const rebase = byId.get("pr#3")?.edits ?? [];
    expect(rebase).toHaveLength(1);
    expect(rebase[0]?.path).toBe("b.txt");
    expect(rebase[0]?.added).toHaveLength(2);
    expect(rebase[0]?.removed).toHaveLength(0);
    const direct = history.changes.find((c) =>
      c.subject.includes("direct commit without pr number"),
    );
    expect(direct?.mapping).toBe("direct");
  });

  it("reads snapshot-declared derived paths and leaves them out of tracing", async () => {
    const history = await readGitHistory({ repo: root, until: CUT });
    expect(history.declaredLeftOutExactPaths).toContain("dist/gen.js");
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

  it("preserves pure rename transitions and ignores whitespace-only edits in analysis", async () => {
    const history = await readGitHistory({ repo: root, until: CUT });
    const rename = history.changes.find((c) => c.id === "pr#8");
    expect(rename?.mapping).toBe("squash");
    expect(rename?.edits).toEqual([
      {
        path: "b-renamed.txt",
        oldPath: "b.txt",
        added: [],
        removed: [],
        hunks: [],
      },
    ]);
    const analysis = analyze(history, DEFAULT_PROTOCOL);
    const wsTouches = (analysis.readings[0]?.pairs ?? []).filter(
      (p) => p.laterId === "pr#9" && p.matched > 0,
    );
    expect(wsTouches).toEqual([]);
  });

  it("reads only local files and leaves the repository untouched", async () => {
    const before = git(["status", "--porcelain"]);
    const history = await readGitHistory({ repo: root, until: CUT });
    expect(history.changes.length).toBeGreaterThan(0);
    expect(git(["status", "--porcelain"])).toBe(before);
  });
});

describe("hardened git-history boundaries and footman fixtures", () => {
  let scratch: string;

  beforeAll(() => {
    scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-pm-hard-")));
  });

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it("scores a named Repair-Origin from a squash message as a stated repair", () => {
    const repo = join(scratch, "repair-origin");
    initRepo(repo);
    writeIn(repo, "base.txt", makeLines("base", 10));
    commitIn(repo, "feat: base (#1)", "2026-01-01T00:00:00Z");
    writeIn(repo, "base.txt", "remaining\n");
    commitIn(
      repo,
      "fix: trim base (#2)\n\n* fix: trim base\n\nRepair-Origin: #1 (base probe)",
      "2026-01-02T00:00:00Z",
    );
    const rates = study(repo).readings[0]?.overall.rates;
    expect(rates?.["stated-repair"].over).toBe(1);
    expect(rates?.["candidate-type"].over).toBe(0);
  });

  it("reports the net tree when the branch begins with a rebased pull request", () => {
    const repo = join(scratch, "root-rebase");
    initRepo(repo);
    writeIn(repo, "transient.txt", "discarded\n");
    commitIn(repo, "feat: start (#1)", "2026-01-01T00:00:00Z");
    rmSync(join(repo, "transient.txt"));
    writeIn(repo, "base.txt", makeLines("base", 10));
    commitIn(repo, "feat: complete (#1)", "2026-01-02T00:00:00Z");
    writeIn(
      repo,
      "base.txt",
      makeLines("base", 10).split("\n").slice(5).join("\n"),
    );
    commitIn(repo, "fix: trim base (#2)", "2026-01-03T00:00:00Z");

    const result = study(repo);
    expect(result.mappings).toEqual({
      squash: 1,
      merge: 0,
      rebase: 1,
      direct: 0,
    });
    const small = result.readings[0]?.bands.find(
      (band) => band.band === "small",
    );
    expect(small?.rates["candidate-type"].over).toBe(1);
    expect(small?.den).toBe(2);
  });

  it("defaults to the local record of origin's trunk from a topic checkout", () => {
    const repo = join(scratch, "default-trunk");
    initRepo(repo);
    writeIn(repo, "trunk.txt", "on trunk\n");
    const trunk = commitIn(repo, "feat: trunk (#1)", "2026-01-01T00:00:00Z");
    git(["branch", "-m", "trunk"], undefined, repo);
    git(["update-ref", "refs/remotes/origin/trunk", trunk], undefined, repo);
    git(
      ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"],
      undefined,
      repo,
    );
    git(["checkout", "-q", "-b", "topic"], undefined, repo);
    writeIn(repo, "topic.txt", "only on topic\n");
    commitIn(repo, "feat: topic (#2)", "2026-01-02T00:00:00Z");

    const result = study(repo);
    expect(result.changes).toBe(1);
    expect(result.branch).toBe("origin/trunk");
    expect(study(repo, "--branch", "topic").changes).toBe(2);

    git(
      ["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"],
      undefined,
      repo,
    );
    const ambiguous = runStudy(repo);
    expectSpawnExit(ambiguous, 2, "study without a known integration branch");
    expect(ambiguous.stderr).toContain("--branch");
    expect(ambiguous.stdout).toBe("");
  });

  it("replays a backdated rename while excluding it from the scored cohort", () => {
    const repo = join(scratch, "backdated-rename");
    initRepo(repo);
    writeIn(repo, "base.txt", makeLines("base", 10));
    commitIn(repo, "feat: base (#1)", "2026-01-03T00:00:00Z");
    git(["mv", "base.txt", "moved.txt"], undefined, repo);
    commitIn(repo, "chore: rename base (#2)", "2026-01-01T00:00:00Z");
    writeIn(
      repo,
      "moved.txt",
      makeLines("base", 10).split("\n").slice(5).join("\n"),
    );
    commitIn(repo, "fix: trim moved lines (#3)", "2026-01-04T00:00:00Z");

    expect(study(repo).readings[0]?.overall.rates["candidate-type"].over).toBe(
      1,
    );
    const result = study(repo, "--since", "2026-01-02T00:00:00Z");
    expect(result.readings[0]?.overall.rates["candidate-type"]).toMatchObject({
      over: 1,
      den: 2,
    });
    expect(result.changes).toBe(2);
    expect(result.mappings.squash).toBe(2);
  });

  it("does not mistake removed pre-cohort lines for a cohort insertion", () => {
    const repo = join(scratch, "pre-cohort-lines");
    initRepo(repo);
    const earlier = makeLines("earlier", 5);
    const later = makeLines("later", 5);
    writeIn(repo, "base.txt", "anchor\n");
    commitIn(repo, "feat: earlier file (#1)", "2026-01-01T00:00:00Z");
    writeIn(repo, "base.txt", `${later}anchor\n`);
    commitIn(repo, "feat: cohort lines (#2)", "2026-01-03T00:00:00Z");
    writeIn(repo, "base.txt", `${earlier}${later}anchor\n`);
    commitIn(repo, "feat: backdated insertion (#3)", "2026-01-01T00:00:00Z");
    writeIn(repo, "base.txt", `${later}anchor\n`);
    commitIn(repo, "fix: remove earlier lines (#4)", "2026-01-04T00:00:00Z");

    const result = study(repo, "--since", "2026-01-02T00:00:00Z");
    expect(result.readings[0]?.overall.rates["candidate-type"]).toMatchObject({
      over: 0,
      den: 2,
    });
    expect(result.readings[0]?.overall.rates["any-revision"].over).toBe(0);
  });

  it("fails closed at the command boundary for a missing promisor blob", () => {
    const repo = join(scratch, "missing-promisor-blob");
    initRepo(repo);
    writeIn(repo, "missing.txt", "locally unavailable\n");
    commitIn(repo, "feat: missing blob (#1)", "2026-01-01T00:00:00Z");
    const blob = git(["rev-parse", "HEAD:missing.txt"], undefined, repo);
    git(
      ["config", "remote.origin.url", join(repo, "unavailable-origin")],
      undefined,
      repo,
    );
    git(["config", "remote.origin.promisor", "true"], undefined, repo);
    const trace = join(repo, ".git", "study-trace");
    const env = {
      ...withoutLeakyGitEnv(),
      GIT_ALLOW_PROTOCOL: "",
      GIT_TRACE: trace,
    };

    const complete = runStudy(repo, [], env);
    expectSpawnExit(
      complete,
      0,
      "complete repository with transports disabled",
    );
    expect(JSON.parse(complete.stdout)).toMatchObject({ changes: 1 });

    rmSync(join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    const incomplete = runStudy(repo, [], env);
    expectSpawnExit(incomplete, 2, "repository missing a promisor blob");
    expect(incomplete.stderr).toContain(blob);
    expect(readFileSync(trace, "utf8")).not.toMatch(/run_command:.*\bfetch\b/);
    expect(incomplete.stdout).toBe("");
  });

  it("follows lines across pure and edited renames without counting the pure rename as a revision", async () => {
    const repo = join(scratch, "rename-repo");
    initRepo(repo);
    const t0 = isoFromMs(parseMs("2026-01-01T00:00:00Z"));
    const t1 = isoFromMs(parseMs("2026-01-02T00:00:00Z"));
    const t2 = isoFromMs(parseMs("2026-01-03T00:00:00Z"));
    const t3 = isoFromMs(parseMs("2026-01-04T00:00:00Z"));
    const t4 = isoFromMs(parseMs("2026-01-05T00:00:00Z"));
    writeIn(repo, "orig.txt", makeLines("line", 16));
    commitIn(repo, "feat: add 16 lines (#1)", t0);
    git(["mv", "orig.txt", "moved.txt"], undefined, repo);
    commitIn(repo, "chore: pure rename (#2)", t1);
    writeIn(
      repo,
      "moved.txt",
      makeLines("line", 16).split("\n").slice(5).join("\n"),
    );
    commitIn(repo, "fix: remove five moved lines (#3)", t2);
    // Edited rename (>50% similarity): removes 4 of the 11 remaining lines while renaming:
    git(["rm", "-q", "moved.txt"], undefined, repo);
    writeIn(
      repo,
      "edited-moved.txt",
      `${makeLines("line", 16).split("\n").slice(9).join("\n")}extra-1\n`,
    );
    commitIn(repo, "fix: edited rename removing four lines (#4)", t3);
    // Follow-up fix removes 3 of the surviving lines at the new path:
    writeIn(
      repo,
      "edited-moved.txt",
      `${makeLines("line", 16).split("\n").slice(12).join("\n")}extra-1\n`,
    );
    commitIn(repo, "fix: remove surviving lines after edited rename (#5)", t4);

    const history = await readGitHistory({
      repo,
      until: parseMs("2026-03-01T00:00:00Z"),
    });
    const editedRename = history.changes.find((c) => c.id === "pr#4");
    expect(editedRename?.edits?.[0]?.oldPath).toBe("moved.txt");
    expect(editedRename?.edits?.[0]?.path).toBe("edited-moved.txt");
    const analysis = analyze(history, DEFAULT_PROTOCOL);
    const flagged = (analysis.readings[0]?.pairs ?? []).filter(
      (p) => p.group === "flagged",
    );
    expect(
      flagged.map((p) => `${p.baseId}->${p.laterId}:${p.matched}`),
    ).toEqual(["pr#1->pr#3:5", "pr#1->pr#4:4", "pr#1->pr#5:3"]);
    const renameRevision = (analysis.readings[0]?.pairs ?? []).filter(
      (p) => p.laterId === "pr#2" && p.matched > 0,
    );
    expect(renameRevision).toEqual([]);
  });

  it("keeps five still-open windows open with 0% coverage while keeping an observed candidate in low bound", async () => {
    const repo = join(scratch, "open-five");
    initRepo(repo);
    writeIn(repo, "f1.txt", makeLines("a", 12));
    commitIn(repo, "feat: first (#1)", "2026-02-20T00:00:00Z");
    writeIn(repo, "f1.txt", makeLines("a", 12).split("\n").slice(6).join("\n"));
    commitIn(repo, "fix: repair first (#2)", "2026-02-21T00:00:00Z");
    writeIn(repo, "f3.txt", makeLines("c", 6));
    commitIn(repo, "feat: third (#3)", "2026-02-22T00:00:00Z");
    writeIn(repo, "f4.txt", makeLines("d", 6));
    commitIn(repo, "feat: fourth (#4)", "2026-02-23T00:00:00Z");
    writeIn(repo, "f5.txt", makeLines("e", 6));
    commitIn(repo, "feat: fifth (#5)", "2026-02-24T00:00:00Z");

    const history = await readGitHistory({
      repo,
      until: parseMs("2026-02-25T00:00:00Z"),
    });
    const analysis = analyze(history, DEFAULT_PROTOCOL);
    const rate = analysis.readings[0]?.overall.rates["candidate-type"];
    expect(rate?.den).toBe(5);
    expect(rate?.over).toBe(1);
    expect(rate?.open).toBe(5);
    expect(rate?.low).toBeCloseTo(0.2);
    expect(rate?.high).toBe(1);
    expect(rate?.coverage).toBe(0);
  });

  it("disables textconv drivers, checks git version, and sets offline env", async () => {
    const env = offlineGitEnv();
    expect(env.GIT_NO_LAZY_FETCH).toBe("1");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(usableGitVersion("git version 2.44.9")).toBeNull();
    expect(usableGitVersion("git version 2.45.0")).toBe("2.45.0");

    const repo = join(scratch, "textconv-repo");
    initRepo(repo);
    const marker = join(scratch, "textconv-ran");
    const driver = join(scratch, "driver.sh");
    writeFileSync(driver, `#!/bin/sh\necho ran > "${marker}"\necho FAKE\n`);
    chmodSync(driver, 0o755);
    git(["config", "diff.evil.textconv", driver], undefined, repo);
    writeIn(repo, ".gitattributes", "*.dat diff=evil\n");
    writeIn(repo, "file.dat", "real-1\nreal-2\nreal-3\n");
    commitIn(repo, "feat: data (#1)", "2026-01-01T00:00:00Z");

    const history = await readGitHistory({
      repo,
      until: parseMs("2026-03-01T00:00:00Z"),
    });
    expect(existsSync(marker)).toBe(false);
    expect(history.changes).toHaveLength(1);
  });

  it("rejects flag-like or invalid branch names and shallow repositories", async () => {
    await expect(
      readGitHistory({ repo: root, branch: "--format=evil", until: CUT }),
    ).rejects.toThrow(/invalid branch/);
    await expect(
      readGitHistory({ repo: root, branch: "HEAD~1..HEAD", until: CUT }),
    ).rejects.toThrow(/cannot resolve branch/);

    const shallow = join(scratch, "shallow-clone");
    git(
      ["clone", "-q", "--depth", "1", `file://${root}`, shallow],
      undefined,
      scratch,
    );
    await expect(readGitHistory({ repo: shallow, until: CUT })).rejects.toThrow(
      /shallow/,
    );
  });

  it("resolves nested snapshot .gitattributes with overrides, ignores dirty working tree, and works from subdirectories", async () => {
    const repo = join(scratch, "attr-repo");
    initRepo(repo);
    writeIn(
      repo,
      "sub/.gitattributes",
      "*.gen linguist-generated\nkeep.gen -linguist-generated\n",
    );
    writeIn(repo, "sub/drop.gen", "g1\ng2\ng3\n");
    writeIn(repo, "sub/keep.gen", "k1\nk2\nk3\n");
    commitIn(repo, "feat: nested attrs (#1)", "2026-01-01T00:00:00Z");
    // Uncommitted working tree change must NOT alter the committed snapshot exclusions:
    writeIn(repo, "sub/.gitattributes", "*.gen -linguist-generated\n");

    const history = await readGitHistory({
      repo: join(repo, "sub"),
      until: parseMs("2026-03-01T00:00:00Z"),
    });
    expect(history.declaredLeftOutExactPaths).toContain("sub/drop.gen");
    expect(history.declaredLeftOutExactPaths).not.toContain("sub/keep.gen");
  });

  it("handles framing bytes in messages/files, special filenames, rebase date cuts, and merge side types", async () => {
    const repo = join(scratch, "edge-repo");
    initRepo(repo);
    const specialName = ' lead "quote" \\slash .txt';
    writeIn(repo, specialName, "one\x1etwo\x1fthree\nline-2\nline-3\nline-4\n");
    commitIn(
      repo,
      "feat: message with \x1e and \x1f (#1)",
      "2026-01-01T00:00:00Z",
    );
    // Rebase unit straddling --since (commit 1 on Jan 4, commit 2 on Jan 6):
    writeIn(repo, "reb.txt", "r1\nr2\n");
    commitIn(repo, "fix: rebase part 1 (#2)", "2026-01-04T00:00:00Z");
    writeIn(repo, "reb.txt", "r1\nr2\nr3\n");
    commitIn(repo, "fix: rebase part 2 (#2)", "2026-01-06T00:00:00Z");

    // Merge commit whose wrapper subject lacks a type, with a fix: side branch:
    git(["checkout", "-q", "-b", "fix-side"], undefined, repo);
    writeIn(repo, specialName, "line-4\n");
    commitIn(
      repo,
      "fix: trim special file\n\nRepair-Origin: #1 (bisect)",
      "2026-01-07T00:00:00Z",
    );
    git(["checkout", "-q", "main"], undefined, repo);
    git(
      [
        "merge",
        "--no-ff",
        "-q",
        "-m",
        "Merge pull request #3 from fix-side",
        "fix-side",
      ],
      "2026-01-08T00:00:00Z",
      repo,
    );

    // --since between commit 1 and commit 2 keeps the whole rebase unit:
    const afterSince = await readGitHistory({
      repo,
      since: parseMs("2026-01-05T00:00:00Z"),
      until: parseMs("2026-03-01T00:00:00Z"),
    });
    const rebaseUnit = afterSince.changes.find((c) => c.id === "pr#2");
    expect(rebaseUnit?.mapping).toBe("rebase");
    expect(rebaseUnit?.commits).toHaveLength(2);
    expect(rebaseUnit?.commitType).toBe("fix");

    // --until between commit 1 and commit 2 excludes the incomplete rebase unit:
    const beforeComplete = await readGitHistory({
      repo,
      until: parseMs("2026-01-05T00:00:00Z"),
    });
    expect(beforeComplete.changes.find((c) => c.id === "pr#2")).toBeUndefined();

    // Full history: special filename matched and merge commit inherited `fix`:
    const full = await readGitHistory({
      repo,
      until: parseMs("2026-03-01T00:00:00Z"),
    });
    const mergeUnit = full.changes.find((c) => c.id === "pr#3");
    expect(mergeUnit?.commitType).toBe("fix");
    expect(full.changes[0]?.edits?.some((e) => e.path === specialName)).toBe(
      true,
    );
    const analysis = analyze(full, DEFAULT_PROTOCOL);
    expect(analysis.readings[0]?.overall.rates["stated-repair"].over).toBe(1);
    expect(analysis.readings[0]?.overall.rates["candidate-type"].over).toBe(0);
  });

  it("aborts cleanly when signal is cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      readGitHistory({ repo: root, until: CUT, signal: controller.signal }),
    ).rejects.toThrow(/cancelled/);
  });
});
