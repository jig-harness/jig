import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { withoutLeakyGitEnv } from "../../plugin/shared/guarded-git-spawn.ts";
import { isoFromMs, parseMs } from "../../plugin/shared/time.ts";
import { DAY, analyze } from "./analysis.ts";
import {
  offlineGitEnv,
  readGitHistory,
  usableGitVersion,
} from "./git-history.ts";
import { DEFAULT_PROTOCOL } from "./protocol.ts";
import {
  commitIn,
  CUT,
  gitIn,
  initRepo,
  runStudy,
  writeIn,
} from "./git-history-test-fixture.ts";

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
  return gitIn(args, date, cwd);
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

  it("shows named, unknown and missing origin shares beside every rate", () => {
    const repo = join(scratch, "repair-origin-coverage");
    initRepo(repo);
    writeIn(repo, "base.txt", makeLines("base", 10));
    commitIn(repo, "feat: base (#1)", "2026-01-01T00:00:00Z");
    const fixes = ["#1 (base probe)", "none", "unknown", null, "#1"];
    for (const [i, origin] of fixes.entries()) {
      writeIn(repo, "base.txt", "version " + i + "\n");
      const message =
        "fix: repair (#" +
        (i + 2) +
        ")" +
        (origin === null ? "" : "\n\nRepair-Origin: " + origin);
      commitIn(repo, message, "2026-01-0" + (i + 2) + "T00:00:00Z");
    }
    const result = study(repo);
    expect(result.readings[0]?.overall.rates["stated-repair"].over).toBe(1);
    expect(result.repairOrigins).toEqual({
      total: 5,
      change: 1,
      none: 1,
      unknown: 1,
      missing: 1,
      malformed: 1,
      namedShare: 0.2,
      unknownShare: 0.2,
      missingShare: 0.2,
    });
    const text = runStudy(repo, ["--text"]).stdout;
    const rates = text
      .split("\n")
      .filter((line) => /\bover; bounds |median .* over/.test(line));
    expect(rates.length).toBeGreaterThan(10);
    for (const line of rates) {
      expect(line).toContain("named 1/5 (20%)");
      expect(line).toContain("unknown 1/5 (20%)");
      expect(line).toContain("missing 1/5 (20%)");
    }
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

it("reports the fix whose hand-written squash dropped its branch's origin", () => {
  const repo = join(root, "origin-backfill");
  initRepo(repo);
  writeIn(repo, "feature.txt", "introduced\n");
  commitIn(repo, "feat: example (#1)", at());
  git(["switch", "-q", "-c", "fix-branch"], undefined, repo);
  writeIn(repo, "feature.txt", "repaired\n");
  commitIn(repo, "fix: repair\n\nRepair-Origin: #1 (base probe)", at());
  git(["switch", "-q", "main"], undefined, repo);
  git(["merge", "--squash", "fix-branch"], undefined, repo);
  const landed = commitIn(
    repo,
    "fix: repair (#2)\n\nA hand-written message.",
    at(),
  );
  const before = runStudy(repo, ["--origins-only", "--text"]);
  expectSpawnExit(
    before,
    0,
    "missing origins are findings in a successful report",
  );
  expect(before.stdout).toContain(landed + " fix: repair (#2) (missing)");
  expect(before.stdout).toContain("Repair-Origin-For:");
  expect(study(repo).repairOrigins).toMatchObject({ change: 0, missing: 1 });

  writeIn(repo, "note.txt", "The base reproduced the defect.\n");
  git(
    ["remote", "add", "origin", "https://github.com/example/project.git"],
    undefined,
    repo,
  );
  const link = "https://github.com/example/project/pull/1";
  commitIn(
    repo,
    [
      "chore: record repair origin (#3)",
      "",
      "Repair-Origin-For: " + landed,
      "Repair-Origin: " + link + " (reproduced\n  on the base)",
    ].join("\n"),
    at(),
  );
  const after = study(repo, "--repository", "example/project");
  expect(after.repairOrigins).toMatchObject({
    change: 1,
    total: 1,
    missing: 0,
    namedShare: 1,
  });
  expect(after.readings[0]?.overall.rates["stated-repair"].over).toBe(1);
  expect(after.repairOriginGaps).toEqual([]);
  expect(
    study(
      repo,
      "--until",
      git(["show", "-s", "--format=%cI", landed], undefined, repo),
    ).repairOrigins,
  ).toMatchObject({ change: 0, missing: 1 });
});

it("shows named, unknown and missing shares on every rate for the chosen commits", () => {
  const repo = join(root, "origin-cohort");
  initRepo(repo);
  writeIn(repo, "a.txt", "base\n");
  commitIn(repo, "feat: start (#1)", at());
  const messages = [
    "fix: named (#2)\n\nRepair-Origin: #1 (base probe)",
    "fix: unknown (#3)\n\nRepair-Origin: unknown",
    "fix: omitted (#4)",
    "fix: none (#5)\n\nRepair-Origin: none",
    "fix: malformed (#6)\n\nRepair-Origin: someday",
    "fix: repeated (#7)\n\nRepair-Origin: none\nRepair-Origin: unknown",
    "feat: another change (#8)",
    "fix: outside the sample (#9)",
  ];
  const shas = messages.map((message, index) => {
    writeIn(repo, "a.txt", "change " + index + "\n");
    return commitIn(repo, message, at());
  });
  const selected = join(root, "origin-cohort.txt");
  writeFileSync(selected, shas.slice(0, -1).join("\n") + "\n");
  const cohort = study(repo, "--cohort", selected);
  expect(cohort.changes).toBe(7);
  expect(cohort.repairOrigins).toMatchObject({
    total: 6,
    change: 1,
    none: 1,
    unknown: 1,
    missing: 1,
    malformed: 2,
    namedShare: 1 / 6,
    unknownShare: 1 / 6,
    missingShare: 1 / 6,
  });
  expect(cohort.repairOriginGaps.map(({ commit }) => commit)).toEqual(
    shas.filter((_, index) => [2, 4, 5].includes(index)),
  );
  const output = runStudy(repo, ["--cohort", selected, "--text"]);
  expectSpawnExit(output, 0, "coverage gaps leave the report successful");
  expectRateCoverage(
    output.stdout,
    "unknown 1/6 (16.67%), missing 1/6 (16.67%), named 1/6 (16.67%)",
  );

  writeFileSync(selected, shas[6] + "\n");
  const zero = runStudy(repo, ["--cohort", selected, "--text"]);
  expectSpawnExit(zero, 0, "a sample without fix commits is valid");
  expect(study(repo, "--cohort", selected).repairOrigins).toMatchObject({
    total: 0,
    namedShare: null,
    unknownShare: null,
    missingShare: null,
  });
  expectRateCoverage(
    zero.stdout,
    "unknown 0/0, missing 0/0, named 0/0 (no fixes)",
  );
});

function expectRateCoverage(output: string, shares: string) {
  const labels = [
    "stated revert:",
    "stated repair:",
    "candidate repair (declared commit type) [unadjudicated]:",
    "candidate repair (title or label fallback) [unadjudicated]:",
    "planned follow-up (expected work, not a repair):",
    "any later revision:",
    "share of a change's lines touched by any later revision:",
  ];
  for (const label of labels) {
    // The sample has one nonempty size band and an overall row for each of the two windows.
    const rows = output
      .split("\n")
      .filter((line) => line.trimStart().startsWith(label));
    expect(rows).toHaveLength(4);
    for (const row of rows)
      expect(row).toEndWith("fix origins in study: " + shares);
  }
}

it.each(["merge", "rebase"] as const)(
  "reads a correction inside a %s landing in branch order",
  (shape) => {
    const repo = join(root, "origin-correction-" + shape);
    initRepo(repo);
    writeIn(repo, "a.txt", "introduced\n");
    commitIn(repo, "feat: base (#1)", at());
    writeIn(repo, "a.txt", "fixed\n");
    const fix = commitIn(repo, "fix: repair (#2)", at());
    if (shape === "merge")
      git(["switch", "-q", "-c", "correction"], undefined, repo);
    writeIn(repo, "origin.md", "record origin\n");
    commitIn(
      repo,
      `chore: record origin (#3)\n\nRepair-Origin-For: ${fix}\nRepair-Origin: #1 (base probe)`,
      at(),
    );
    writeIn(repo, "readme.md", "documentation\n");
    commitIn(repo, "chore: carry the note (#3)", at());
    writeIn(repo, "origin.md", "also record a second statement\n");
    commitIn(
      repo,
      `chore: record another origin (#3)\n\nRepair-Origin-For: ${fix}\nRepair-Origin: none`,
      at(),
    );
    writeIn(repo, "readme.md", "final documentation\n");
    commitIn(repo, "chore: finish the note (#3)", at());
    if (shape === "merge") {
      git(["switch", "-q", "main"], undefined, repo);
      git(
        [
          "merge",
          "--no-ff",
          "-qm",
          "Merge pull request #3 from correction",
          "correction",
        ],
        at(),
        repo,
      );
    }
    expect(study(repo).repairOrigins).toMatchObject({
      total: 1,
      change: 1,
      none: 0,
      missing: 0,
    });
  },
);

it("ignores an origin beside a shortened correction target", async () => {
  const repo = join(root, "origin-short-correction");
  initRepo(repo);
  writeIn(repo, "a.txt", "introduced\n");
  commitIn(repo, "feat: base (#1)", at());
  writeIn(repo, "a.txt", "fixed\n");
  const fix = commitIn(repo, "fix: repair (#2)", at());
  writeIn(repo, "origin.md", "record origin\n");
  commitIn(
    repo,
    `chore: record origin (#3)\n\nRepair-Origin-For: ${fix.slice(0, 12)}\nRepair-Origin: #1 (base probe)`,
    at(),
  );
  const history = await readGitHistory({ repo, until: CUT });
  expect(
    history.changes.find(({ id }) => id === "pr#3")?.repairs,
  ).toBeUndefined();
  expect(study(repo).repairOriginGaps.map(({ commit }) => commit)).toEqual([
    fix,
  ]);
});

it("matches a pull request link by forge and repository", () => {
  const repo = join(root, "origin-forge");
  initRepo(repo);
  git(
    ["remote", "add", "origin", "https://git.example.com/example/project.git"],
    undefined,
    repo,
  );
  writeIn(repo, "a.txt", "introduced\n");
  commitIn(repo, "feat: base (#1)", at());
  writeIn(repo, "a.txt", "fixed\n");
  commitIn(
    repo,
    "fix: foreign link (#2)\n\nRepair-Origin: https://github.com/example/project/pull/1 (different forge)",
    at(),
  );
  writeIn(repo, "a.txt", "fixed again\n");
  commitIn(
    repo,
    "fix: local link (#3)\n\nRepair-Origin: https://git.example.com/example/project/pull/1 (base probe)",
    at(),
  );
  const result = study(repo, "--repository", "example/project");
  expect(result.repairOriginIssues.map(({ detail }) => detail)).toEqual([
    "Repair-Origin: https://github.com/example/project/pull/1 does not name an earlier landed change",
  ]);
  expect(result.repairOrigins).toMatchObject({
    total: 2,
    change: 1,
    malformed: 1,
  });
  expect(result.readings[0]?.overall.rates["stated-repair"].over).toBe(1);
});

it("omits uncollected edits and preserves collected empty edits", async () => {
  const repo = join(root, "origin-edits");
  initRepo(repo);
  git(["commit", "-q", "--allow-empty", "-m", "fix: empty"], at(), repo);
  const metadata = await readGitHistory({
    repo,
    until: CUT,
    metadataOnly: true,
  });
  const collected = await readGitHistory({ repo, until: CUT });
  expect(metadata.changes[0]).not.toHaveProperty("edits");
  expect(collected.changes[0]?.edits).toEqual([]);
});

it.each(["merge", "rebase"] as const)(
  "counts a fix with another commit type in a %s landing",
  (shape) => {
    const repo = join(root, "mixed-origin-" + shape);
    initRepo(repo);
    writeIn(repo, "a.txt", "introduced\n");
    commitIn(repo, "feat: base (#1)", at());
    if (shape === "merge")
      git(["switch", "-q", "-c", "repair"], undefined, repo);
    writeIn(repo, "a.txt", "fixed\n");
    commitIn(repo, "fix: repair (#2)", at());
    writeIn(repo, "test.txt", "test\n");
    let landed = commitIn(repo, "test: cover repair (#2)", at());
    if (shape === "merge") {
      git(["switch", "-q", "main"], undefined, repo);
      git(
        [
          "merge",
          "--no-ff",
          "-qm",
          "Merge pull request #2 from repair",
          "repair",
        ],
        at(),
        repo,
      );
      landed = git(["rev-parse", "HEAD"], undefined, repo);
    }
    const result = study(repo);
    expect(result.repairOrigins).toMatchObject({
      total: 1,
      missing: 1,
      missingShare: 1,
    });
    expect(result.repairOriginGaps.map(({ commit }) => commit)).toEqual([
      landed,
    ]);
  },
);

it("reads a landed trailer after an invalid backtick fence opener", () => {
  const repo = join(root, "origin-invalid-fence");
  initRepo(repo);
  writeIn(repo, "a.txt", "introduced\n");
  commitIn(repo, "feat: base (#1)", at());
  writeIn(repo, "a.txt", "fixed\n");
  commitIn(
    repo,
    "fix: repair (#2)\n\n```te`xt\n\nRepair-Origin: unknown",
    at(),
  );
  expect(study(repo).repairOrigins).toMatchObject({
    total: 1,
    missing: 0,
    unknown: 1,
  });
});
