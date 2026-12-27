/**
 * drive-pr suite: `drive-status.ts --json` reports thread holds whose recorded
 * round is not the current round (`staleHolds`), so a pass re-confirms them
 * before triage instead of meeting `claim-held --kind thread`'s refusal in
 * `finish-round.ts` after its push has landed.
 */
import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { runDriveState } from "../../../packages/harness/src/skills/drive-pr/lib/state/client.ts";
import {
  gitCleanEnv,
  HEAD,
  PREV,
  probeIn,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import { seedAcceptedLadder } from "./ladder-verdict-fixture.ts";
import { writeState } from "./state-rows.ts";

useDrivePrSuite();

const exitOf = (r: Awaited<ReturnType<typeof probeIn>>) => ({
  ...r,
  stdout: JSON.stringify(r.json),
});

/** Run `drive-state` in-process against `stateDir` for state setup, keeping
 * every `staleHolds` verdict on the real `drive-status.ts` CLI boundary. */
async function driveStateIn(
  stateDir: string,
  args: string[],
  stdin?: string,
): Promise<void> {
  const priorStateDir = process.env.DRIVE_PR_STATE_DIR;
  const priorHandoffDir = process.env.DRIVE_PR_HANDOFF_DIR;
  const handoffDir = join(stateDir, "handoff");
  process.env.DRIVE_PR_STATE_DIR = stateDir;
  process.env.DRIVE_PR_HANDOFF_DIR = handoffDir;
  try {
    const result = await runDriveState(args, {
      env: {
        ...gitCleanEnv(),
        DRIVE_PR_STATE_DIR: stateDir,
        DRIVE_PR_HANDOFF_DIR: handoffDir,
      },
      ...(stdin === undefined ? {} : { stdin }),
    });
    expectSpawnExit(
      { exitCode: result.code, stdout: result.stdout, stderr: result.stderr },
      0,
      args[0],
    );
  } finally {
    if (priorStateDir === undefined) delete process.env.DRIVE_PR_STATE_DIR;
    else process.env.DRIVE_PR_STATE_DIR = priorStateDir;
    if (priorHandoffDir === undefined) delete process.env.DRIVE_PR_HANDOFF_DIR;
    else process.env.DRIVE_PR_HANDOFF_DIR = priorHandoffDir;
  }
}

async function bumpRoundIn(stateDir: string, head: string): Promise<void> {
  await driveStateIn(stateDir, ["bump-round", "999", "--head", head]);
}

async function holdIn(
  stateDir: string,
  key: string,
  kind: "thread" | "finding",
  commentUrl = "https://github.com/o/r/pull/999#discussion_r1",
): Promise<void> {
  seedAcceptedLadder(stateDir, key);
  await driveStateIn(
    stateDir,
    [
      "hold",
      "999",
      "--key",
      key,
      "--kind",
      kind,
      "--outcome",
      "accepted",
      ...(kind === "thread" ? ["--comment-url", commentUrl] : []),
    ],
    kind === "finding" ? "fixed already; posting once pushed." : undefined,
  );
}

async function unconfirmedThreadHold(
  stateDir: string,
  key: string,
  commentUrl: string,
): Promise<void> {
  await driveStateIn(stateDir, [
    "hold",
    "999",
    "--key",
    key,
    "--kind",
    "thread",
    "--outcome",
    "accepted",
    "--unconfirmed",
    "--comment-url",
    commentUrl,
  ]);
}

describe("drive-status.ts stale holds — round currency", () => {
  it("reports an earlier-round thread hold as stale while ignoring finding and current-round thread holds", async () => {
    const fx = writeFixture({ head: HEAD, backlog: "blocking-only" });
    await bumpRoundIn(fx.stateDir, PREV);
    await holdIn(
      fx.stateDir,
      "PRRT_stale",
      "thread",
      "https://github.com/o/r/pull/999#discussion_r1",
    );
    await holdIn(fx.stateDir, "staleFinding", "finding");

    const stale = await probeIn(fx.dir, fx.stateDir, HEAD, [], {
      reconcile: false,
    });
    expectSpawnExit(exitOf(stale), 0);
    expect(stale.json.staleHolds).toEqual([
      {
        key: "PRRT_stale",
        kind: "thread",
        round: 1,
        currentRound: 2,
      },
    ]);

    // A thread hold made in the current round is not stale.
    await holdIn(
      fx.stateDir,
      "PRRT_current",
      "thread",
      "https://github.com/o/r/pull/999#discussion_r2",
    );
    const withCurrent = await probeIn(fx.dir, fx.stateDir, HEAD, [], {
      reconcile: false,
    });
    expectSpawnExit(exitOf(withCurrent), 0);
    expect(withCurrent.json.staleHolds).toEqual([
      {
        key: "PRRT_stale",
        kind: "thread",
        round: 1,
        currentRound: 2,
      },
    ]);
  });

  it("clears a stale thread hold once re-held in the current round", async () => {
    const fx = writeFixture({ head: HEAD, backlog: "blocking-only" });
    await bumpRoundIn(fx.stateDir, PREV);
    await holdIn(
      fx.stateDir,
      "PRRT_stale",
      "thread",
      "https://github.com/o/r/pull/999#discussion_r1",
    );
    await holdIn(fx.stateDir, "staleFinding", "finding");
    await bumpRoundIn(fx.stateDir, HEAD);
    await holdIn(
      fx.stateDir,
      "PRRT_current",
      "thread",
      "https://github.com/o/r/pull/999#discussion_r2",
    );
    await holdIn(
      fx.stateDir,
      "PRRT_stale",
      "thread",
      "https://github.com/o/r/pull/999#discussion_r1",
    );

    const cleared = await probeIn(fx.dir, fx.stateDir, HEAD, [], {
      reconcile: false,
    });
    expectSpawnExit(exitOf(cleared), 0);
    expect(cleared.json.staleHolds).toEqual([]);
  });
});

describe("drive-status.ts stale holds — unconfirmed and unreadable", () => {
  it("reports an unconfirmed thread hold at round -1 as stale", async () => {
    const fx = writeFixture({ backlog: "blocking-only" });
    const counted = await probeIn(fx.dir, fx.stateDir, HEAD, [], {
      reconcile: false,
    });
    expectSpawnExit(exitOf(counted), 0);
    expect(counted.json.staleHolds).toEqual([]);

    await unconfirmedThreadHold(
      fx.stateDir,
      "PRRT_unconfirmed",
      "https://github.com/o/r/pull/999#discussion_r9",
    );

    const r = await probeIn(fx.dir, fx.stateDir, HEAD, [], {
      reconcile: false,
    });
    expectSpawnExit(exitOf(r), 0);
    expect(r.json.staleHolds).toEqual([
      {
        key: "PRRT_unconfirmed",
        kind: "thread",
        round: -1,
        currentRound: 1,
      },
    ]);
  });

  it("reports staleHolds as null (not empty) when the held batch cannot be read", async () => {
    const fx = writeFixture({ backlog: "blocking-only" });
    writeState(fx.stateDir, "999", "{not-json");
    const r = await probeIn(fx.dir, fx.stateDir, HEAD, [], {
      reconcile: false,
    });
    expectSpawnExit(exitOf(r), 1);
    expect(r.json.staleHolds).toBeNull();
  });
});

async function seedPriorThreadHold(stateDir: string): Promise<void> {
  await bumpRoundIn(stateDir, PREV);
  await holdIn(
    stateDir,
    "PRRT_prior",
    "thread",
    "https://github.com/o/r/pull/999#discussion_r3",
  );
}

it("reports staleness in the round counted for a conflicting head without a review stamp", async () => {
  const next = writeFixture({
    head: HEAD,
    reviewedSha: null,
    mergeable: "CONFLICTING",
    threads: [{ id: "PRRT_prior", path: "a.ts", bot: true }],
  });
  await seedPriorThreadHold(next.stateDir);
  const gate = await probeIn(next.dir, next.stateDir, HEAD);
  expectSpawnExit(exitOf(gate), 0);
  expect(gate.state).toBe("ROUND_READY");
  expect(gate.json.staleHolds).toEqual([
    { key: "PRRT_prior", kind: "thread", round: 1, currentRound: 2 },
  ]);
});

it("does not report a thread hold stale at a non-counting gate after a push", async () => {
  const next = writeFixture({ head: HEAD, backlog: "blocking-only" });
  await seedPriorThreadHold(next.stateDir);
  const gate = await probeIn(next.dir, next.stateDir, HEAD, ["--no-count"]);
  expectSpawnExit(exitOf(gate), 0);
  expect(gate.state).toBe("ROUND_READY");
  expect(gate.json.staleHolds).toEqual([]);
});
