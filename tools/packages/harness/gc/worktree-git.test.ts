import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import {
  gcGit,
  gitEnvironment,
} from "../../../../packages/harness/src/gc/git.ts";
import { snapshotBaseHooks } from "../../../../packages/harness/src/gc/kinds/worktree-base-hooks.ts";
import {
  ancestry,
  holderReading,
  worktreeActivity,
} from "../../../../packages/harness/src/gc/kinds/worktree-git.ts";
import {
  classifyIgnored,
  detachedSource,
  worktreeProof,
} from "../../../../packages/harness/src/gc/kinds/worktree-proof.ts";
import { onlyUnrelatedMountWarnings } from "../../../../packages/harness/src/shared/lsof-mounts.ts";
import { HOOKS_DIR } from "../../../../packages/harness/src/shared/worktree-hooks.ts";
import * as guardedSpawn from "../../../../plugin/shared/guarded-git-spawn.ts";

function repository() {
  const root = mkdtempSync(join(tmpdir(), "gc-git-observation-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", repo, ...args], {
      env: gitEnvironment(),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    expectSpawnExit(result, 0);
  };
  git("init", "--initial-branch=main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  writeFileSync(join(repo, "tracked.txt"), "retained\n");
  git("add", ".");
  git("commit", "-m", "fixture");
  return { root, repo, git };
}

test.each(["git", "tar"])(
  "rejects a timed-out %s while extracting base hooks",
  async (file) => {
    const f = repository();
    mkdirSync(join(f.repo, HOOKS_DIR), { recursive: true });
    const path = join(HOOKS_DIR, "remove");
    writeFileSync(join(f.repo, path), "#!/bin/sh\n", { mode: 0o755 });
    f.git("add", path);
    f.git("update-index", "--chmod=+x", path);
    f.git("commit", "-m", "add remove hook");
    const tip = headOf(f);

    const run = guardedSpawn.spawnSync;
    const spawn = spyOn(guardedSpawn, "spawnSync").mockImplementation(
      (command, args, options) => {
        const result = run(command, args, options);
        if (command !== file) return result;
        expectSpawnExit({ ...result, exitCode: result.status }, 0);
        return {
          ...result,
          error: Object.assign(new Error(`spawnSync ${command} ETIMEDOUT`), {
            code: "ETIMEDOUT",
          }),
        };
      },
    );
    try {
      const snapshot = await snapshotBaseHooks(f.repo, `main @ ${tip}`, f.repo);
      if (snapshot.ok && snapshot.value) {
        fs.rmSync(snapshot.value.dir, { recursive: true, force: true });
      }
      expect(snapshot).toMatchObject({
        ok: false,
        failure: {
          code: "hook-unrunnable",
          reason: `could not extract ${HOOKS_DIR} from the base branch`,
        },
      });
    } finally {
      spawn.mockRestore();
    }
  },
);

test("read-only status cannot run a configured monitor hook or refresh the index", async () => {
  const f = repository();
  const marker = join(f.root, "hook-ran");
  const hook = writeFakeProgram(
    join(f.root, "monitor"),
    `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "executed"); process.stdout.write("token\\0");
`,
  );
  f.git("config", "core.fsmonitor", hook);
  f.git("config", "core.fsmonitorHookVersion", "2");
  writeFileSync(join(f.repo, "tracked.txt"), "retained\n");
  const index = join(f.repo, ".git", "index");
  const before = readFileSync(index);
  await gcGit(f.repo, [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "-z",
  ]);
  expect(existsSync(marker)).toBe(false);
  expect(readFileSync(index)).toEqual(before);
});

test("collector ref updates cannot run a hook from the configured hooks path", async () => {
  const f = repository();
  const marker = join(f.root, "hook-ran");
  const hooks = join(f.repo, ".githooks");
  mkdirSync(hooks);
  writeFakeProgram(
    join(hooks, "reference-transaction"),
    `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "executed");
`,
  );
  f.git("config", "core.hooksPath", ".githooks");
  await gcGit(f.repo, ["update-ref", "refs/jig-gc/probe", "HEAD"]);
  await gcGit(f.repo, ["update-ref", "--no-deref", "-d", "refs/jig-gc/probe"]);
  expect(existsSync(marker)).toBe(false);
});

test("pull request evidence excludes identically named branches in unrelated forks", () => {
  const f = repository();
  f.git("remote", "add", "origin", "https://github.com/team/repo.git");
  const bin = join(f.root, "bin");
  mkdirSync(bin);
  const entry = (state: string, owner: string) => ({
    state,
    headRefOid: "a".repeat(40),
    headRepository: { name: "repo" },
    headRepositoryOwner: { login: owner },
  });
  writeFakeProgram(
    join(bin, "gh"),
    `#!/usr/bin/env bun
console.log(JSON.stringify(${JSON.stringify([entry("MERGED", "other"), entry("OPEN", "another"), entry("CLOSED", "Team")])}));
`,
  );
  const source = `import { requests } from ${JSON.stringify(resolve(import.meta.dir, "../../../../packages/harness/src/gc/kinds/worktree-git.ts"))};
console.log(JSON.stringify(await requests(${JSON.stringify(f.repo)}, "origin", "topic")));`;
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      `--config=${resolve(import.meta.dir, "../../../../plugin/runtime/bunfig.toml")}`,
      "-e",
      source,
    ],
    {
      cwd: f.repo,
      env: {
        ...gitEnvironment(),
        PATH: `${bin}${delimiter}${process.env.PATH}`,
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    },
  );
  expectSpawnExit(result, 0);
  expect(JSON.parse(result.stdout.toString())).toEqual({
    ok: true,
    value: [{ state: "CLOSED", head: "a".repeat(40) }],
  });
});

test("submodule settings cannot hide edits or execute a monitor during a report", async () => {
  const f = repository();
  const source = repository();
  f.git(
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    source.repo,
    "child",
  );
  f.git("commit", "-am", "add submodule");
  f.git("config", "submodule.child.ignore", "all");
  const marker = join(f.root, "child-monitor-ran");
  const hook = writeFakeProgram(
    join(f.root, "child-monitor"),
    `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "executed"); process.stdout.write("token\\0");
`,
  );
  const child = join(f.repo, "child");
  f.git("-C", child, "config", "core.fsmonitor", hook);
  writeFileSync(join(child, "tracked.txt"), "personal edits\n");
  expect(
    await worktreeProof(f.repo, { remote: "origin", base: "main" }, 7),
  ).toMatchObject({
    ok: true,
    value: { state: "live", reason: "uncommitted or untracked changes" },
  });
  expect(existsSync(marker)).toBe(false);
});

/**
 * Run `source` in a child Bun inside `f.repo`, with the fake `gh` in
 * `f.root/bin` first on the path; the JSON it prints.
 */
function runInChild(
  f: ReturnType<typeof repository>,
  source: string,
): Record<string, unknown> {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      `--config=${resolve(import.meta.dir, "../../../../plugin/runtime/bunfig.toml")}`,
      "-e",
      source,
    ],
    {
      cwd: f.repo,
      env: {
        ...gitEnvironment(),
        PATH: `${join(f.root, "bin")}${delimiter}${process.env.PATH}`,
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    },
  );
  expectSpawnExit(result, 0);
  return JSON.parse(result.stdout.toString()) as Record<string, unknown>;
}

/** The commit `f.repo` has checked out. */
function headOf(f: ReturnType<typeof repository>): string {
  return Bun.spawnSync(["git", "-C", f.repo, "rev-parse", "HEAD"], {
    env: gitEnvironment(),
  })
    .stdout.toString()
    .trim();
}

/** One entry of the forge's pull requests for a commit, in its REST form. */
function commitPull(
  number: number,
  state: "OPEN" | "MERGED" | "CLOSED",
  head: string,
  source = "team/repo",
) {
  return {
    number,
    state: state === "OPEN" ? "open" : "closed",
    merged_at: state === "MERGED" ? "2026-11-01T00:00:00Z" : null,
    head: { sha: head, repo: { full_name: source } },
  };
}

/**
 * Prove the detached worktree `f.repo` in a child with `gh` answering the pull
 * request `pr` (a JS expression) to `pr view` and `pulls` to the forge's
 * pull requests for a commit, after writing a tree record for `head` (a JS
 * expression, or none); the proof's result or its error, as JSON.
 */
function detachedProof(
  f: ReturnType<typeof repository>,
  options: {
    pr: string | null;
    head: string | null;
    remote: string;
    pulls?: unknown;
  },
) {
  const bin = join(f.root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFakeProgram(
    join(bin, "gh"),
    `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(join(f.root, "gh-calls"))}, process.argv.slice(2).join(" ") + "\\n");
if (process.argv[2] === "api") console.log(JSON.stringify(${JSON.stringify(options.pulls ?? [])}));
else if (${options.pr === null}) { console.error("gh: Could not resolve to a PullRequest"); process.exit(1); }
else console.log(JSON.stringify({ ...${options.pr ?? "{}"}, headRepository: { name: "repo" }, headRepositoryOwner: { login: "team" } }));
`,
  );
  const source = `import { writeDrivenTree } from ${JSON.stringify(resolve(import.meta.dir, "../../../../plugin/shared/driven-tree.ts"))};
import { worktreeProof } from ${JSON.stringify(resolve(import.meta.dir, "../../../../packages/harness/src/gc/kinds/worktree-proof.ts"))};
if (${options.head !== null}) writeDrivenTree(${JSON.stringify(join(f.repo, ".git"))}, { pr: 7, branch: "topic", remote: "upstream", created: true, head: ${options.head} });
try { console.log(JSON.stringify(await worktreeProof(${JSON.stringify(f.repo)}, { remote: ${JSON.stringify(options.remote)}, base: "main" }, 7))); }
catch (error) { console.log(JSON.stringify({ error: String(error) })); }`;
  return runInChild(f, source);
}

/** What the fake `gh` was asked, one call per line. */
function ghCalls(f: ReturnType<typeof repository>): string {
  return readFileSync(join(f.root, "gh-calls"), "utf8");
}

test("a detached worktree is proven by the pull request a drive attached it to, through the remote it was attached from", () => {
  const f = repository();
  f.git("remote", "add", "origin", "https://github.com/fork/repo.git");
  f.git("remote", "add", "upstream", "https://github.com/team/repo.git");
  f.git("checkout", "--quiet", "--detach");
  const pr = `{ number: 7, state: "OPEN", headRefOid: "a".repeat(40) }`;
  const head = `Bun.spawnSync(["git", "-C", ${JSON.stringify(f.repo)}, "rev-parse", "HEAD"]).stdout.toString().trim()`;
  expect(detachedProof(f, { pr, head, remote: "origin" })).toMatchObject({
    ok: true,
    value: {
      state: "live",
      reason:
        "detached HEAD has an open pull request; HEAD is detached; pull request #7 is named by the drive's tree record",
    },
  });
  expect(ghCalls(f)).toContain("pr view 7 --repo github.com/team/repo");
  expect(ghCalls(f)).not.toContain("api");
});

test("a detached worktree no drive recorded is judged by the pull requests the forge lists for its commit", () => {
  const f = repository();
  f.git("remote", "add", "origin", "https://github.com/team/repo.git");
  f.git("checkout", "--quiet", "--detach");
  const head = headOf(f);
  const pulls = [
    commitPull(9, "OPEN", head),
    // A fork's pull request is this repository's pull request all the same.
    commitPull(10, "MERGED", head, "other/repo"),
  ];
  expect(
    detachedProof(f, { pr: "{}", head: null, remote: "origin", pulls }),
  ).toMatchObject({
    ok: true,
    value: {
      state: "live",
      reason:
        "detached HEAD has an open pull request; HEAD is detached; the forge lists pull requests #9, #10 as holding its commit",
    },
  });
  expect(ghCalls(f)).toContain(
    `api --hostname github.com repos/team/repo/commits/${head}/pulls?per_page=100`,
  );
});

test("a commit lookup the forge cannot answer in full, or answers malformed, fails the proof", () => {
  const f = repository();
  f.git("remote", "add", "origin", "https://github.com/team/repo.git");
  f.git("checkout", "--quiet", "--detach");
  const head = headOf(f);
  const full = Array.from({ length: 100 }, (_, i) =>
    commitPull(i + 1, "MERGED", head),
  );
  expect(
    detachedProof(f, { pr: "{}", head: null, remote: "origin", pulls: full }),
  ).toMatchObject({ ok: false, failure: { code: "incomplete" } });
  const unnumbered = [{ ...commitPull(1, "MERGED", head), number: "1" }];
  expect(
    detachedProof(f, {
      pr: "{}",
      head: null,
      remote: "origin",
      pulls: unnumbered,
    }),
  ).toMatchObject({ ok: false, failure: { code: "malformed" } });
});

/**
 * The forge's pull requests for commit `head` of `f.repo`, as
 * `requestsForCommit` reads them, with `gh` answering `stdout`, or failing
 * with `stderr` when that is given.
 */
function commitLookup(
  f: ReturnType<typeof repository>,
  head: string,
  answer: { stdout?: unknown; stderr?: string },
) {
  const bin = join(f.root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFakeProgram(
    join(bin, "gh"),
    answer.stderr === undefined
      ? `#!/usr/bin/env bun
console.log(${JSON.stringify(JSON.stringify(answer.stdout))});
`
      : `#!/usr/bin/env bun
console.error(${JSON.stringify(answer.stderr)}); process.exit(1);
`,
  );
  const source = `import { requestsForCommit } from ${JSON.stringify(resolve(import.meta.dir, "../../../../packages/harness/src/gc/kinds/worktree-git.ts"))};
console.log(JSON.stringify(await requestsForCommit(${JSON.stringify(f.repo)}, "origin", ${JSON.stringify(head)})));`;
  return runInChild(f, source);
}

// The endpoint lists open and merged pull requests; the CLOSED record only
// pins how a state it did return is read.
test("the commit lookup keeps every pull request the forge lists, a fork's or a deleted fork's included", () => {
  const f = repository();
  f.git("remote", "add", "origin", "https://github.com/team/repo.git");
  const head = headOf(f);
  const gone = {
    ...commitPull(4, "MERGED", head),
    head: { sha: head, repo: null },
  };
  expect(
    commitLookup(f, head, {
      stdout: [
        commitPull(1, "MERGED", head),
        commitPull(2, "CLOSED", head),
        commitPull(3, "OPEN", "b".repeat(40)),
        gone,
      ],
    }),
  ).toEqual({
    ok: true,
    value: [
      { state: "MERGED", head, number: 1 },
      { state: "CLOSED", head, number: 2 },
      { state: "OPEN", head: "b".repeat(40), number: 3 },
      { state: "MERGED", head, number: 4 },
    ],
  });
});

test("a commit the forge does not have is in no pull request; any other refusal fails the lookup", () => {
  const f = repository();
  f.git("remote", "add", "origin", "https://github.com/team/repo.git");
  const head = headOf(f);
  expect(
    commitLookup(f, head, {
      stderr: `gh: No commit found for SHA: ${head} (HTTP 422)`,
    }),
  ).toEqual({ ok: true, value: [] });
  expect(
    commitLookup(f, head, { stderr: "gh: Bad credentials (HTTP 401)" }),
  ).toMatchObject({ ok: false, failure: { code: "forge-unavailable" } });
});

test("a drive record git cannot check, or whose pull request cannot be read, leaves the tree unverified", () => {
  const f = repository();
  f.git("remote", "add", "upstream", "https://github.com/team/repo.git");
  f.git("checkout", "--quiet", "--detach");
  // A commit this repository does not hold: git cannot tell its descent.
  const missing = JSON.stringify("c".repeat(40));
  expect(
    detachedProof(f, { pr: "{}", head: missing, remote: "upstream" }),
  ).toMatchObject({ ok: false, failure: { code: "unverifiable" } });
  expect(
    detachedProof(f, {
      pr: null,
      head: JSON.stringify(headOf(f)),
      remote: "upstream",
    }),
  ).toMatchObject({ ok: false, failure: { code: "forge-unavailable" } });
  expect(ghCalls(f)).not.toContain("api");
});

test("a detached worktree moved onto a stacked branch's work is not proven by the merged pull request it was attached to", () => {
  const f = repository();
  f.git("remote", "add", "upstream", "https://github.com/team/repo.git");
  const attached = headOf(f);
  f.git("checkout", "--quiet", "--detach");
  writeFileSync(join(f.repo, "stacked.txt"), "stacked\n");
  f.git("add", ".");
  f.git("commit", "--quiet", "-m", "stacked");
  // The descendant is a stacked pull request's, pushed to its own branch.
  f.git("update-ref", "refs/remotes/upstream/stacked", "HEAD");
  const head = JSON.stringify(attached);
  const pr = (state: string) =>
    `{ number: 7, state: "${state}", headRefOid: ${head} }`;
  const pulls = [commitPull(8, "OPEN", headOf(f))];
  // The record no longer describes the head, so the forge's pull requests
  // for the commit judge it, never the merged one the record names.
  expect(
    detachedProof(f, {
      pr: pr("MERGED"),
      head,
      remote: "upstream",
      pulls,
    }),
  ).toMatchObject({
    ok: true,
    value: {
      state: "live",
      reason:
        "detached HEAD has an open pull request; HEAD is detached; the forge lists pull request #8 as holding its commit",
    },
  });
  // The record's own branch holding the head makes it the drive's work again
  // (an open pull request, so the proof ends before any remote is read).
  f.git("update-ref", "refs/remotes/upstream/topic", "HEAD");
  expect(
    detachedProof(f, { pr: pr("OPEN"), head, remote: "upstream", pulls }),
  ).toMatchObject({
    ok: true,
    value: {
      state: "live",
      reason: expect.stringContaining(
        "pull request #7 is named by the drive's tree record",
      ),
    },
  });
});

test("a drive record whose pull request counted as none is not reported as naming the proof", () => {
  const record = { pr: 7 } as Parameters<typeof detachedSource>[1];
  expect(detachedSource([], record)).toBe(
    "HEAD is detached; the drive's tree record names pull request #7, which counts as no pull request holding its commit",
  );
  expect(
    detachedSource([{ state: "OPEN", head: "a", number: 7 }], record),
  ).toBe(
    "HEAD is detached; pull request #7 is named by the drive's tree record",
  );
});

test("the worktree policy reads the configured remote and that remote's HEAD", () => {
  const f = repository();
  f.git("remote", "add", "upstream", "https://github.com/team/repo.git");
  f.git("update-ref", "refs/remotes/upstream/trunk", "HEAD");
  f.git(
    "symbolic-ref",
    "refs/remotes/upstream/HEAD",
    "refs/remotes/upstream/trunk",
  );
  mkdirSync(join(f.repo, ".config"));
  writeFileSync(
    join(f.repo, ".config", "jig.yaml"),
    "repository:\n  remote: upstream\n",
  );
  const source = `import { worktreePolicy } from ${JSON.stringify(resolve(import.meta.dir, "../../../../packages/harness/src/gc/kinds/worktree-proof.ts"))};
console.log(JSON.stringify(await worktreePolicy(${JSON.stringify(f.repo)})));`;
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      `--config=${resolve(import.meta.dir, "../../../../plugin/runtime/bunfig.toml")}`,
      "-e",
      source,
    ],
    {
      cwd: f.repo,
      env: { ...gitEnvironment(), JIG_OVERLAY: "", JIG_USER_LAYER: "off" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    },
  );
  expectSpawnExit(result, 0);
  expect(JSON.parse(result.stdout.toString())).toEqual({
    ok: true,
    value: { remote: "upstream", base: "trunk" },
  });
});

test("ancestry ignores a replacement ref that fabricates descent", async () => {
  const f = repository();
  const revision = async () => {
    const read = await gcGit(f.repo, ["rev-parse", "HEAD"]);
    if (!read.ok) throw new Error(read.failure.reason);
    return read.value.trim();
  };
  const head = await revision();
  writeFileSync(join(f.repo, "tracked.txt"), "second\n");
  f.git("commit", "-am", "second");
  const second = await revision();
  f.git("checkout", "--orphan", "other");
  f.git("commit", "-m", "unrelated", "--allow-empty");
  const other = await revision();
  expect(await ancestry(f.repo, head, other)).toBe(false);
  // Replace the unrelated tip with a commit that descends from `head`.
  f.git("replace", other, second);
  expect(await ancestry(f.repo, head, other)).toBe(false);
});

function reflogActivity(entry: string) {
  const root = mkdtempSync(join(tmpdir(), "gc-head-reflog-"));
  const tree = join(root, "tree");
  const admin = join(root, "admin");
  mkdirSync(tree);
  mkdirSync(join(admin, "logs"), { recursive: true });
  writeFileSync(join(admin, "logs", "HEAD"), `${entry}\n`);
  return { root, tree, admin };
}

const oldReflogEntry = `${"0".repeat(40)} ${"a".repeat(40)} Test User <test@example.invalid> 1700000000 +0000\tcheckout: moving`;

test("the idle guard accepts complete SHA-1 and SHA-256 HEAD reflog entries", () => {
  for (const entry of [
    oldReflogEntry,
    `${"0".repeat(64)} ${"a".repeat(64)} Test User <test@example.invalid> 1700000000 +0000\t`,
  ]) {
    const f = reflogActivity(entry);
    expect(worktreeActivity(f.tree, f.admin)).toMatchObject({ ok: true });
  }
});

test("a backdated reflog identity cannot make a recent HEAD update idle", () => {
  const f = reflogActivity(oldReflogEntry);
  const old = new Date("2020-01-01T00:00:00Z");
  fs.utimesSync(f.tree, old, old);
  expect(worktreeActivity(f.tree, f.admin)).toMatchObject({
    ok: true,
    value: { idleMs: expect.any(Number) },
  });
  const activity = worktreeActivity(f.tree, f.admin);
  expect(activity.ok && activity.value.idleMs).toBeLessThan(60_000);
});

test("a malformed HEAD reflog entry cannot authorize idleness", () => {
  for (const entry of [
    "garbage <x> 1 +0000",
    `${"0".repeat(40)} not-a-commit Test User <test@example.invalid> 1700000000 +0000\tcheckout`,
    `${oldReflogEntry.split("\t")[0]}`,
    `${"0".repeat(40)} ${"a".repeat(64)} Test User <test@example.invalid> 1700000000 +0000\tcheckout`,
    `${"0".repeat(40)} ${"a".repeat(40)} Test User test@example.invalid 1700000000 +0000\tcheckout`,
    `${"0".repeat(40)} ${"a".repeat(40)} Test User <test@example.invalid> 1700000000 +00\tcheckout`,
  ]) {
    const f = reflogActivity(entry);
    expect(worktreeActivity(f.tree, f.admin)).toMatchObject({
      ok: false,
      failure: { code: "malformed" },
    });
  }
});

test("a HEAD reflog replaced while its descriptor is read fails closed", () => {
  const f = reflogActivity(oldReflogEntry);
  const log = join(f.admin, "logs", "HEAD");
  const read = fs.readSync;
  const replacing = spyOn(fs, "readSync").mockImplementation(((
    descriptor: number,
    buffer: NodeJS.ArrayBufferView,
    offset: number,
    length: number,
    position: fs.ReadPosition | null,
  ) => {
    renameSync(log, join(f.admin, "logs", "HEAD.previous"));
    writeFileSync(
      log,
      `${oldReflogEntry.replace("1700000000", "1800000000")}\n`,
    );
    return read(descriptor, buffer, offset, length, position);
  }) as typeof fs.readSync);
  try {
    expect(worktreeActivity(f.tree, f.admin)).toMatchObject({
      ok: false,
      failure: { code: "unreadable" },
    });
  } finally {
    replacing.mockRestore();
  }
});

test("an empty HEAD reflog replaced after it is opened fails closed", () => {
  const f = reflogActivity(oldReflogEntry);
  const log = join(f.admin, "logs", "HEAD");
  writeFileSync(log, "");
  const stat = fs.fstatSync;
  let replaced = false;
  const replacing = spyOn(fs, "fstatSync").mockImplementation(((
    descriptor: number,
    options?: fs.StatOptions,
  ) => {
    const opened = stat(descriptor, options);
    if (!replaced) {
      replaced = true;
      renameSync(log, join(f.admin, "logs", "HEAD.previous"));
      writeFileSync(log, `${oldReflogEntry}\n`);
    }
    return opened;
  }) as typeof fs.fstatSync);
  try {
    expect(worktreeActivity(f.tree, f.admin)).toMatchObject({
      ok: false,
      failure: { code: "unreadable" },
    });
  } finally {
    replacing.mockRestore();
  }
});

test("a second empty HEAD reflog observation retains its write time", async () => {
  const f = repository();
  const log = join(f.repo, ".git", "logs", "HEAD");
  const old = new Date("2020-01-01T00:00:00Z");
  writeFileSync(log, "");
  utimesSync(log, old, old);
  // A tree outside the fixture's fresh .git, so only the HEAD log is recent.
  const tree = join(f.root, "tree");
  mkdirSync(tree);
  utimesSync(tree, old, old);
  const bin = join(f.root, "bin");
  mkdirSync(bin);
  writeFakeProgram(
    join(bin, "git"),
    `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(log)}, "");
console.log("files");
`,
  );
  const source = `import { verifiedWorktreeActivity } from ${JSON.stringify(resolve(import.meta.dir, "../../../../packages/harness/src/gc/kinds/worktree-git.ts"))};
console.log(JSON.stringify(await verifiedWorktreeActivity(${JSON.stringify(tree)}, ${JSON.stringify(join(f.repo, ".git"))})));`;
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      `--config=${resolve(import.meta.dir, "../../../../plugin/runtime/bunfig.toml")}`,
      "-e",
      source,
    ],
    {
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expectSpawnExit(result, 0);
  const activity = JSON.parse(new TextDecoder().decode(result.stdout));
  expect(activity.ok).toBe(true);
  expect(activity.value.emptyHeadReflog).toBe(true);
  expect(activity.value.idleMs).toBeLessThan(60_000);
});

/** The ignored-content scan's failure past its deadline. */
const timedOut = {
  ok: false,
  failure: {
    code: "timed-out",
    reason: "Ignored-content scan exceeded its deadline",
  },
};
test("the ignored-content scan fails once its deadline has passed", () => {
  const root = mkdtempSync(join(tmpdir(), "gc-ignored-deadline-"));
  mkdirSync(join(root, "website", "node_modules"), { recursive: true });
  writeFileSync(join(root, "package.json"), "{}\n");
  writeFileSync(join(root, "package-lock.json"), "{}\n");
  expect(classifyIgnored(root, ["website/"], Date.now() - 1)).toMatchObject(
    timedOut,
  );
  expect(classifyIgnored(root, ["website/"])).toMatchObject({
    ok: true,
    value: { rebuildable: ["website/"] },
  });
});

test("the deadline also covers a direct dependency directory and an empty one", () => {
  const root = mkdtempSync(join(tmpdir(), "gc-ignored-deadline-"));
  mkdirSync(join(root, "node_modules"));
  mkdirSync(join(root, "empty"));
  writeFileSync(join(root, "package.json"), "{}\n");
  writeFileSync(join(root, "package-lock.json"), "{}\n");
  for (const path of ["node_modules/", "empty/"])
    expect(classifyIgnored(root, [path], Date.now() - 1)).toMatchObject(
      timedOut,
    );
});

test("the deadline expiring mid-traversal stops the walk of a collapsed directory", () => {
  const root = mkdtempSync(join(tmpdir(), "gc-ignored-deadline-"));
  mkdirSync(join(root, "website", "packages", "node_modules"), {
    recursive: true,
  });
  writeFileSync(join(root, "package.json"), "{}\n");
  writeFileSync(join(root, "package-lock.json"), "{}\n");
  // The clock reads inside the budget for `ticks` checks, then past it. The
  // walk makes five: one per path, one entering each of `website` and
  // `packages`, and one per entry in each.
  const scan = (ticks: number) => {
    let reads = 0;
    const clock = spyOn(Temporal.Now, "instant").mockImplementation(() =>
      Temporal.Instant.fromEpochMilliseconds(++reads <= ticks ? 0 : 2),
    );
    try {
      return classifyIgnored(root, ["website/"], 1);
    } finally {
      clock.mockRestore();
    }
  };
  for (const ticks of [1, 2, 3, 4]) expect(scan(ticks)).toMatchObject(timedOut);
  expect(scan(5)).toMatchObject({
    ok: true,
    value: { rebuildable: ["website/"] },
  });
});

test("lsof's warnings set aside only mounts that neither hold the worktree nor lie inside it", () => {
  const tree = ["/home/dev/trees/app", "/data/trees/app"];
  const warning = (mount: string) =>
    `lsof: WARNING: can't stat() fuse.portal file system ${mount}\n      Output information may be incomplete.\n`;
  const unrelated = (stderr: string) =>
    onlyUnrelatedMountWarnings(stderr, tree);
  expect(unrelated(warning("/run/user/1000/doc"))).toBe(true);
  expect(
    unrelated(
      "lsof: WARNING: can't stat() nsfs file system /run/docker/netns/default\r\n",
    ),
  ).toBe(true);
  expect(unrelated(warning("/home/dev/trees/application"))).toBe(true);
  // The line lsof adds where the mount table supplies a device number.
  const assumed = '      assuming "dev=1000006" from mount table\n';
  expect(unrelated(warning("/Volumes/Backups") + assumed)).toBe(true);
  expect(unrelated(warning("/home/dev") + assumed)).toBe(false);
  expect(unrelated(assumed)).toBe(false);
  // The worktree's own mount, as given or as resolved, or a mount inside it.
  expect(unrelated(warning("/home/dev"))).toBe(false);
  expect(unrelated(warning("/"))).toBe(false);
  expect(unrelated(warning("/data/trees/app"))).toBe(false);
  expect(unrelated(warning("/home/dev/trees/app/node_modules/.cache"))).toBe(
    false,
  );
  // A name lsof escaped, a stray continuation line, any other line.
  expect(unrelated(warning("/run/user/1000/my\\040doc"))).toBe(false);
  expect(unrelated("      Output information may be incomplete.\n")).toBe(
    false,
  );
  expect(
    unrelated(
      `${warning("/run/user/1000/doc")}lsof: WARNING: can't stat(/home/dev/trees/app): Permission denied\n`,
    ),
  ).toBe(false);
  expect(unrelated("lsof: no pwd entry for UID 1001\n")).toBe(false);
});

describe("the holder reading of one lsof run", () => {
  const tree = "/home/dev/trees/app";
  const warning = (type: string, mount: string) =>
    `lsof: WARNING: can't stat() ${type} file system ${mount}\n      Output information may be incomplete.\n`;
  // The standard error of `lsof -nP -F pfn +D <worktree>` on a host with a
  // desktop session and a container runtime: it exits 1 on these alone.
  const unrelated = [
    warning("fuse.portal", "/run/user/1000/doc"),
    warning("fuse.portal", "/run/user/1001/doc"),
    warning("nsfs", "/run/docker/netns/default"),
    warning(
      "overlay",
      "/var/lib/docker/rootfs/overlayfs/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    ),
  ].join("");
  const listing = `p4242\nfcwd\nn${tree}\n`;
  const reading = (
    over: Partial<Parameters<typeof holderReading>[0]>,
    resolved: string | null = tree,
  ) =>
    holderReading(
      {
        code: 1,
        stdout: "",
        stderr: "",
        timedOut: false,
        bufferExceeded: false,
        ...over,
      },
      () => resolved,
      tree,
    );

  test("a listed holder is held, and no listing is not held, whatever the exit status over unrelated warnings", () => {
    expect(reading({ stdout: listing, stderr: unrelated })).toEqual({
      held: true,
    });
    expect(reading({ code: 0, stdout: listing })).toEqual({ held: true });
    expect(reading({ code: 2, stdout: listing, stderr: unrelated })).toEqual({
      held: true,
    });
    expect(reading({ stderr: unrelated })).toEqual({ held: false });
    expect(reading({})).toEqual({ held: false });
  });

  test("a listed holder stays held beside a warning about the worktree's own mount", () => {
    expect(
      reading({
        stdout: listing,
        stderr: unrelated + warning("ext4", "/home/dev"),
      }),
    ).toEqual({ held: true });
  });

  test("no listing beside a warning that could hide a holder is unknown, and says why", () => {
    for (const stderr of [
      unrelated + warning("ext4", "/home/dev"),
      unrelated + warning("ext4", `${tree}/node_modules/.cache`),
      unrelated + warning("fuse.portal", "/run/user/1000/my\\040doc"),
      "lsof: no pwd entry for UID 1001\n",
    ])
      expect(reading({ stderr })).toEqual({
        held: null,
        unknown: expect.stringContaining("more than warnings about unrelated"),
      });
    expect(reading({ stderr: unrelated }, null)).toEqual({
      held: null,
      unknown: "the worktree path could not be resolved",
    });
  });

  test("a killed, timed-out or cut-off run is unknown even with unrelated warnings and a listing", () => {
    expect(
      reading({ stderr: unrelated, stdout: listing, signal: "SIGKILL" }),
    ).toEqual({ held: null, unknown: "lsof was killed by SIGKILL" });
    expect(reading({ stderr: unrelated, code: 124, timedOut: true })).toEqual({
      held: null,
      unknown: "lsof ran past its deadline",
    });
    expect(
      reading({ stderr: unrelated, stdout: listing, bufferExceeded: true }),
    ).toEqual({ held: null, unknown: "lsof's output was cut off" });
  });

  test("an exit status that is no listing is unknown", () => {
    expect(reading({ code: 0, stderr: unrelated })).toEqual({
      held: null,
      unknown: "lsof exited 0 without listing a process",
    });
    expect(reading({ code: 127, stderr: unrelated })).toEqual({
      held: null,
      unknown: "lsof exited 127 without a listing",
    });
  });
});

test.skipIf(process.platform !== "linux")(
  "a container's hidden process lsof passes over leaves the holder unknown only when it mounts the worktree",
  () => {
    const root = mkdtempSync(join(tmpdir(), "gc-hidden-holder-"));
    const bin = join(root, "bin");
    const tree = join(root, "tree");
    mkdirSync(bin);
    mkdirSync(tree);
    writeFakeProgram(join(bin, "lsof"), "#!/bin/sh\nexit 1\n");
    // The working-directory probe finds process 4242 hidden, its links not its
    // user's, and in a nested namespace, with `source` of the host's one file system among its mounts.
    const reading = (source: string): unknown => {
      writeFakeProgram(
        join(bin, "sh"),
        `#!/bin/sh
case "$2:$3" in
  *"exec find"*) printf '/proc/1\\t/\\nhidden /proc/4242\\n' ;;
  *:sh) printf '==self==\\nNStgid:\\t9\\n==rc:0==\\n==pid:4242==\\nNStgid:\\t4242\\t1\\n==rc:0==\\n' ;;
  *:mounts) printf '==self==\\n2 1 8:1 / /\\n==rc:0==\\n==pid:4242==\\n9 8 0:50 / /\\n10 9 8:1 %s /w\\n==rc:0==\\n' '${source}' ;;
  *) exit 9 ;;
esac
`,
      );
      const module = resolve(
        import.meta.dir,
        "../../../../packages/harness/src/gc/kinds/worktree-git.ts",
      );
      const read = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `const { holderOf } = await import(${JSON.stringify(module)});
console.log(JSON.stringify(await holderOf(${JSON.stringify(tree)})));`,
        ],
        {
          env: {
            ...process.env,
            PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
          },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 30_000,
        },
      );
      expectSpawnExit(read, 0);
      return JSON.parse(read.stdout.toString());
    };
    expect(reading(join(root, "elsewhere"))).toEqual({ held: false });
    expect(reading(tree)).toEqual({
      held: null,
      unknown: expect.stringContaining(
        "process 4242 runs in a nested PID namespace that mounts",
      ),
    });
  },
  60_000,
);
