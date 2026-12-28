import { expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { gitEnvironment } from "../../../../packages/harness/src/gc/git.ts";
import { scratchProof } from "../../../../packages/harness/src/gc/kinds/scratch.ts";
import { worktreeActivity } from "../../../../packages/harness/src/gc/kinds/worktree-git.ts";
import { reaperEnvironment } from "../../../../packages/harness/src/gc/kinds/tool-state.ts";
import { receiptsKind } from "../../../../packages/harness/src/gc/kinds/receipts.ts";
import {
  exclusiveGcLock,
  exclusiveInstallLock,
  sharedGcLock,
} from "../../../../packages/harness/src/shared/gc-lock.ts";
import { withFileLock } from "../../../../plugin/shared/file-lock.ts";
import type { Outcome } from "../../../../plugin/shared/outcome.ts";
import { SCRATCH_OWNER_FILE } from "../../../../packages/harness/src/shared/scratch-owner.ts";
import {
  boundDeclaration,
  parseMachine,
} from "../../../../packages/harness/src/gc/config.ts";
import { parseDeclaration } from "../../../../packages/harness/src/shared/gc-declaration.ts";
import { jobFiles } from "../../../../packages/harness/src/gc/scheduler/scheduler.ts";
import { gcJobSpec } from "../../../../packages/harness/src/gc/job-spec.ts";
import {
  argumentsFor,
  scheduledCollection,
} from "../../../../packages/harness/src/gc/cli.ts";
import {
  readReceipt,
  writeReceipt,
  receiptPaths,
} from "../../../../packages/harness/src/gc/receipts.ts";
import type { Receipt } from "../../../../packages/harness/src/gc/types.ts";

const root = () => mkdtempSync(join(tmpdir(), "gc-safety-"));
/** A process that has exited, for a lock whose holder is gone. */
function exitedPid(): number {
  const child = Bun.spawnSync([process.execPath, "-e", "0"]);
  expectSpawnExit(child, 0);
  return child.pid;
}
function record(dir: string, pid: number, start: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, SCRATCH_OWNER_FILE),
    JSON.stringify({
      version: 1,
      pid,
      start,
      createdAt: "2000-01-01T00:00:00.000Z",
    }),
  );
}
const later = Date.now() + 10 * 86_400_000;
/** The value of an outcome a test expects to succeed. */
function value<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error(outcome.failure.reason);
  return outcome.value;
}
test("an old scope without registration is a finding", () => {
  expect(value(scratchProof(root(), [], 7, later)).state).toBe("finding");
});
test("an owner in a nested scope vetoes its dead parent's collection", () => {
  const dir = root();
  record(dir, 1, "old");
  record(join(dir, "child"), 2, "live");
  const proof = scratchProof(
    dir,
    [{ pid: 2, start: "live", ppid: 0, pgid: 2, stat: "R", args: "" }],
    7,
    later,
  );
  expect(value(proof).state).toBe("live");
});
test("reused pids do not revive an owner, but scratch still reports only", () => {
  const dir = root();
  record(dir, 2, "old");
  expect(
    value(
      scratchProof(
        dir,
        [{ pid: 2, start: "new", ppid: 0, pgid: 2, stat: "R", args: "" }],
        7,
        later,
      ),
    ),
  ).toMatchObject({ state: "dead", reportOnly: expect.any(String) });
});
test("unreadable identities and process tables fail closed", () => {
  const dir = root();
  record(dir, 2, "old");
  expect(value(scratchProof(dir, null, 7, later)).state).toBe("unverified");
  expect(
    value(
      scratchProof(
        dir,
        [{ pid: 2, start: "", ppid: 0, pgid: 2, stat: "R", args: "" }],
        7,
        later,
      ),
    ).state,
  ).toBe("unverified");
});
test("an owner recorded without a process identity keeps its scope", () => {
  const dir = root();
  writeFileSync(
    join(dir, SCRATCH_OWNER_FILE),
    JSON.stringify({
      version: 1,
      pid: 2,
      start: null,
      createdAt: "2000-01-01T00:00:00.000Z",
    }),
  );
  expect(value(scratchProof(dir, [], 7, later)).state).toBe("unverified");
});
test("a scope is still recorded where no process table can be read", () => {
  const dir = root();
  const owner = join(
    import.meta.dir,
    "../../../../packages/harness/src/shared/scratch-owner.ts",
  );
  const result = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `const { writeScratchOwner } = await import(${JSON.stringify(owner)}); writeScratchOwner(${JSON.stringify(dir)});`,
    ],
    {
      env: { PATH: join(dir, "no-process-table"), HOME: dir },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    },
  );
  expectSpawnExit(result, 0);
  expect(
    JSON.parse(readFileSync(join(dir, SCRATCH_OWNER_FILE), "utf8")),
  ).toMatchObject({ version: 1, start: null });
});
test("malformed child ownership prevents proving the parent dead", () => {
  const dir = root();
  record(dir, 1, "old");
  mkdirSync(join(dir, "child"));
  writeFileSync(join(dir, "child", SCRATCH_OWNER_FILE), "{}");
  expect(() => scratchProof(dir, [], 7, later)).toThrow(
    "Invalid scratch owner",
  );
});
test("reader and writer admission exclude each other", async () => {
  const dir = root();
  const release = sharedGcLock("scratch", dir);
  await expect(
    exclusiveGcLock(
      "scratch",
      async () => {
        /* The reader must prevent entry. */
      },
      dir,
    ),
  ).rejects.toThrow("creator holds");
  release();
  await exclusiveGcLock(
    "scratch",
    async () => {
      expect(() => sharedGcLock("scratch", dir)).toThrow(
        "collection in progress",
      );
    },
    dir,
  );
  expect(readdirSync(join(dir, "scratch"))).toEqual([]);
});
test("expired startup admission leaves the scratch writer free", async () => {
  const dir = root();
  await expect(
    exclusiveGcLock("scratch", async () => undefined, dir, {
      admissionDeadline: performance.now() - 1,
    }),
  ).rejects.toThrow("admission deadline elapsed");
  expect(readdirSync(join(dir, "scratch"))).toEqual([]);
  sharedGcLock("scratch", dir)();
});
test("a writer whose process exited blocks collectors, not creators", async () => {
  const dir = root();
  const child = Bun.spawnSync([process.execPath, "-e", "0"]);
  expectSpawnExit(child, 0);
  mkdirSync(join(dir, "scratch"));
  const writer = join(dir, "scratch", "writer");
  writeFileSync(writer, String(child.pid));
  sharedGcLock("scratch", dir)();
  await expect(
    exclusiveGcLock("scratch", async () => undefined, dir),
  ).rejects.toThrow(`${writer} names a process that has exited`);
  writeFileSync(writer, String(process.pid));
  expect(() => sharedGcLock("scratch", dir)).toThrow(writer);
});
test("the install lock takes over a writer whose holder was killed while it held it, and still refuses a live one", async () => {
  const dir = root();
  const lock = join(
    import.meta.dir,
    "../../../../packages/harness/src/shared/gc-lock.ts",
  );
  // An install that exits inside the lock, as one killed there does: its writer stays.
  const killed = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      "const [lock, dir] = process.argv.slice(1); const { exclusiveInstallLock } = await import(lock); await exclusiveInstallLock(async () => process.exit(0), dir);",
      lock,
      dir,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(killed, 0);
  const writer = join(dir, "install", "writer");
  expect(readFileSync(writer, "utf8")).toContain(`"pid":${killed.pid}`);
  const ran: string[] = [];
  await exclusiveInstallLock(async () => {
    ran.push(readFileSync(writer, "utf8"));
  }, dir);
  expect(ran).toHaveLength(1);
  expect(ran[0]).toContain(`"pid":${process.pid}`);
  expect(
    readdirSync(join(dir, "install")).filter((n) => n === "writer"),
  ).toEqual([]);

  writeFileSync(writer, String(process.pid));
  await expect(
    exclusiveInstallLock(async () => undefined, dir),
  ).rejects.toThrow("another collection holds");
});
test("an install lock that loses its takeover says why, and never asks for a live writer to be removed", async () => {
  const dir = root();
  mkdirSync(join(dir, "install"));
  const writer = join(dir, "install", "writer");
  const takeover = { root: join(dir, "install"), name: "writer-takeover" };
  const dead = () => writeFileSync(writer, String(exitedPid()));

  // The writer changes hands while the takeover waits for its lock.
  dead();
  let changed: Promise<unknown> = Promise.resolve();
  await withFileLock(
    writer,
    async () => {
      changed = exclusiveInstallLock(async () => undefined, dir);
      writeFileSync(writer, String(process.pid));
    },
    takeover,
  );
  const lost = await changed.then(
    () => "",
    (error: Error) => error.message,
  );
  expect(lost).toContain(
    `was not taken over from the holder that exited (${writer}`,
  );
  expect(lost).toContain(
    `another process holds it now (${writer} (pid ${process.pid}`,
  );
  expect(lost).not.toContain("remove it");

  // Another process holds the takeover's own lock past the wait.
  dead();
  const waited = await withFileLock(
    writer,
    () =>
      exclusiveInstallLock(async () => undefined, dir).then(
        () => "",
        (error: Error) => error.message,
      ),
    takeover,
  );
  expect(waited?.value).toContain(
    "another process is taking it over: the takeover's lock was not taken in time",
  );
  expect(waited?.value).not.toContain("remove it");
}, 30_000);
test("an admission token in its earlier empty form is judged by the pid its name carries", async () => {
  const dir = root();
  const exited = Bun.spawnSync([process.execPath, "-e", "0"]);
  expectSpawnExit(exited, 0);
  mkdirSync(join(dir, "scratch"));
  const token = join(dir, "scratch", `reader-${exited.pid}-earlier`);
  writeFileSync(token, "");
  await expect(
    exclusiveGcLock("scratch", async () => undefined, dir),
  ).rejects.toThrow(
    `stale admission token ${token} (pid ${exited.pid} on this host): no process has pid ${exited.pid} now`,
  );
  expect(readdirSync(join(dir, "scratch"))).toEqual([
    `reader-${exited.pid}-earlier`,
  ]);
});
test("repository declarations refuse unknown command fields and kinds", () => {
  expect(parseDeclaration({ command: "rm -rf" }, "/repo")).toMatchObject({
    ok: false,
    failure: { code: "configuration", reason: "Unknown gc.command" },
  });
  expect(parseDeclaration({ kinds: ["production"] }, "/repo")).toMatchObject({
    ok: false,
    failure: {
      code: "configuration",
      reason: expect.stringContaining("supports"),
    },
  });
  expect(parseDeclaration({ scratch_prefixes: ["/"] }, "/repo")).toMatchObject({
    ok: false,
    failure: {
      code: "configuration",
      reason: expect.stringContaining("filesystem root"),
    },
  });
});
const declarationRoot = resolve("fixture");
test.each([
  ["null", null],
  ["equivalent paths", ["trees", join(declarationRoot, "trees")]],
])("inactive roots refuse %s", (_label, inactive_worktree_roots) => {
  const worktree_roots = ["trees"];
  expect(parseDeclaration({ worktree_roots }, declarationRoot)).toMatchObject({
    ok: true,
  });
  expect(
    parseDeclaration(
      { worktree_roots, inactive_worktree_roots },
      declarationRoot,
    ),
  ).toMatchObject({
    ok: false,
    failure: { reason: expect.stringContaining("gc.inactive_worktree_roots") },
  });
});
test("a base change can only narrow the confirmed install bounds", () => {
  const installed = value(
    parseDeclaration(
      { kinds: ["scratch"], scratch_prefixes: ["/tmp/test-"] },
      "/repo",
    ),
  );
  const current = value(
    parseDeclaration(
      {
        kinds: ["scratch", "worktrees"],
        scratch_prefixes: ["/tmp/test-", "/tmp/"],
      },
      "/repo",
    ),
  );
  const result = boundDeclaration(current, installed);
  expect(result.widened).toBe(true);
  expect(result.declaration).toEqual(installed);
});
test("a scratch scan past its deadline refuses rather than stalling", () => {
  const scope = root();
  writeFileSync(join(scope, SCRATCH_OWNER_FILE), "{}");
  expect(scratchProof(scope, [], 7, Date.now(), 0)).toMatchObject({
    ok: false,
    failure: {
      code: "timed-out",
      reason: "Scratch scan exceeded its deadline",
    },
  });
});
/** The clock passes the walk's entry check, then expires inside its loop. */
function expiringAfterEntry(body: () => Outcome<unknown>): void {
  let calls = 0;
  const clock = spyOn(Temporal.Now, "instant").mockImplementation(() =>
    Temporal.Instant.fromEpochMilliseconds(calls++ === 0 ? 0 : 2),
  );
  try {
    expect(body()).toMatchObject({
      ok: false,
      failure: {
        code: "timed-out",
        reason: expect.stringContaining("exceeded its deadline"),
      },
    });
  } finally {
    clock.mockRestore();
  }
}
test("a flat directory's walk checks its deadline between entries", () => {
  const scope = root();
  writeFileSync(join(scope, SCRATCH_OWNER_FILE), "{}");
  for (const name of ["a", "b"]) writeFileSync(join(scope, name), "");
  expiringAfterEntry(() => scratchProof(scope, [], 7, 0, 1));
  expiringAfterEntry(() => worktreeActivity(scope, scope, 1));
});
test("machine guards cannot shorten the kind's default or add authority", () => {
  const refusal = (reason: string) => ({
    ok: false,
    failure: { code: "configuration", reason: expect.stringContaining(reason) },
  });
  expect(parseMachine({ idle_days: { scratch: 1 } })).toMatchObject(
    refusal("integer from 7"),
  );
  expect(parseMachine({ scratch_prefixes: ["/tmp/"] })).toMatchObject(
    refusal("Unknown"),
  );
  expect(parseMachine({ hour: 24 })).toMatchObject(refusal("integer"));
  for (const days of [3, 366, "7", null])
    expect(parseMachine({ prune_idle_days: days })).toMatchObject(
      refusal("gc.prune_idle_days must be 0 or an integer from 7 to 365"),
    );
  expect(value(parseMachine({ prune_idle_days: 0 })).prune_idle_days).toBe(0);
  expect(value(parseMachine({ prune_idle_days: 14 })).prune_idle_days).toBe(14);
  expect(value(parseMachine({}))).not.toHaveProperty("prune_idle_days");
});
test("the schedule reports daily and collects weekly or under pressure", () => {
  const policy = { collect_day: 0, min_free_bytes: 100 };
  expect(
    scheduledCollection(policy, Temporal.PlainDate.from("2026-10-19"), 200),
  ).toBe(false);
  expect(
    scheduledCollection(policy, Temporal.PlainDate.from("2026-10-18"), 200),
  ).toBe(true);
  expect(
    scheduledCollection(policy, Temporal.PlainDate.from("2026-10-19"), 50),
  ).toBe(true);
});
test("low disk space triggers collection on a report day by default", () => {
  const monday = Temporal.PlainDate.from("2026-10-19");
  expect(scheduledCollection(value(parseMachine({})), monday, 1)).toBe(true);
  expect(
    scheduledCollection(value(parseMachine({ min_free_bytes: 0 })), monday, 1),
  ).toBe(false);
});
test("scheduler files preserve exact argv and explicit environment", () => {
  const job = {
    command: ["/opt/bun", "/cache/jig's plugin/jig.ts", "gc", "--scheduled"],
    env: { PATH: "/bin:/a b", JIG_HOME: "/a&b" },
    spec: gcJobSpec(4),
  };
  expect(jobFiles("launchd", job)["dev.jig.gc.plist"]).toContain("/a&amp;b");
  expect(jobFiles("systemd", job)["jig-gc.service"]).toContain(
    '"/cache/jig\'s plugin/jig.ts"',
  );
  expect(jobFiles("cron", job).crontab).toContain("'\\''");
  expect(() => jobFiles("cron", { ...job, command: ["bad\ncommand"] })).toThrow(
    "line breaks",
  );
  expect(
    jobFiles("cron", { ...job, env: { LOCK_NAME: "50%" } }).crontab,
  ).toContain("'LOCK_NAME=50\\%'");
  expect(() =>
    jobFiles("cron", { ...job, env: { LOCK_NAME: "a\\%b" } }),
  ).toThrow("backslash before %");
});
test("bad arguments are refused before a sweep", () => {
  for (const args of [
    ["--kind", "unknown"],
    ["--repo"],
    ["--repo", ""],
    ["--wat"],
    ["--collect", "--scheduled"],
    ["--machine"],
  ])
    expect(() => argumentsFor(args)).toThrow();
});
function receipt(
  runId: string,
  date: string,
  kind: "scratch" | "worktrees",
): Receipt {
  return {
    version: 1,
    runId,
    startedAt: date,
    finishedAt: date,
    collect: false,
    completed: true,
    kinds: [{ name: kind, repository: "/repo", declaration: "fixture" }],
    resources: [],
    exitStatus: 0,
  };
}
test("receipt retention preserves the latest run of each kind", async () => {
  const dir = root();
  const old = writeReceipt(
    receipt(
      "2000-01-01T00-00-00.000Z-1-abcd",
      "2000-01-01T00:00:00.000Z",
      "scratch",
    ),
    dir,
  );
  const kept = writeReceipt(
    receipt(
      "2000-01-02T00-00-00.000Z-1-abcd",
      "2000-01-02T00:00:00.000Z",
      "worktrees",
    ),
    dir,
  );
  writeReceipt(
    receipt(
      "2000-01-03T00-00-00.000Z-1-abcd",
      "2000-01-03T00:00:00.000Z",
      "scratch",
    ),
    dir,
  );
  const kind = receiptsKind(30, dir);
  expect(receiptPaths(dir)).toHaveLength(3);
  expect((await kind.prove({ id: old })).state).toBe("dead");
  expect((await kind.prove({ id: kept })).state).toBe("live");
});
test("a receipt whose dates would not sort chronologically is refused", () => {
  const dir = root();
  const path = writeReceipt(
    receipt("2000-10-01T00-00-00.000Z-1-abcd", "October 1, 2000", "scratch"),
    dir,
  );
  expect(readReceipt(path)).toMatchObject({
    ok: false,
    failure: {
      code: "invalid",
      reason: `Invalid collection receipt: ${path}`,
    },
  });
});

test("forge and Git identity overrides are scrubbed case-insensitively", () => {
  expect(
    gitEnvironment({
      GH_REPO: "wrong/repo",
      gh_repo: "wrong/repo",
      GIT_DIR: "/wrong",
      git_work_tree: "/wrong",
      DRIVE_PR_WORKTREE: "/wrong",
      JIG_OVERLAY: "/wrong",
      JIG__GC__KINDS: "[scratch]",
      PATH: "/bin",
    }),
  ).toEqual({ PATH: "/bin" });
});

test("the state reaper keeps the relocated state root but not worktree identity", () => {
  expect(
    reaperEnvironment("/repo", {
      DRIVE_PR_STATE_DIR: "/state",
      DRIVE_PR_WORKTREE: "/wrong",
      PATH: "/bin",
    }),
  ).toEqual({
    DRIVE_PR_STATE_DIR: "/state",
    JIG_CONSUMER_ROOT: "/repo",
    PATH: "/bin",
  });
});

test("systemd escapes command dollars while preserving environment dollars", () => {
  const files = jobFiles("systemd", {
    command: ["/opt/bun", "/cache/jig$version/jig.ts"],
    env: { JIG_HOME: "/a$b%c" },
    spec: gcJobSpec(4),
  });
  expect(files["jig-gc.service"]).toContain(
    'ExecStart="/opt/bun" "/cache/jig$$version/jig.ts"',
  );
  expect(files["jig-gc.service"]).toContain('Environment="JIG_HOME=/a$b%%c"');
});

test("unfinished receipts retain their action evidence even past retention", async () => {
  const dir = root();
  const pending = receipt(
    "2000-01-01T00-00-00.000Z-1-abcd",
    "2000-01-01T00:00:00.000Z",
    "scratch",
  );
  pending.completed = false;
  const path = writeReceipt(pending, dir);
  writeReceipt(
    receipt(
      "2000-01-02T00-00-00.000Z-1-abcd",
      "2000-01-02T00:00:00.000Z",
      "scratch",
    ),
    dir,
  );
  expect((await receiptsKind(30, dir).prove({ id: path })).state).toBe(
    "unverified",
  );
});

test("an unfinished or failed-inventory run never displaces the last completed report", async () => {
  const dir = root();
  const report = writeReceipt(
    receipt(
      "2000-01-01T00-00-00.000Z-1-abcd",
      "2000-01-01T00:00:00.000Z",
      "scratch",
    ),
    dir,
  );
  const pending = receipt(
    "2000-01-02T00-00-00.000Z-1-abcd",
    "2000-01-02T00:00:00.000Z",
    "scratch",
  );
  pending.completed = false;
  writeReceipt(pending, dir);
  const failed = receipt(
    "2000-01-03T00-00-00.000Z-1-abcd",
    "2000-01-03T00:00:00.000Z",
    "scratch",
  );
  failed.resources.push({
    kind: "scratch",
    repository: "/repo",
    resource: "*",
    description: "inventory",
    outcome: "unverified",
    reason: "fixture failure",
  });
  writeReceipt(failed, dir);
  expect((await receiptsKind(30, dir).prove({ id: report })).state).toBe(
    "live",
  );
});

test("regenerable declarations are contained literal paths and protect durable context", () => {
  expect(parseDeclaration(undefined, "/repo")).toMatchObject({
    ok: true,
    value: { regenerable_paths: [".fallow"] },
  });
  expect(
    parseDeclaration({ regenerable_paths: ["dist/", "build/cache"] }, "/repo"),
  ).toMatchObject({
    ok: true,
    value: { regenerable_paths: ["dist", "build/cache"] },
  });
  for (const path of [
    "/outside",
    "../outside",
    "build/../notes",
    ".",
    "build//cache",
    "build/*",
    "C:/cache",
    "build\\cache",
    ".context",
    ".context/notes",
    ".CONTEXT/notes",
    ".context./notes",
    ".git",
  ]) {
    expect(
      parseDeclaration({ regenerable_paths: [path] }, "/repo"),
    ).toMatchObject({ ok: false, failure: { code: "configuration" } });
  }
  const installed = value(
    parseDeclaration({ regenerable_paths: ["build/cache"] }, "/repo"),
  );
  const current = value(
    parseDeclaration({ regenerable_paths: ["build", "build/cache"] }, "/repo"),
  );
  expect(boundDeclaration(current, installed)).toMatchObject({
    widened: true,
    declaration: { regenerable_paths: ["build/cache"] },
  });
  const installedRoot = value(
    parseDeclaration({ regenerable_paths: ["build"] }, "/repo"),
  );
  const narrowedDescendant = value(
    parseDeclaration({ regenerable_paths: ["build/cache"] }, "/repo"),
  );
  expect(boundDeclaration(narrowedDescendant, installedRoot)).toMatchObject({
    widened: false,
    declaration: { regenerable_paths: ["build/cache"] },
  });
});

test("regenerable defaults cannot widen installed authority and an empty list disables them", () => {
  const installed = value(parseDeclaration(undefined, "/repo"));
  const current = value(
    parseDeclaration({ regenerable_paths: [".fallow", "dist"] }, "/repo"),
  );
  expect(boundDeclaration(current, installed)).toMatchObject({
    widened: true,
    declaration: { regenerable_paths: [".fallow"] },
  });
  const disabled = value(parseDeclaration({ regenerable_paths: [] }, "/repo"));
  expect(boundDeclaration(disabled, installed)).toMatchObject({
    widened: false,
    declaration: { regenerable_paths: [] },
  });
});

test("legacy install bounds without regenerable paths grant no path authority", () => {
  const machine = value(
    parseMachine({
      repositories: [
        {
          path: "/repo",
          remote: "origin",
          remote_url: "https://example.invalid/repo.git",
          base_branch: "main",
          bounds: { kinds: [], worktree_roots: [], scratch_prefixes: [] },
        },
      ],
    }),
  );
  expect(machine.repositories[0]?.bounds.regenerable_paths).toEqual([]);
});

test("regenerable collection authority ignores environment overrides and refuses the user file", () => {
  const scope = root();
  const home = join(scope, "home");
  const repo = join(scope, "repo");
  mkdirSync(home);
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, ".config"));
  writeFileSync(
    join(repo, ".config/jig.yaml"),
    "gc:\n  regenerable_paths: []\n",
  );
  const program = `import { gcConfiguration } from ${JSON.stringify(join(import.meta.dir, "../../../../packages/harness/src/gc/config.ts"))}; console.log(JSON.stringify(gcConfiguration(${JSON.stringify(repo)})));`;
  const read = () => {
    const child = Bun.spawnSync([process.execPath, "-e", program], {
      env: {
        ...process.env,
        JIG_HOME: home,
        JIG_CONSUMER_ROOT: repo,
        JIG_OVERLAY: undefined,
        JIG_USER_LAYER: undefined,
        JIG__GC__REGENERABLE_PATHS: "[dist]",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    expectSpawnExit(child, 0);
    return JSON.parse(child.stdout.toString());
  };
  expect(read()).toMatchObject({
    ok: true,
    value: { declaration: { regenerable_paths: [] } },
  });
  writeFileSync(join(home, "jig.yaml"), "gc:\n  regenerable_paths: [dist]\n");
  expect(read()).toMatchObject({
    ok: false,
    failure: {
      reason: expect.stringContaining(
        "gc.regenerable_paths describes one repository",
      ),
    },
  });
});
