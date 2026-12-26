/**
 * drive-pr suite: `drive-status.ts --json` reports held items whose recorded
 * round is not the current round (`staleHolds`), so a pass re-confirms them
 * before triage instead of meeting `claim-held`'s refusal in `finish-round.ts`
 * after its push has landed.
 */
import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import {
  gitCleanEnv,
  HEAD,
  hold,
  PREV,
  probeIn,
  SCRIPTS,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import { fixtureStateTree } from "./scoped-state-dir.ts";

useDrivePrSuite();

const exitOf = (r: Awaited<ReturnType<typeof probeIn>>) => ({
  ...r,
  stdout: JSON.stringify(r.json),
});

async function unconfirmedThreadHold(
  stateDir: string,
  key: string,
  commentUrl: string,
): Promise<void> {
  const proc = Bun.spawn(
    scriptArgv(
      join(SCRIPTS, "drive-state.ts"),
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
    ),
    {
      cwd: fixtureStateTree(stateDir),
      env: {
        ...gitCleanEnv(),
        DRIVE_PR_STATE_DIR: stateDir,
        DRIVE_PR_HANDOFF_DIR: join(stateDir, "handoff"),
      },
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
}

describe("drive-status.ts stale holds", () => {
  it("reports a hold from an earlier round as stale and clears it once re-held", async () => {
    const first = writeFixture({ head: PREV, backlog: "blocking-only" });
    const counted = await probeIn(first.dir, first.stateDir, PREV, [], {
      reconcile: false,
    });
    expectSpawnExit(exitOf(counted), 0);

    await hold(first.stateDir, "staleFinding", "finding");

    const next = writeFixture({ head: HEAD, backlog: "blocking-only" });
    const stale = await probeIn(next.dir, first.stateDir, HEAD, [], {
      reconcile: false,
    });
    expectSpawnExit(exitOf(stale), 0);
    expect(stale.json.staleHolds).toEqual([
      {
        key: "staleFinding",
        kind: "finding",
        round: 1,
        currentRound: 2,
      },
    ]);

    // A hold made in the current round is not stale.
    await hold(first.stateDir, "currentFinding", "finding");
    const withCurrent = await probeIn(next.dir, first.stateDir, HEAD, [], {
      reconcile: false,
    });
    expectSpawnExit(exitOf(withCurrent), 0);
    expect(withCurrent.json.staleHolds).toEqual([
      {
        key: "staleFinding",
        kind: "finding",
        round: 1,
        currentRound: 2,
      },
    ]);

    // Re-running hold records the fresh round, clearing staleness.
    await hold(first.stateDir, "staleFinding", "finding");
    const cleared = await probeIn(next.dir, first.stateDir, HEAD, [], {
      reconcile: false,
    });
    expectSpawnExit(exitOf(cleared), 0);
    expect(cleared.json.staleHolds).toEqual([]);
  });

  it("reports an unconfirmed hold at round -1 as stale with its kind", async () => {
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
});
