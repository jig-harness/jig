/**
 * drive-pr suite: which record of a pass counts, what a refusal says, and
 * what a driver does when its pass cannot be put on record.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { lockIdentity } from "../../../plugin/shared/liveness.ts";
import {
  acquire,
  acquireAfterPendingPass,
  type DriveLock,
  release,
  renewLock,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/locks.ts";
import {
  fallbackPath,
  forgetPendingPass,
  RUNNING,
  pendingPassFault,
  pendingPassReason,
  rememberPendingPass,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/pending-pass-record.ts";
import { pendingPassStart } from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-processes.ts";
import { driveDb } from "../../../packages/harness/src/skills/drive-pr/lib/state/db.ts";
import { refuseWrites, runDriveIn } from "./drive-loop-harness.ts";
import { useDrivePrSuite, writeFixture } from "./drive-pr-harness.ts";
import { deadPid, trackedTree } from "./drive-pr-pickup-fixtures.ts";
import {
  agentCommand,
  agentRuns,
  killDriverAt,
  livingAgents,
  type PassBreak,
  STORAGE_THEN,
  writeDriverHook,
} from "./pass-record-fixtures.ts";
import { lockRow, putLock, removeLock } from "./state-rows.ts";

useDrivePrSuite();

const PASS = { token: "11111111-2222", pgid: undefined, start: undefined };
/** The same pass once it runs: only then may its record go to the file. */
const STARTED = { ...PASS, pgid: 999_999_999 };
const NAMES = ["pr-drive-worktree-x", "pr-drive-999"];
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    writeFileSync(join(dir, "release"), "");
    while (livingAgents(dir).length > 0) await Bun.sleep(20);
  }
});

function fixture(name: string) {
  const tree = trackedTree(name);
  const { dir, stateDir } = writeFixture(
    { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] },
    tree,
  );
  dirs.push(dir);
  return { dir, stateDir, tree };
}

/** Both locks of a drive, taken by this process. */
function taken(stateDir: string): [DriveLock, DriveLock] {
  const locks = NAMES.map((name) => ({ stateDir, name, what: name }));
  for (const lock of locks) acquire(lock, "999");
  return locks as [DriveLock, DriveLock];
}

/** The holder of every lock in `stateDir` dies. */
async function killHolder(stateDir: string): Promise<void> {
  const pid = await deadPid();
  driveDb(stateDir).db.run("UPDATE locks SET pid = ?, start = ''", [pid]);
}

const tokenOf = (lock: DriveLock) => lock.nonce ?? "";
const fallbackOf = (lock: DriveLock) =>
  fallbackPath(lock.stateDir, tokenOf(lock));
const fallbacks = (stateDir: string) =>
  readdirSync(stateDir).filter((name) => name.startsWith("pending-pass-"));
const reasonOf = (lock: DriveLock) => {
  const row = lockRow(lock.stateDir, lock.name);
  return row === null ? null : pendingPassReason(row, lock.stateDir);
};
const faultOf = (lock: DriveLock) => {
  const row = lockRow(lock.stateDir, lock.name);
  if (row === null) throw new Error("the lock vanished");
  return pendingPassFault(row, lock.stateDir);
};

/** What a start that refuses says, and its exit. */
async function refusal(lock: DriveLock): Promise<string> {
  const said: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((line) => {
    said.push(String(line));
  });
  try {
    await acquireAfterPendingPass(lock, "999");
    throw new Error("the start did not refuse");
  } catch (error) {
    expect(error).toMatchObject({ code: 11 });
    return said.join("\n");
  } finally {
    spy.mockRestore();
  }
}

describe("the record of a pass", () => {
  it("survives a renewal that rewrites the lock's diagnostics", () => {
    const { stateDir } = fixture("renewed");
    const [lock, other] = taken(stateDir);
    expect(rememberPendingPass([lock, other], PASS, RUNNING)).toBe("recorded");
    const diag = {
      pr: "999",
      worktree: "/tree",
      log: "/log",
      started: "2026-12-29T00:00:00.000Z",
      account: { account: "b", vendor: null, provenance: "p", reason: null },
    };
    expect(renewLock(lock, diag)).toBe(true);
    const detail = JSON.parse(lockRow(stateDir, lock.name)?.detail ?? "{}");
    expect(detail).toMatchObject({
      ...diag,
      pendingPass: { token: PASS.token, reason: RUNNING },
    });
  });

  it("is written nowhere once one of the locks is another driver's", () => {
    const { stateDir } = fixture("lost");
    const [lock, other] = taken(stateDir);
    putLock(stateDir, other.name, { token: "another" });
    expect(rememberPendingPass([lock, other], PASS, RUNNING)).toBe("lost");
    expect(fallbacks(stateDir)).toEqual([]);
    expect(lockRow(stateDir, lock.name)?.detail).toBeNull();
    expect(lockRow(stateDir, other.name)?.detail).toBeNull();
  });

  it("is written nowhere after the start either, when a read-only database hides the loss", () => {
    const { stateDir } = fixture("lost-read-only");
    const [lock, other] = taken(stateDir);
    expect(rememberPendingPass([lock, other], PASS, RUNNING)).toBe("recorded");
    putLock(stateDir, other.name, { token: "another" });
    const { db } = driveDb(stateDir);
    db.run("PRAGMA query_only = 1");
    try {
      expect(rememberPendingPass([lock, other], STARTED, RUNNING)).toBe("lost");
    } finally {
      db.run("PRAGMA query_only = 0");
    }
    expect(fallbacks(stateDir)).toEqual([]);
  });

  it.each(["its own", "a lost"])(
    "is written nowhere before the start beside %s lock while the storage is busy",
    (whose) => {
      const { stateDir } = fixture(`busy-${whose.replace(" ", "-")}`);
      const [lock, other] = taken(stateDir);
      const { db } = driveDb(stateDir);
      if (whose === "a lost")
        putLock(stateDir, other.name, { token: "another" });
      const said = spyOn(console, "error").mockImplementation(() => undefined);
      const busy = spyOn(db, "transaction").mockImplementationOnce(() => {
        throw new Error("database is locked");
      });
      try {
        expect(rememberPendingPass([lock, other], PASS, RUNNING)).toBe(
          "failed",
        );
        expect(busy).toHaveBeenCalledTimes(1);
        expect(String(said.mock.calls[0])).toContain("database is locked");
      } finally {
        busy.mockRestore();
        said.mockRestore();
      }
      expect(fallbacks(stateDir)).toEqual([]);
      expect(lockRow(stateDir, lock.name)?.detail).toBeNull();
    },
  );

  it("is the fallback file's once its pass runs and the row cannot be written", () => {
    const { stateDir } = fixture("later");
    const locks = taken(stateDir);
    const [lock] = locks;
    rememberPendingPass(locks, PASS, "first");
    const allow = refuseWrites(stateDir, "locks", {}, ["detail"]);
    expect(rememberPendingPass(locks, STARTED, "second")).toBe("recorded");
    expect(reasonOf(lock)).toBe("second");
    allow();
    expect(rememberPendingPass(locks, STARTED, "third")).toBe("recorded");
    expect(fallbacks(stateDir)).toEqual([]);
    expect(reasonOf(lock)).toBe("third");
    forgetPendingPass(locks);
    expect(fallbacks(stateDir)).toEqual([]);
    expect(reasonOf(lock)).toBeNull();
  });

  it.skipIf(
    skipsOnWindows(
      "process-lifecycle",
      "what is left of a pass is found by its POSIX process group and ended by a signal",
    ),
  )(
    "is the row's beside a file of the same pass that names no group",
    async () => {
      const { stateDir } = fixture("no-group");
      const locks = taken(stateDir);
      const [lock] = locks;
      // What is left of the pass: in its group, without its token.
      const left = Bun.spawn(["sleep", "60"], { detached: true });
      try {
        const started = { pgid: left.pid, start: pendingPassStart(left.pid) };
        rememberPendingPass(locks, { ...PASS, ...started }, RUNNING);
        const row = JSON.parse(lockRow(stateDir, lock.name)?.detail ?? "{}");
        const { pgid: _, ...early } = row.pendingPass;
        writeFileSync(fallbackOf(lock), JSON.stringify({ ...early, seq: 1 }));
        await killHolder(stateDir);
        expect((await faultOf(lock)) ?? "clear").toContain("sleep");
      } finally {
        left.kill("SIGKILL");
        await left.exited;
      }
      expect(await faultOf(lock)).toBeNull();
    },
  );

  it.each(["cut", "of another pass"])(
    "refuses beside a fallback file that is %s, until the host has restarted",
    async (how) => {
      const { stateDir } = fixture(`unreadable-${how.replaceAll(" ", "-")}`);
      const locks = taken(stateDir);
      const [lock] = locks;
      rememberPendingPass(locks, PASS, RUNNING);
      writeFileSync(
        fallbackOf(lock),
        how === "cut" ? "{" : JSON.stringify({ token: "old", reason: "old" }),
      );
      await killHolder(stateDir);
      expect(await faultOf(lock)).toBe(
        "the retained pass identity is unreadable",
      );
      const next = { stateDir, name: lock.name, what: "next" };
      expect(await refusal(next)).toContain("identity is unreadable");
      expect(existsSync(fallbackOf(lock))).toBe(true);
      driveDb(stateDir).db.run("UPDATE locks SET boot_id = 'earlier'");
      if (lockIdentity().bootId !== "") {
        await acquireAfterPendingPass(next, "999");
        expect(fallbacks(stateDir)).toEqual([]);
      }
    },
  );

  it("goes with its own token, on a release as on a takeover", async () => {
    const { stateDir } = fixture("own-token");
    const locks = taken(stateDir);
    const [lock, other] = locks;
    const allow = refuseWrites(stateDir, "locks", {}, ["detail"]);
    rememberPendingPass(locks, STARTED, RUNNING);
    allow();
    expect(fallbacks(stateDir)).toHaveLength(2);
    release(other);
    expect(fallbacks(stateDir)).toEqual([`pending-pass-${tokenOf(lock)}.json`]);
    removeLock(stateDir, lock.name);
    release(lock);
    expect(fallbacks(stateDir)).toEqual([]);
  });

  it("is refused in words that name one row, whose removal frees no other clone's lock", async () => {
    const { stateDir } = fixture("words");
    const [lock, other] = taken(stateDir);
    rememberPendingPass([lock, other], PASS, RUNNING);
    // Another clone drives a pull request of the same number.
    const { db, clone } = driveDb(stateDir);
    db.run(
      `INSERT INTO locks SELECT 'another-clone', name, 'its-token', label, pid, host_id, host, boot_id, start, platform, detail, acquired_at, renewed_at FROM locks WHERE clone = ?`,
      [clone],
    );
    await killHolder(stateDir);
    // A namespace this start cannot look into.
    db.run(
      "UPDATE locks SET detail = json_set(detail, '$.pendingPass.namespace', 'pid:[1]')",
    );
    const next = { stateDir, name: other.name, what: "PR #999" };
    const said = await refusal(next);
    const named = /clone (\S+), token (\S+),/.exec(said);
    expect(named?.slice(1)).toEqual([clone, tokenOf(other)]);
    expect(said).toContain(hostname());
    expect(said).toContain(fallbackOf(other));
    expect(
      db.run("DELETE FROM locks WHERE clone = ? AND token = ?", [
        named?.[1] ?? "",
        named?.[2] ?? "",
      ]).changes,
    ).toBe(1);
    await acquireAfterPendingPass(next, "999");
  });
});

describe.skipIf(process.platform !== "linux")(
  "a driver whose pass cannot be recorded",
  () => {
    const breaking = (at: ReturnType<typeof fixture>, how: PassBreak) =>
      runDriveIn(
        at.dir,
        at.stateDir,
        ["--no-head-sync", "--max-rounds", "2", "--", ...agentCommand(at.dir)],
        at.tree,
        { preload: writeDriverHook(at.dir), env: { JIG_BREAK: how } },
      );

    it("starts no pass when the row cannot be written, though the file could be", async () => {
      const at = fixture("unwritable");
      const r = await breaking(at, "record");
      expectSpawnExit({ ...r, stdout: null }, 1);
      expect(r.stderr).toContain("refused the pass: Error: the storage is");
      expect(fallbacks(at.stateDir)).toEqual([]);
      expect(r.stderr).toContain("not starting the pass: it could not");
      expect(agentRuns(at.dir)).toEqual([]);
      expect(lockRow(at.stateDir, "pr-drive-999")).toBeNull();
    }, 60_000);

    it("starts no pass once a lock is another driver's", async () => {
      const at = fixture("stolen");
      const r = await breaking(at, "lock");
      expectSpawnExit({ ...r, stdout: null }, 11);
      expect(r.stderr).toContain("another driver recovered a drive lock");
      expect(agentRuns(at.dir)).toEqual([]);
      expect(fallbacks(at.stateDir)).toEqual([]);
      expect(lockRow(at.stateDir, "pr-drive-999")?.token).toBe("another");
    }, 60_000);

    it("stops the pass it started when its group's number can be saved in neither place", async () => {
      const at = fixture("group-unsaved");
      const r = await breaking(at, "group");
      expectSpawnExit({ ...r, stdout: null }, 1);
      expect(r.stderr).toContain("cannot record the started pass; stopping it");
      expect(livingAgents(at.dir)).toEqual([]);
      expect(agentRuns(at.dir).length).toBeLessThan(2);
      expect(lockRow(at.stateDir, "pr-drive-999")).toBeNull();
    }, 60_000);
  },
);

describe.skipIf(process.platform !== "linux").each([
  ["the pull request's", "pr-drive-999"],
  ["the tree's", "pr-drive-worktree-*"],
])("a driver that loses %s lock right after the start", (_, lost) => {
  it.each(STORAGE_THEN)(
    "ends the agent that ignores the first signal before it lets go of the other lock, the storage %s",
    async (then) => {
      const at = fixture(`late-${lost.length}-${then}`);
      const drive = (stubborn: boolean) => [
        "--no-head-sync",
        "--max-rounds",
        "2",
        "--",
        ...agentCommand(at.dir, false, stubborn),
      ];
      const r = await runDriveIn(at.dir, at.stateDir, drive(true), at.tree, {
        preload: writeDriverHook(at.dir),
        env: { JIG_LOSE: lost, JIG_THEN: then },
      });
      expect(existsSync(join(at.dir, "worked-on"))).toBe(false);
      expect(existsSync(join(at.dir, "released-early"))).toBe(false);
      expect(livingAgents(at.dir)).toEqual([]);
      expect(agentRuns(at.dir)).toHaveLength(1);
      // Where no write lands, the row it still holds cannot be deleted either,
      // and that failed release is its exit.
      expectSpawnExit({ ...r, stdout: null }, then === "writable" ? 11 : 1);
      expect(r.stderr).toContain("the pass was stopped; not driving further");
      expect(fallbacks(at.stateDir)).toEqual([]);
      const { db } = driveDb(at.stateDir);
      const owner = db.query("SELECT token FROM locks WHERE name GLOB ?");
      expect(owner.get(lost)).toEqual({ token: "another" });
      writeFileSync(join(at.dir, "release"), "");
      const next = await runDriveIn(at.dir, at.stateDir, drive(false), at.tree);
      const later = agentRuns(at.dir).slice(1);
      expect(later.flatMap((run) => run.beside)).toEqual([]);
      // Only an unrelated process of this user that cannot be read may refuse it.
      if (later.length === 0)
        expect(next.stderr).toContain("could not be inspected");
    },
    90_000,
  );
});

it.skipIf(process.platform !== "linux").each([
  ["the pull request's", "pr-drive-999"],
  ["the tree's", "pr-drive-worktree-*"],
])(
  "a driver that loses %s lock right after the start ends a helper whose agent is gone before it lets go of the other lock",
  async (_, lost) => {
    const at = fixture(`late-helper-${lost.length}`);
    const args = ["--no-head-sync", "--", ...agentCommand(at.dir, true, true)];
    const r = await runDriveIn(at.dir, at.stateDir, args, at.tree, {
      preload: writeDriverHook(at.dir),
      env: { JIG_LOSE: lost, JIG_THEN: "read-only", JIG_AGENTS: "2" },
    });
    expect(agentRuns(at.dir)).toHaveLength(2);
    expect(existsSync(join(at.dir, "released-early"))).toBe(false);
    if (!r.stderr.includes("could not be inspected"))
      expect(livingAgents(at.dir)).toEqual([]);
  },
  60_000,
);

describe.skipIf(process.platform !== "linux")(
  "a host without /proc (macOS)",
  () => {
    const start = async (at: ReturnType<typeof fixture>, args: string[]) => {
      const preload = writeDriverHook(at.dir);
      const env = { JIG_AS_MAC: "1", DRIVE_PR_PROC_ROOT: join(at.dir, "none") };
      return await runDriveIn(at.dir, at.stateDir, args, at.tree, {
        preload,
        env,
      });
    };
    const argsOf = (dir: string) => [
      "--no-head-sync",
      "--max-rounds",
      "2",
      "--",
      ...agentCommand(dir),
    ];

    it.each([
      "between start and the group's number",
      "in the pass",
      "between record and start",
    ] as const)(
      "a driver killed %s leaves no second agent, and only a group on record lets the next start go on",
      async (step) => {
        const at = fixture(`mac-${step.replaceAll(/\W+/g, "-")}`);
        const args = argsOf(at.dir);
        await killDriverAt(step, at, args, {
          JIG_AS_MAC: "1",
          DRIVE_PR_PROC_ROOT: join(at.dir, "none"),
        });
        const ran = agentRuns(at.dir).length;
        const beside = await start(at, args);
        expectSpawnExit({ ...beside, stdout: null }, 11);
        expect(agentRuns(at.dir)).toHaveLength(ran);
        writeFileSync(join(at.dir, "release"), "");
        while (livingAgents(at.dir).length > 0) await Bun.sleep(20);
        const after = await start(at, args);
        if (step === "in the pass") {
          expect(after.stderr).not.toContain("unwitnessed pass");
          expect(agentRuns(at.dir).length).toBeGreaterThan(ran);
        } else {
          expectSpawnExit({ ...after, stdout: null }, 11);
          expect(after.stderr).toMatch(
            /no process group.*\n.*clone \S+, token/,
          );
          expect(agentRuns(at.dir)).toHaveLength(ran);
        }
      },
      60_000,
    );
  },
);
