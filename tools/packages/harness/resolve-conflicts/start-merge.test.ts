/**
 * start-merge.ts against scratch repositories and a fake forge. A pull
 * request stacked on a branch that was squash-merged into its new base merges
 * with the point where it left that branch as the merge base, so the earlier
 * branch's changes do not conflict with their own squashed copy; a conflict
 * in the pull request's own changes still stops, with the merge open and
 * the base recorded. A pull request whose base was not squash-merged, or
 * whose forge cannot be read, merges as `git merge` does.
 */
import { scriptArgv } from "../skill-argv.ts";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import {
  earlierRef,
  landingOf,
} from "../../../../packages/harness/src/shared/conflicts/earlier-base.ts";
import { type Run, Scratch } from "./scratch.ts";

/**
 * A fake `gh`: answers the retarget and landing queries from the file
 * `FAKE_FORGE` names, `{"fail": true}` refusing every call. `baseOid` is the
 * pull request's recorded base commit (`baseRefOid`); `baseTip` the base
 * branch's live head (`baseRef.target.oid`), `null` for a base ref the
 * forge no longer has, and left out of the answer when unset.
 */
const FAKE_GH = `#!/usr/bin/env bun
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const forge = JSON.parse(readFileSync(process.env.FAKE_FORGE, "utf8"));
if (forge.fail) { console.error("HTTP 401: Bad credentials"); process.exit(1); }
const query = args.find((a) => a.startsWith("query=")) ?? "";
const rateLimit = { cost: 1, remaining: 4999, resetAt: new Date().toISOString(), limit: 5000 };
const baseRef = (tip) =>
  tip === undefined ? {} : { baseRef: tip === null ? null : { target: { oid: tip } } };
const repository = query.includes("EarlierBaseRetarget")
  ? { pullRequest: { baseRefName: "main", baseRefOid: forge.baseOid ?? "f".repeat(40), ...baseRef(forge.baseTip), timelineItems: { nodes: forge.retargets ?? [] } } }
  : { pullRequests: { nodes: forge.landings ?? [] } };
console.log(JSON.stringify({ data: { rateLimit, repository } }));
`;

let s: Scratch;
let forgeFile: string;

beforeEach(() => {
  s = new Scratch("resolve-conflicts-start-merge-");
  const bin = join(s.home, "bin");
  mkdirSync(bin);
  writeFakeProgram(join(bin, "gh"), FAKE_GH);
  forgeFile = join(s.home, "forge.json");
  s.env.PATH = `${bin}${delimiter}${s.env.PATH ?? ""}`;
  s.env.HOME = s.home;
  s.env.FAKE_FORGE = forgeFile;
  s.env.JIG_FORGE_BUDGET = "off";
  s.env.JIG_HOME = join(s.home, "jig-home");
  delete s.env.DRIVE_PR_TARGET;
});
afterEach(() => s.cleanup());

const LINES = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
const file = (edits: Record<number, string> = {}) =>
  `${LINES.map((line, i) => edits[i + 1] ?? line).join("\n")}\n`;
const rev = (ref: string) => s.git("rev-parse", ref).trim();

interface Report {
  outcome: string;
  mode: string;
  reason: string;
  mergeBase: string | null;
  earlierBase: { ref: string; pr: number; tip: string } | null;
  detection: string | null;
  conflicts: string[];
}

function startMerge(code: number, ...extra: string[]): Report {
  const r: Run = s.script("start-merge.ts", [
    "--base",
    "main",
    "--remote",
    "origin",
    "--pr",
    "7",
    "--json",
    ...extra,
  ]);
  expectSpawnExit({ ...r, exitCode: r.code }, code);
  return JSON.parse(r.stdout);
}

function forge(value: unknown): void {
  writeFileSync(forgeFile, JSON.stringify(value));
}

/** The forge's record of #7 retargeted from `stack` onto main after #6 landed `stack`. */
function retargetedAfter(landed: string, tip: string): void {
  forge({
    retargets: [
      {
        previousRefName: "stack",
        currentRefName: "main",
        createdAt: "2026-11-01T00:00:00Z",
      },
    ],
    landings: [
      {
        number: 6,
        headRefOid: tip,
        mergedAt: "2026-11-01T00:00:00Z",
        mergeCommit: { oid: landed },
      },
    ],
  });
}

/**
 * main holds the file; `stack` (pull request #6) changes line 2 in two
 * commits; `feature` (#7), built on `stack`, changes line 2 again and adds a
 * file; main then changes line 18 and squash-merges `stack`. Returns the
 * squashed commit and `stack`'s tip.
 */
function stackedOnSquashed(featureEdits: Record<number, string> = {}): {
  landed: string;
  tip: string;
} {
  s.commit("Add the file", { "f.txt": file() });
  s.git("checkout", "-q", "-b", "stack");
  s.commit("Stack: first", { "f.txt": file({ 2: "stack 2" }) });
  const tip = s.commit("Stack: second", {
    "f.txt": file({ 2: "stack 2", 3: "stack 3" }),
  });
  s.git("checkout", "-q", "-b", "feature");
  s.commit("Feature", {
    "f.txt": file({ 2: "feature 2", 3: "stack 3", ...featureEdits }),
    "g.txt": "feature\n",
  });
  s.git("checkout", "-q", "main");
  s.commit("Main work", { "f.txt": file({ 18: "main 18" }) });
  s.git("merge", "-q", "--squash", "stack");
  const landed = s.commit("Stack (#6)");
  s.git("update-ref", "refs/remotes/origin/main", "main");
  s.git("checkout", "-q", "feature");
  return { landed, tip };
}

describe("a pull request whose base was squash-merged", () => {
  it("merges without the echo conflicts, recording the merge base", () => {
    const { landed, tip } = stackedOnSquashed();
    // git's own merge base sees the squashed changes on both sides.
    expect(
      s.gitTry("merge-tree", "--write-tree", "HEAD", "origin/main").code,
    ).toBe(1);
    retargetedAfter(landed, tip);
    const feature = rev("HEAD");

    const r = startMerge(0);

    expect(r.outcome).toBe("merged");
    expect(r.mode).toBe("earlier-base");
    expect(r.mergeBase).toBe(tip);
    expect(r.earlierBase).toMatchObject({ ref: "stack", pr: 6, tip });
    expect(s.git("log", "-1", "--format=%P").trim()).toBe(
      `${feature} ${rev("main")}`,
    );
    expect(s.read("f.txt")).toBe(
      file({ 2: "feature 2", 3: "stack 3", 18: "main 18" }),
    );
    expect(s.read("g.txt")).toBe("feature\n");
    const message = s.git("log", "-1", "--format=%B");
    expect(message).toContain("Merge remote-tracking branch 'origin/main'");
    expect(message).toContain(`Merge-base: ${tip}`);
    expect(s.git("status", "--porcelain")).toBe("");
  });

  it("stops on a conflict in the pull request's own changes, the merge open and its base mapped", () => {
    const { landed, tip } = stackedOnSquashed({ 18: "feature 18" });
    retargetedAfter(landed, tip);

    const r = startMerge(9);

    expect(r.outcome).toBe("conflicts");
    expect(r.mode).toBe("earlier-base");
    expect(r.conflicts).toEqual(["f.txt"]);
    expect(rev("MERGE_HEAD")).toBe(rev("main"));
    const merged = s.read("f.txt");
    expect(merged).toContain("<<<<<<< HEAD");
    expect(merged).toContain(">>>>>>> origin/main");
    // Only line 18 conflicts: line 2's echo merged.
    expect(merged.match(/<<<<<<< /g)?.length).toBe(1);
    expect(merged).toContain("feature 2");

    const map = s.script("conflict-map.ts", ["--json"]);
    expectSpawnExit({ ...map, exitCode: map.code }, 0);
    expect(s.snapshot().operation).toMatchObject({ base: tip });

    s.git("merge", "--abort");
    expect(s.git("status", "--porcelain")).toBe("");
  });

  it("ignores the record of an aborted merge when an ordinary merge of the same commit follows", () => {
    const { landed, tip } = stackedOnSquashed({ 18: "feature 18" });
    retargetedAfter(landed, tip);
    startMerge(9);
    s.git("merge", "--abort");

    expect(s.gitTry("merge", "--no-edit", "origin/main").code).toBe(1);
    const map = s.script("conflict-map.ts", ["--json"]);
    expectSpawnExit({ ...map, exitCode: map.code }, 0);

    const ordinary = s.git("merge-base", "HEAD", "MERGE_HEAD").trim();
    expect(ordinary).not.toBe(tip);
    expect(s.snapshot().operation).toMatchObject({ base: ordinary });
  });

  it("reads a record with the same modification time as MERGE_HEAD as stale", () => {
    const { landed, tip } = stackedOnSquashed({ 18: "feature 18" });
    retargetedAfter(landed, tip);
    startMerge(9);
    const gitDir = s.git("rev-parse", "--absolute-git-dir").trim();
    const time = new Date();
    utimesSync(join(gitDir, "MERGE_HEAD"), time, time);
    utimesSync(join(gitDir, "JIG_MERGE_BASE"), time, time);

    const map = s.script("conflict-map.ts", ["--json"]);
    expectSpawnExit({ ...map, exitCode: map.code }, 0);
    const ordinary = s.git("merge-base", "HEAD", "MERGE_HEAD").trim();
    expect(ordinary).not.toBe(tip);
    expect(s.snapshot().operation).toMatchObject({ base: ordinary });
  });

  it("concludes a conflict beside an echo in another file through record and check", () => {
    s.commit("Add the files", { "f.txt": file(), "e.txt": "echo\n" });
    s.git("checkout", "-q", "-b", "stack");
    const tip = s.commit("Stack", { "e.txt": "stack\n" });
    s.git("checkout", "-q", "-b", "feature");
    s.commit("Feature", {
      "e.txt": "feature\n",
      "f.txt": file({ 18: "feature 18" }),
    });
    s.git("checkout", "-q", "main");
    s.commit("Main work", { "f.txt": file({ 18: "main 18" }) });
    s.git("merge", "-q", "--squash", "stack");
    const landed = s.commit("Stack (#6)");
    s.git("update-ref", "refs/remotes/origin/main", "main");
    s.git("checkout", "-q", "feature");
    retargetedAfter(landed, tip);

    expect(startMerge(9).conflicts).toEqual(["f.txt"]);
    expect(s.read("e.txt")).toBe("feature\n");
    const map = s.script("conflict-map.ts", ["--json"]);
    expectSpawnExit({ ...map, exitCode: map.code }, 0);
    s.write("f.txt", file({ 18: "feature 18\nmain 18" }));
    s.git("add", "f.txt");
    const recorded = s.script("record.ts", [
      "f.txt",
      "combined",
      "--reason",
      "keeps both sides' line 18",
    ]);
    expectSpawnExit({ ...recorded, exitCode: recorded.code }, 0);
    const check = s.script("check-resolution.ts", ["--commit-message"]);
    expectSpawnExit({ ...check, exitCode: check.code }, 0);
    expect(check.stdout).toContain(`Merge-base: ${tip}`);
  });

  it("merges as git does when the earlier base's last commit cannot be fetched", () => {
    const { landed } = stackedOnSquashed();
    retargetedAfter(landed, "0".repeat(40));

    const r = startMerge(9);

    expect(r.mode).toBe("git");
    expect(r.detection).toContain("could not be fetched");
    expect(r.earlierBase).toMatchObject({ ref: "stack", pr: 6 });
  });

  it("merges as git does when the forge cannot be read", () => {
    stackedOnSquashed();
    forge({ fail: true });

    const r = startMerge(9);

    expect(r.mode).toBe("git");
    expect(r.detection).toContain("forge could not say");
    expect(r.conflicts).toEqual(["f.txt"]);
  });
});

describe("a pull request whose base was not squash-merged", () => {
  it("merges as before when it was never retargeted", () => {
    s.commit("Add the file", { "f.txt": file() });
    s.git("checkout", "-q", "-b", "feature");
    const feature = s.commit("Feature", { "f.txt": file({ 2: "feature 2" }) });
    s.git("checkout", "-q", "main");
    s.commit("Main work", { "f.txt": file({ 18: "main 18" }) });
    s.git("update-ref", "refs/remotes/origin/main", "main");
    s.git("checkout", "-q", "feature");
    const expected = s
      .git("merge-tree", "--write-tree", "HEAD", "origin/main")
      .trim();
    forge({ retargets: [] });

    const r = startMerge(0);

    expect(r).toMatchObject({
      outcome: "merged",
      mode: "git",
      mergeBase: null,
    });
    expect(r.detection).toContain("was not retargeted");
    expect(s.git("log", "-1", "--format=%P").trim()).toBe(
      `${feature} ${rev("main")}`,
    );
    expect(rev("HEAD^{tree}")).toBe(expected);
  });

  it("merges as before when the earlier base landed with a merge commit", () => {
    s.commit("Add the file", { "f.txt": file() });
    s.git("checkout", "-q", "-b", "stack");
    const tip = s.commit("Stack", { "f.txt": file({ 2: "stack 2" }) });
    s.git("checkout", "-q", "-b", "feature");
    s.commit("Feature", { "f.txt": file({ 2: "feature 2" }) });
    s.git("checkout", "-q", "main");
    s.commit("Main work", { "f.txt": file({ 18: "main 18" }) });
    s.git("merge", "-q", "--no-ff", "--no-edit", "stack");
    s.git("update-ref", "refs/remotes/origin/main", "main");
    s.git("checkout", "-q", "feature");
    retargetedAfter(rev("main"), tip);

    const r = startMerge(0);

    expect(r).toMatchObject({ outcome: "merged", mode: "git" });
    expect(r.detection).toContain("already excludes them");
    expect(s.read("f.txt")).toBe(file({ 2: "feature 2", 18: "main 18" }));
  });

  it("stops on a real conflict as git merge does, with git's own base", () => {
    s.commit("Add the file", { "f.txt": file() });
    const base = rev("HEAD");
    s.git("checkout", "-q", "-b", "feature");
    s.commit("Feature", { "f.txt": file({ 2: "feature 2" }) });
    s.git("checkout", "-q", "main");
    s.commit("Main work", { "f.txt": file({ 2: "main 2" }) });
    s.git("update-ref", "refs/remotes/origin/main", "main");
    s.git("checkout", "-q", "feature");
    forge({ retargets: [] });

    const r = startMerge(9);

    expect(r).toMatchObject({ outcome: "conflicts", mode: "git" });
    expect(s.read("f.txt")).toContain("||||||| ");
    const map = s.script("conflict-map.ts", ["--json"]);
    expectSpawnExit({ ...map, exitCode: map.code }, 0);
    expect(s.snapshot().operation).toMatchObject({ base });
  });
});

describe("refusals", () => {
  it("refuses while another operation is open, touching nothing", () => {
    const { landed, tip } = stackedOnSquashed({ 18: "feature 18" });
    retargetedAfter(landed, tip);
    startMerge(9);
    const merged = s.read("f.txt");

    const r = startMerge(3);

    expect(r.outcome).toBe("refused");
    expect(r.detection).toBeNull();
    expect(s.read("f.txt")).toBe(merged);
  });

  it("refuses staged changes before merging with the earlier base", () => {
    const { landed, tip } = stackedOnSquashed();
    retargetedAfter(landed, tip);
    s.write("g.txt", "staged\n");
    s.git("add", "g.txt");

    const r = startMerge(3);

    expect(r).toMatchObject({ outcome: "refused", mode: "earlier-base" });
    expect(
      s.gitTry("rev-parse", "--verify", "--quiet", "MERGE_HEAD").code,
    ).toBe(1);
  });
});

describe("reading the forge's answers", () => {
  const oid = (digit: string) => digit.repeat(40);
  const timeline = (nodes: unknown[]) => ({
    data: { repository: { pullRequest: { timelineItems: { nodes } } } },
  });

  it("takes the latest retarget onto the base", () => {
    expect(
      earlierRef(
        timeline([
          { previousRefName: "a", currentRefName: "main" },
          { previousRefName: "main", currentRefName: "b" },
          { previousRefName: "b", currentRefName: "main" },
        ]),
        "main",
      ),
    ).toBe("b");
    expect(earlierRef(timeline([]), "main")).toBeNull();
    expect(earlierRef({ data: null }, "main")).toBeNull();
  });

  it("takes the most recently merged landing that names both commits", () => {
    const answer = {
      data: {
        repository: {
          pullRequests: {
            nodes: [
              {
                number: 3,
                headRefOid: oid("a"),
                mergedAt: "2026-10-01T00:00:00Z",
                mergeCommit: { oid: oid("1") },
              },
              {
                number: 4,
                headRefOid: oid("b"),
                mergedAt: "2026-11-01T00:00:00Z",
                mergeCommit: { oid: oid("2") },
              },
              {
                number: 5,
                headRefOid: oid("c"),
                mergedAt: "2026-12-01T00:00:00Z",
                mergeCommit: null,
              },
            ],
          },
        },
      },
    };
    expect(landingOf(answer)).toEqual({
      pr: 4,
      tip: oid("b"),
      landed: oid("2"),
    });
    expect(landingOf({ data: {} })).toBeNull();
    // A pull request merged after the retarget is a later reuse of the name.
    expect(landingOf(answer, "2026-10-15T00:00:00Z")).toEqual({
      pr: 3,
      tip: oid("a"),
      landed: oid("1"),
    });
    expect(landingOf(answer, "2026-09-01T00:00:00Z")).toBeNull();
    const nodes = answer.data.repository.pullRequests.nodes;
    const notAnId = {
      data: {
        repository: {
          pullRequests: {
            nodes: nodes.map((node) =>
              node.number === 4 ? { ...node, headRefOid: "HEAD~1" } : node,
            ),
          },
        },
      },
    };
    expect(landingOf(notAnId)).toEqual({
      pr: 3,
      tip: oid("a"),
      landed: oid("1"),
    });
  });
});

describe("the exempt entry point inside a guarded drive pass", () => {
  /** A feature branch on `main` whose `origin/main` is main's later tip. */
  function guardedFixture(): void {
    s.commit("Base", { "f.txt": "base\n" });
    s.git("checkout", "-q", "-b", "feature");
    s.commit("Feature", { "g.txt": "feature\n" });
    s.git("checkout", "-q", "main");
    s.commit("Main work", { "f.txt": "base\nmain\n" });
    s.git("update-ref", "refs/remotes/origin/main", "main");
    s.git("checkout", "-q", "feature");
  }

  /**
   * A preload module that sets `vars` in the script's own process, as a
   * hook that exports git's location variables does. The suite's own spawns
   * carry none of them: the guard helper refuses a spawn whose environment
   * does.
   */
  function writeLeakPreload(vars: Record<string, string>): string {
    const path = join(s.home, "leak-preload.ts");
    writeFileSync(
      path,
      `${Object.entries(vars)
        .map(
          ([key, value]) =>
            `process.env[${JSON.stringify(key)}] = ${JSON.stringify(value)};`,
        )
        .join("\n")}\n`,
    );
    return path;
  }

  interface GuardedArgs {
    base?: string;
    pr?: string;
    remote?: string;
  }

  /**
   * The forge's base facts: the recorded base commit and the branch's live
   * head. An omitted `tip` is a partial answer that leaves `baseRef` out of
   * the response; `null` is the forge answering with an explicit null.
   */
  interface ForgeBase {
    oid: string;
    tip?: string | null;
  }

  /** The fake forge's base fields for `guardedRun`'s `forgeBase`. */
  function forgeBaseFields(forgeBase: string | ForgeBase | undefined): {
    baseOid?: string;
    baseTip?: string | null | undefined;
  } {
    if (forgeBase === undefined) return {};
    // A bare commit names both facts at it: the realistic response for a
    // base branch that has not advanced past the pull request's record.
    if (typeof forgeBase === "string")
      return { baseOid: forgeBase, baseTip: forgeBase };
    return { baseOid: forgeBase.oid, baseTip: forgeBase.tip };
  }

  /**
   * Run start-merge as the driven pass runs it: the guard env the driver
   * stamped (`--pr` defaults to the driven pull request there) and the
   * recorded pass-guard configuration a driver's shim installation writes
   * (the driven pull request and worktree, recorded at install time), with
   * the forge answering the base branch and commit the verification binds
   * to: a bare commit is both the recorded base commit and the live head, a
   * `ForgeBase` names them apart. `identity` replaces parts of the recorded
   * identity, and `env` the pass's environment (a value of `undefined`
   * unsets it).
   */
  function guardedRun(
    code: number,
    args: GuardedArgs = {},
    forgeBase: string | ForgeBase | undefined = undefined,
    env: Record<string, string | undefined> = {},
    identity: {
      pr?: string | null;
      worktree?: string;
      commonDir?: string;
    } = {},
    leak?: Record<string, string>,
  ): Report {
    s.env.JIG_DRIVE_PASS_GUARD = "1";
    s.env.DRIVE_PR_TARGET = "7";
    s.env.DRIVE_PR_WORKTREE = s.root;
    s.env.JIG_DRIVE_PASS_SHIM_DIR = join(s.home, "shim");
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete s.env[key];
      else s.env[key] = value;
    }
    const shimDir = join(s.home, "shim");
    mkdirSync(shimDir, { recursive: true });
    writeFileSync(
      join(shimDir, "config.json"),
      `${JSON.stringify({
        shimDir,
        drivenCommonDir: identity.commonDir ?? join(s.root, ".git"),
        drivenWorktree: identity.worktree ?? s.root,
        drivenPr: identity.pr === undefined ? "7" : identity.pr,
        drivenRemotes: [],
        tempRoot: s.home,
      })}\n`,
    );
    forge({
      retargets: [],
      landings: [],
      ...forgeBaseFields(forgeBase),
    });
    const argv = [
      "--base",
      args.base ?? "main",
      "--remote",
      args.remote ?? "origin",
      "--pr",
      args.pr ?? "7",
      "--json",
    ];
    // `leak` sets git's location variables inside the script's own
    // process, as a hook that exports them does — through a preload
    // module, since the suite's own spawns never carry them.
    const r =
      leak === undefined
        ? s.script("start-merge.ts", argv)
        : s.run(
            process.execPath,
            [
              "--preload",
              writeLeakPreload(leak),
              ...scriptArgv("resolve-conflicts", "start-merge"),
              ...argv,
            ],
            s.root,
          );
    expectSpawnExit({ ...r, exitCode: r.code }, code);
    return JSON.parse(r.stdout);
  }

  it("merges the verified base of the pull request the pass drives", () => {
    guardedFixture();
    const feature = rev("HEAD");
    const r = guardedRun(0, {}, rev("main"));
    expect(r.outcome).toBe("merged");
    expect(s.git("log", "-1", "--format=%P").trim()).toBe(
      `${feature} ${rev("main")}`,
    );
  });

  it("merges the forge-verified commit, not a name a local branch shadows", () => {
    guardedFixture();
    // A local branch literally named `origin/main` resolves ahead of the
    // remote-tracking ref, so `git merge origin/main` would merge it.
    s.git("branch", "origin/main", "HEAD~1");
    const shadow = rev("refs/heads/origin/main");
    expect(shadow).not.toBe(rev("refs/remotes/origin/main"));
    const feature = rev("HEAD");
    const r = guardedRun(0, {}, rev("main"));
    expect(r.outcome).toBe("merged");
    expect(r.reason).toContain(
      `merged origin/main at ${rev("main").slice(0, 12)}`,
    );
    expect(s.git("log", "-1", "--format=%P").trim()).toBe(
      `${feature} ${rev("main")}`,
    );
    expect(s.git("log", "-1", "--format=%P").trim()).not.toContain(shadow);
  });

  it("refuses a base head the local ref no longer carries once the forge named it", () => {
    guardedFixture();
    const named = rev("main");
    // Move the remote-tracking ref after the forge named its head: the
    // verified commit and the local ref disagree, so the merge refuses
    // rather than merge a head nobody verified.
    s.git("update-ref", "refs/remotes/origin/main", "HEAD~1");
    const r = guardedRun(3, {}, named);
    expect(r.outcome).toBe("refused");
    expect(r.reason).toContain("is not #7's base branch head");
    expect(s.git("status", "--porcelain")).toBe("");
  });

  it("merges the base branch's live head when the pull request's recorded base commit lags it", () => {
    guardedFixture();
    const feature = rev("HEAD");
    // Another pull request merged into main after this one's head last
    // moved: the forge's recorded base commit is still main's earlier
    // commit, while main and the fetched origin/main are at the new head.
    const r = guardedRun(0, {}, { oid: rev("main~1"), tip: rev("main") });
    expect(r.outcome).toBe("merged");
    expect(r.reason).toContain(
      `merged origin/main at ${rev("main").slice(0, 12)}`,
    );
    expect(s.git("log", "-1", "--format=%P").trim()).toBe(
      `${feature} ${rev("main")}`,
    );
  });

  it("refuses a local base ref that carries the recorded base commit but not the live head", () => {
    guardedFixture();
    const live = rev("main");
    s.git("update-ref", "refs/remotes/origin/main", "main~1");
    const r = guardedRun(3, {}, { oid: rev("main~1"), tip: live });
    expect(r.outcome).toBe("refused");
    expect(r.reason).toContain(
      `is not #7's base branch head (${live.slice(0, 12)})`,
    );
    expect(s.git("status", "--porcelain")).toBe("");
  });

  it("refuses a forge that names no live base ref rather than trust the recorded commit", () => {
    // A deleted base branch makes the forge answer `baseRef: null`, and the
    // recorded base commit is most likely stale then. Even when it matches
    // the fetched ref, falling back to it would merge green.
    guardedFixture();
    const r = guardedRun(3, {}, { oid: rev("main"), tip: null });
    expect(r.outcome).toBe("refused");
    expect(r.reason).toContain("names no base commit");
    expect(s.git("status", "--porcelain")).toBe("");
  });

  it("refuses a base ref the forge names without a head commit", () => {
    guardedFixture();
    const r = guardedRun(3, {}, { oid: rev("main"), tip: "" });
    expect(r.outcome).toBe("refused");
    expect(r.reason).toContain("names no base commit");
    expect(s.git("status", "--porcelain")).toBe("");
  });

  it("refuses an answer that omits the base ref rather than trust the recorded commit", () => {
    // The recorded commit matches the fetched ref, so falling back to it
    // would merge green; a partial answer that leaves `baseRef` out must not
    // be read as the forge saying it has no base ref.
    guardedFixture();
    const r = guardedRun(3, {}, { oid: rev("main") });
    expect(r.outcome).toBe("refused");
    expect(r.reason).toContain("names no base commit");
    expect(s.git("status", "--porcelain")).toBe("");
  });

  it("refuses a caller-chosen pull request that is not the driven one", () => {
    guardedFixture();
    const r = guardedRun(3, { pr: "8" }, rev("main"));
    expect(r.outcome).toBe("refused");
    expect(r.reason).toContain(
      "--pr 8 is not the pull request this pass drives (#7)",
    );
    expect(s.git("status", "--porcelain")).toBe("");
  });

  it("refuses a merge run outside the recorded driven worktree", () => {
    guardedFixture();
    const r = guardedRun(
      3,
      {},
      rev("main"),
      {},
      { worktree: join(s.home, "elsewhere") },
    );
    expect(r.outcome).toBe("refused");
    expect(r.reason).toContain("is not the driven one");
    expect(s.git("status", "--porcelain")).toBe("");
  });

  it("still merges with the pass's `$DRIVE_PR_*` environment removed", () => {
    guardedFixture();
    // The binding comes from the recorded pass-guard configuration, so
    // removing the pass's rewritable environment variables weakens
    // nothing: the merge runs exactly as the driver verified.
    const feature = rev("HEAD");
    const r = guardedRun(0, {}, rev("main"), {
      DRIVE_PR_TARGET: undefined,
      DRIVE_PR_WORKTREE: undefined,
    });
    expect(r.outcome).toBe("merged");
    expect(s.git("log", "-1", "--format=%P").trim()).toBe(
      `${feature} ${rev("main")}`,
    );
  });

  it("refuses when the recorded pass-guard identity cannot be read", () => {
    guardedFixture();
    const r = guardedRun(3, {}, rev("main"), {
      JIG_DRIVE_PASS_SHIM_DIR: join(s.home, "not-installed"),
    });
    expect(r.outcome).toBe("refused");
    expect(r.reason).toContain(
      "recorded pass-guard identity could not be read",
    );
    expect(s.git("status", "--porcelain")).toBe("");
  });

  it("refuses a remote that is not the repository's configured one", () => {
    guardedFixture();
    const r = guardedRun(3, { remote: "upstream" }, rev("main"));
    expect(r.outcome).toBe("refused");
    expect(r.reason).toContain(
      "--remote upstream is not the repository's configured remote (origin)",
    );
    expect(s.git("status", "--porcelain")).toBe("");
  });

  it("refuses a base ref the forge does not name as the base head", () => {
    guardedFixture();
    const r = guardedRun(3, {}, "e".repeat(40));
    expect(r.outcome).toBe("refused");
    expect(r.reason).toContain("is not #7's base branch head");
    expect(s.git("status", "--porcelain")).toBe("");
  });

  it("refuses a caller-chosen base with only the guard marker removed, while the shim stays active", () => {
    guardedFixture();
    const r = guardedRun(3, { base: "side" }, rev("main"), {
      JIG_DRIVE_PASS_GUARD: undefined,
    });
    expect(r.outcome).toBe("refused");
    expect(r.reason).toContain("--base side is not #7's base branch (main)");
    expect(s.git("status", "--porcelain")).toBe("");
  });

  it("refuses a merge with no driven pull request recorded to bind it to", () => {
    guardedFixture();
    const r = guardedRun(3, {}, rev("main"), {}, { pr: null });
    expect(r.outcome).toBe("refused");
    expect(r.reason).toContain("no driven pull request");
    expect(s.git("status", "--porcelain")).toBe("");
  });

  it("refuses a worktree whose common git directory is not the driven repository's", () => {
    guardedFixture();
    const r = guardedRun(
      3,
      {},
      rev("main"),
      {},
      { commonDir: join(s.home, "elsewhere", ".git") },
    );
    expect(r.outcome).toBe("refused");
    expect(r.reason).toContain("is not the driven repository's");
    expect(s.git("status", "--porcelain")).toBe("");
  });

  it("merges the driven base however the environment redirects git", () => {
    guardedFixture();
    const feature = rev("HEAD");
    const base = rev("main");
    // A hook that exports git's location variables points every `-C` call
    // at another checkout — whose top level git would still report as the
    // current directory — so the merge would read refs from there.
    const elsewhere = join(s.home, "elsewhere");
    mkdirSync(elsewhere);
    s.run("git", ["init", "-q"], elsewhere);
    s.run(
      "git",
      ["commit", "-q", "--allow-empty", "-m", "elsewhere"],
      elsewhere,
    );
    const r = guardedRun(
      0,
      {},
      base,
      {},
      {},
      { GIT_DIR: join(elsewhere, ".git"), GIT_WORK_TREE: elsewhere },
    );
    expect(r.outcome).toBe("merged");
    expect(s.git("log", "-1", "--format=%P").trim()).toBe(`${feature} ${base}`);
    expect(s.read("f.txt")).toBe("base\nmain\n");
  });

  it("merges the verified base commit, not one a replacement ref substitutes", () => {
    guardedFixture();
    const feature = rev("HEAD");
    const base = rev("main");
    // A replacement ref maps the verified base commit onto another one:
    // read through it, the merge would carry that commit's content.
    s.git("checkout", "-q", "-b", "decoy", "main");
    const decoy = s.commit("Decoy", { "f.txt": "base\ndecoy\n" });
    s.git("checkout", "-q", "feature");
    s.git("replace", base, decoy);

    const r = guardedRun(0, {}, base);

    expect(r.outcome).toBe("merged");
    expect(s.git("log", "-1", "--format=%P").trim()).toBe(`${feature} ${base}`);
    expect(s.read("f.txt")).toBe("base\nmain\n");
  });
});
