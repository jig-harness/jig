/**
 * drive-pr suite: what picking a stopped drive up must refuse, and the edges
 * of what it admits — which comments answer a park, the quota re-arm after a
 * reset or a person's `--window-reopened`, and the holders `--take-over`
 * admits, refuses or leaves running.
 * Shared fixtures live in drive-pr-harness.ts, drive-loop-harness.ts and
 * drive-pr-pickup-fixtures.ts.
 */

import { requireUnshimmedGit } from "../../../../lib/test-helpers/unshimmed-git.ts";
import { describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../../../../lib/test-helpers/script-argv.ts";
import {
  gitCleanEnv,
  HEAD,
  hold,
  park,
  SCRIPTS,
  scratchClean,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import { runDriveIn, state } from "./drive-loop-harness.ts";
import { putLock } from "./state-rows.ts";
import {
  alive,
  deadPid,
  fakeDriver,
  plantPrLock,
  progressAt,
  replyRecordingGh,
  stale,
  loginAccount,
  loginEnv,
  trackedLinkedTree,
  trackedTree,
} from "./drive-pr-pickup-fixtures.ts";

import { classifyEnded } from "../../../dispatch/lib/log.ts";
import type { ReadRecord } from "../../../dispatch/lib/launches.ts";
import { readProbeStop } from "../scripts/lib/status/probe-stop.ts";
import { DRIVE_EXIT } from "../scripts/lib/status/terminal-states.ts";

useDrivePrSuite();

const NOOP = ["sh", "-c", ": pass for 999"];

// Complete driver rounds spawn several helpers; allow their startup under
// parallel test execution without changing the driver's own deadlines.
const MULTI_ROUND_TIMEOUT_MS = 60_000;

/** `drives.ts --doctor --json`'s rows for the fixture's state directory. */
async function doctorRows(
  stateDir: string,
): Promise<
  Array<{ key: string; doctor: { verdict: string; reason: string } | null }>
> {
  const proc = Bun.spawn(
    scriptArgv(join(SCRIPTS, "drives.ts"), "--doctor", "--json"),
    {
      cwd: scratchClean.dir,
      env: { ...gitCleanEnv(), DRIVE_PR_STATE_DIR: stateDir },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expectSpawnExit({ stdout, stderr, exitCode }, 0);
  return JSON.parse(stdout).rows;
}

/** A minute from now: later than any park a test just made. */
const later = () => new Date(Date.now() + 60_000).toISOString();

interface Comment {
  author: string;
  authorAssociation: string;
  body: string;
  dated: "before" | "after";
}

/**
 * PR 999 with one parked thread `PRRT_p`, the given comments on it, and the
 * given pull-request comments (`created_at` after the park).
 */
async function parked(onThread: Comment[], onPr: Comment[] = []) {
  const { dir, stateDir } = writeFixture(
    {
      threads: [
        {
          id: "PRRT_p",
          path: "a.ts",
          bot: true,
          comments: [
            { body: "a finding", bot: true },
            ...onThread.map((c) => ({ ...c, bot: false })),
          ],
        },
      ],
    },
    scratchClean.dir,
  );
  await park(stateDir, "PRRT_p", "thread");
  const file = join(dir, "threads.json");
  const threads = JSON.parse(readFileSync(file, "utf8"));
  const nodes = threads.data.repository.pullRequest.reviewThreads.nodes[0]
    .comments.nodes as Array<{ createdAt: string }>;
  onThread.forEach((c, i) => {
    const node = nodes[i + 1];
    if (node !== undefined && c.dated === "after") node.createdAt = later();
  });
  writeFileSync(file, JSON.stringify(threads));
  const prFile = join(dir, "issue-comments.json");
  const comments = JSON.parse(readFileSync(prFile, "utf8"));
  for (const [i, c] of onPr.entries())
    comments.push({
      id: 7000 + i,
      body: c.body,
      user: { login: c.author },
      author_association: c.authorAssociation,
      created_at: c.dated === "after" ? later() : "2026-09-10T10:00:00Z",
      updated_at: later(),
      html_url: `https://example.invalid/pr-comment-${i}`,
    });
  writeFileSync(prFile, JSON.stringify(comments));
  // The fake forge reads repository permissions from writers.json: the added
  // comments' owners, members and collaborators can write.
  const writersFile = join(dir, "writers.json");
  const writers = new Set<string>(
    JSON.parse(readFileSync(writersFile, "utf8")),
  );
  for (const c of onPr)
    if (["OWNER", "MEMBER", "COLLABORATOR"].includes(c.authorAssociation))
      writers.add(encodeURIComponent(c.author));
  writeFileSync(writersFile, JSON.stringify([...writers]));
  return { dir, stateDir };
}

async function rearm(fixture: { dir: string; stateDir: string }) {
  return runDriveIn(fixture.dir, fixture.stateDir, [
    "--no-head-sync",
    "--max-rounds",
    "1",
    "--",
    ...NOOP,
  ]);
}

describe("what answers a parked item", () => {
  const owner = (body: string, dated: Comment["dated"] = "after"): Comment => ({
    author: "maintainer",
    authorAssociation: "OWNER",
    body,
    dated,
  });

  it("refuses an answer from an author without write access", async () => {
    const r = await rearm(
      await parked([
        { ...owner("Go with option B."), authorAssociation: "CONTRIBUTOR" },
        { ...owner("Go with option B."), authorAssociation: "NONE" },
      ]),
    );
    expectSpawnExit({ ...r, stdout: null }, 8);
    expect(r.stderr).toContain("still waiting on thread PRRT_p");
  });

  it("refuses an answer written before the park", async () => {
    const r = await rearm(await parked([owner("Go with option B.", "before")]));
    expectSpawnExit({ ...r, stdout: null }, 8);
    expect(r.stderr).toContain("still waiting on thread PRRT_p");
  });

  it("ignores what the drive writes: an outcome reply or a marked comment", async () => {
    const r = await rearm(
      await parked(
        [owner("**rejected** — out of scope.")],
        [owner("answer PRRT_p: option B\n<!-- drive-pr-addressed: x -->")],
      ),
    );
    expectSpawnExit({ ...r, stdout: null }, 8);
    expect(r.stderr).toContain("still waiting on thread PRRT_p");
  });

  it(
    "reads a pull-request comment only in the stated answer form",
    async () => {
      const mention = await rearm(
        await parked([], [owner("Looked at PRRT_p, will decide tomorrow.")]),
      );
      expectSpawnExit({ ...mention, stdout: null }, 8);
      const answered = await rearm(
        await parked(
          [],
          [owner("Decisions:\nanswer PRRT_p: go with option B")],
        ),
      );
      expectSpawnExit({ ...answered, stdout: null }, 6);
      expect(answered.stderr).toContain(
        "every parked item on PR #999 is answered",
      );
    },
    MULTI_ROUND_TIMEOUT_MS,
  );
});

describe("re-arming a quota-parked drive on the wall's own account", () => {
  const CLAUDE_PASS = ["claude", "-p", "/jig:drive-pr 999"];

  async function parkedOn(resetAt: string) {
    const fixture = writeFixture({ prState: "MERGED" }, scratchClean.dir);
    const parkedRes = await state(
      fixture.stateDir,
      [
        "quota-park",
        "999",
        "--vendor",
        "claude",
        "--window",
        "weekly",
        "--reset-at",
        resetAt,
        "--account",
        loginAccount("wall@example.invalid"),
      ],
      scratchClean.dir,
    );
    expectSpawnExit({ ...parkedRes, stderr: null }, 0);
    return fixture;
  }

  it("admits it once the recorded reset has passed", async () => {
    const { dir, stateDir } = await parkedOn(
      new Date(Date.now() - 60_000).toISOString(),
    );
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--", ...CLAUDE_PASS],
      undefined,
      { env: loginEnv("wall@example.invalid") },
    );
    expectSpawnExit({ ...r, stdout: null }, 5);
    expect(r.stderr).toContain("its window reset at");
  });

  it("admits it with a person's --window-reopened", async () => {
    const { dir, stateDir } = await parkedOn(later());
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--window-reopened", "--", ...CLAUDE_PASS],
      undefined,
      { env: loginEnv("wall@example.invalid") },
    );
    expectSpawnExit({ ...r, stdout: null }, 5);
    expect(r.stderr).toContain("--window-reopened says the window is open");
  });
});

describe("drive.ts --take-over admits and refuses by the holder", () => {
  async function merged() {
    return writeFixture({ prState: "MERGED" }, scratchClean.dir);
  }

  it("reports an unanswered doctor read as a read failure to dispatch", async () => {
    const { dir, stateDir } = await merged();
    const preload = join(dir, "slow-doctor.ts");
    writeFileSync(
      preload,
      `if (process.argv[1]?.endsWith("drives.ts") && process.argv.includes("--doctor")) {
  for (let line = 1; line <= 4; line++) console.error("doctor diagnostic " + line);
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
`,
    );
    const run = await runDriveIn(
      dir,
      stateDir,
      ["--take-over", "--no-head-sync", "--", ...NOOP],
      undefined,
      {
        env: {
          DRIVE_PR_HELPER_TIMEOUT: "2",
          BUN_OPTIONS: `--preload=${preload}`,
        },
      },
    );
    expectSpawnExit({ ...run, stdout: null }, DRIVE_EXIT.INDETERMINATE);
    expect(run.stderr).toContain("deadline exceeded");
    expect(run.stderr).toContain("exit 124");
    expect(run.stderr).toContain(
      "doctor diagnostic 1 | doctor diagnostic 2 | doctor diagnostic 3",
    );
    expect(run.stderr).not.toContain("doctor diagnostic 4");
    const probe = readProbeStop(run.stderr);
    expect(probe).toMatchObject({
      state: "TAKEOVER_DOCTOR_READ_FAILED",
      failure: "read",
    });
    const at = new Date().toISOString();
    const launch = {
      record: { action: "takeover" },
      state: {
        kind: "ended",
        exit: { at, code: run.exitCode, signal: null, context: run.stderr },
      },
    } as ReadRecord;
    expect(
      classifyEnded(launch, at, { merged: null, takenOver: false }),
    ).toMatchObject({
      class: "read failed",
      reason: expect.stringContaining("drives.ts --doctor"),
    });
  });

  it("admits a dead holder whose tree is clean, recording it DEAD", async () => {
    const { dir, stateDir } = await merged();
    const tree = trackedLinkedTree("takeover-dead");
    plantPrLock(stateDir, await deadPid(), tree);
    await progressAt(stateDir, new Date().toISOString());
    const r = await runDriveIn(dir, stateDir, [
      "--take-over",
      "--no-head-sync",
      "--",
      ...NOOP,
    ]);
    expectSpawnExit({ ...r, stdout: null }, 5);
    expect(r.stderr).toContain("taking the drive over");
    const after = JSON.parse((await state(stateDir, ["get", "999"])).stdout);
    expect(after.takeovers.map((t: { verdict: string }) => t.verdict)).toEqual([
      "DEAD",
    ]);
  });

  it("admits a dead holder whose tree no longer exists, saying what it lost", async () => {
    const { dir, stateDir } = await merged();
    const tree = trackedTree("takeover-vanished");
    rmSync(tree, { recursive: true, force: true });
    plantPrLock(stateDir, await deadPid(), tree);
    await progressAt(stateDir, new Date().toISOString());
    const row = (await doctorRows(stateDir)).find((r) => r.key === "999");
    expect(row?.doctor?.verdict).toBe("DEAD");
    expect(row?.doctor?.reason).toContain(`(${tree}) is missing`);
    const unrelatedTree = trackedLinkedTree("takeover-unrelated");
    const unrelatedPid = await deadPid();
    for (let pr = 1000; pr < 1032; pr++) {
      putLock(stateDir, `pr-drive-${pr}`, {
        pid: unrelatedPid,
        diag: {
          pr: String(pr),
          worktree: unrelatedTree,
          log: join(stateDir, `drive-pr-${pr}.log`),
          started: new Date().toISOString(),
        },
      });
    }
    const extraBinDir = join(dir, "slow-unrelated-probe");
    mkdirSync(extraBinDir);
    writeFileSync(
      join(extraBinDir, "git"),
      '#!/bin/sh\nif [ "$PWD" = "$UNRELATED_TREE" ] && [ "$1" = status ]; then exec tail -f /dev/null; fi\nexec "$FIXTURE_GIT" "$@"\n',
      { mode: 0o755 },
    );
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--take-over", "--no-head-sync", "--", ...NOOP],
      undefined,
      {
        extraBinDir,
        env: {
          DRIVE_PR_HELPER_TIMEOUT: "4",
          FIXTURE_GIT: requireUnshimmedGit(),
          UNRELATED_TREE: unrelatedTree,
        },
      },
    );
    expectSpawnExit({ ...r, stdout: null }, 5);
    expect(r.stderr).toContain("is missing");
    expect(r.stderr).toContain("taking the drive over");
    const after = JSON.parse((await state(stateDir, ["get", "999"])).stdout);
    expect(after.takeovers).toHaveLength(1);
    expect(after.takeovers[0].verdict).toBe("DEAD");
    expect(after.takeovers[0].vanishedTree).toBe(tree);
  });

  it("refuses a stale lock whose process is still alive", async () => {
    const owner = fakeDriver();
    try {
      const { dir, stateDir } = await merged();
      // An old heartbeat makes the lock stale while its process still runs.
      plantPrLock(
        stateDir,
        owner.pid,
        scratchClean.dir,
        new Date(Date.now() - 10 * 60_000).toISOString(),
      );
      await progressAt(stateDir, new Date().toISOString());
      const r = await runDriveIn(
        dir,
        stateDir,
        ["--take-over", "--no-head-sync", "--", ...NOOP],
        undefined,
        { env: { DRIVE_PR_LOCK_HEARTBEAT_MIN: "5" } },
      );
      expectSpawnExit({ ...r, stdout: null }, 11);
      expect(r.stderr).toContain("its process is not confirmed gone");
      expect(alive(owner.pid)).toBe(true);
    } finally {
      owner.kill();
      await owner.exited;
    }
  });

  it("refuses a holder whose verdict is UNKNOWN", async () => {
    const owner = fakeDriver();
    try {
      const { dir, stateDir } = await merged();
      plantPrLock(stateDir, owner.pid, scratchClean.dir);
      await progressAt(stateDir, "");
      const r = await runDriveIn(dir, stateDir, [
        "--take-over",
        "--no-head-sync",
        "--",
        ...NOOP,
      ]);
      expectSpawnExit({ ...r, stdout: null }, 11);
      expect(r.stderr).toContain("Doctor verdict: UNKNOWN");
      expect(alive(owner.pid)).toBe(true);
    } finally {
      owner.kill();
      await owner.exited;
    }
  });

  it("refuses a holder with stale progress while its pass is running", async () => {
    const owner = fakeDriver(true);
    try {
      const { dir, stateDir } = await merged();
      plantPrLock(stateDir, owner.pid, scratchClean.dir);
      await progressAt(stateDir, stale());
      const r = await runDriveIn(dir, stateDir, [
        "--take-over",
        "--no-head-sync",
        "--",
        ...NOOP,
      ]);
      expectSpawnExit({ ...r, stdout: null }, 11);
      expect(r.stderr).toContain("a pass is currently running");
      expect(alive(owner.pid)).toBe(true);
    } finally {
      owner.kill();
      await owner.exited;
    }
  });

  it("exits 2 when no driver holds the lock", async () => {
    const { dir, stateDir } = await merged();
    const r = await runDriveIn(dir, stateDir, [
      "--take-over",
      "--no-head-sync",
      "--",
      ...NOOP,
    ]);
    expectSpawnExit({ ...r, stdout: null }, 2);
    expect(r.stderr).toContain("nothing to take over");
  });

  it("refuses a pass command for another PR before stopping the holder", async () => {
    const owner = fakeDriver();
    try {
      const { dir, stateDir } = await merged();
      plantPrLock(stateDir, owner.pid, scratchClean.dir);
      await progressAt(stateDir, stale());
      const r = await runDriveIn(
        dir,
        stateDir,
        ["--take-over", "--no-head-sync", "--", "sh", "-c", ": pass for 998"],
        undefined,
        { env: { DRIVE_PR_STOP_GRACE_SEC: "1" } },
      );
      expectSpawnExit({ ...r, stdout: null }, 2);
      expect(r.stderr).not.toContain("stopping it");
      expect(alive(owner.pid)).toBe(true);
    } finally {
      owner.kill();
      await owner.exited;
    }
  });

  it("names the verdict and prints the --take-over command when a plain arm meets a WEDGED holder", async () => {
    const owner = fakeDriver();
    try {
      const { dir, stateDir } = await merged();
      plantPrLock(stateDir, owner.pid, scratchClean.dir);
      await progressAt(stateDir, stale());
      const r = await runDriveIn(dir, stateDir, [
        "--no-head-sync",
        "--bots-only",
        "--",
        "sh",
        "-c",
        ": pass for 999 --bots-only",
      ]);
      expectSpawnExit({ ...r, stdout: null }, 11);
      expect(r.stderr).toContain("Its doctor verdict: WEDGED");
      // The holder drives this PR, so the command carries this drive's pass.
      expect(r.stderr).toContain(
        "999 --take-over --bots-only -- sh -c ': pass for 999 --bots-only'",
      );
      expect(alive(owner.pid)).toBe(true);
    } finally {
      owner.kill();
      await owner.exited;
    }
  });

  it("carries a stamped hold over and re-holds the unstamped one unconfirmed, posting nothing", async () => {
    const owner = fakeDriver();
    const gh = replyRecordingGh("takeover-carry");
    try {
      const { dir, stateDir } = writeFixture(
        {
          threads: [
            { id: "PRRT_s", path: "a.ts", bot: true },
            { id: "PRRT_h", path: "b.ts", bot: true },
          ],
        },
        scratchClean.dir,
      );
      await hold(stateDir, "PRRT_s", "thread", "https://example.invalid/s");
      const stamped = await state(stateDir, [
        "stamp-held",
        "999",
        "--sha",
        HEAD,
      ]);
      expectSpawnExit({ ...stamped, stderr: null }, 0);
      await hold(stateDir, "PRRT_h", "thread", "https://example.invalid/h");
      plantPrLock(stateDir, owner.pid, scratchClean.dir);
      await progressAt(stateDir, stale());
      const r = await runDriveIn(
        dir,
        stateDir,
        ["--take-over", "--no-head-sync", "--max-rounds", "1", "--", ...NOOP],
        undefined,
        { env: { DRIVE_PR_STOP_GRACE_SEC: "1" }, extraBinDir: gh.bin },
      );
      expect(r.stderr).toContain("takeover: recorded in the drive state");
      const after = JSON.parse((await state(stateDir, ["get", "999"])).stdout);
      expect(after.takeovers[0].reopened).toEqual(["PRRT_h"]);
      const byKey = (k: string) =>
        after.held.find((h: { key: string }) => h.key === k);
      expect(byKey("PRRT_s")?.round).not.toBe(-1);
      // The unstamped hold is re-held unconfirmed on its own reply, and
      // nothing is posted: the sweep would re-hold that reply anyway.
      expect(byKey("PRRT_h")?.round).toBe(-1);
      expect(byKey("PRRT_h")?.commentUrl).toBe("https://example.invalid/h");
      expect(existsSync(gh.log)).toBe(false);
    } finally {
      owner.kill();
      await owner.exited;
    }
  }, 120_000);
});
