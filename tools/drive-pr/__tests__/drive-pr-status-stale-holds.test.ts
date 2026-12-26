/**
 * drive-pr suite: `drive-status.ts --json` reports thread holds whose recorded
 * round is not the current round (`staleHolds`), so a pass re-confirms them
 * before triage instead of meeting `claim-held --kind thread`'s refusal in
 * `finish-round.ts` after its push has landed.
 */
import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import { heldReportFields } from "../../../packages/harness/src/skills/drive-pr/lib/status/held-evidence.ts";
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
import { writeState } from "./state-rows.ts";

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

describe("drive-status.ts stale holds — round currency", () => {
  it("reports an earlier-round thread hold as stale, ignores finding holds, and clears once re-held", async () => {
    const first = writeFixture({ head: PREV, backlog: "blocking-only" });
    const counted = await probeIn(first.dir, first.stateDir, PREV, [], {
      reconcile: false,
    });
    expectSpawnExit(exitOf(counted), 0);

    await hold(
      first.stateDir,
      "PRRT_stale",
      "thread",
      "https://github.com/o/r/pull/999#discussion_r1",
    );
    await hold(first.stateDir, "staleFinding", "finding");

    const next = writeFixture({ head: HEAD, backlog: "blocking-only" });
    const stale = await probeIn(next.dir, first.stateDir, HEAD, [], {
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
    await hold(
      first.stateDir,
      "PRRT_current",
      "thread",
      "https://github.com/o/r/pull/999#discussion_r2",
    );
    const withCurrent = await probeIn(next.dir, first.stateDir, HEAD, [], {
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

    // Re-running hold records the fresh round, clearing staleness.
    await hold(
      first.stateDir,
      "PRRT_stale",
      "thread",
      "https://github.com/o/r/pull/999#discussion_r1",
    );
    const cleared = await probeIn(next.dir, first.stateDir, HEAD, [], {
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
    const unmeasured = heldReportFields(
      {
        byKey: new Map([
          ["PRRT_unread", { key: "PRRT_unread", kind: "thread", round: 1 }],
        ]),
        reviewRound: null,
      },
      [],
    );
    expect(unmeasured.staleHolds).toBeNull();

    const fx = writeFixture({ backlog: "blocking-only" });
    writeState(fx.stateDir, "999", "{not-json");
    const r = await probeIn(fx.dir, fx.stateDir, HEAD, [], {
      reconcile: false,
    });
    expectSpawnExit(exitOf(r), 1);
    expect(r.json.staleHolds).toBeNull();
  });
});
