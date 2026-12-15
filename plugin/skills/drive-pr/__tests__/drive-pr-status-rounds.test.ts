/**
 * drive-pr suite: what a counting gate of drive-status.ts records of its
 * round for the dashboard (`lib/state/round-records.ts`), end to end: a
 * failing check and a conflict on one round are both kept, comments that
 * cannot be numbered are a gap, and a re-read records nothing.
 * Shared fixtures and probes live in drive-pr-harness.ts.
 */
import { describe, expect, it } from "bun:test";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  HEAD,
  probeIn,
  type ProbeResult,
  REVIEWER_RUN,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import { createStatusEscalationFixtures } from "./drive-pr-status-escalation-fixtures.ts";

useDrivePrSuite();

const { driveState } = createStatusEscalationFixtures();

const exitOf = (r: ProbeResult) => ({ ...r, stdout: JSON.stringify(r.json) });

const recordsOf = async (stateDir: string): Promise<unknown> =>
  (
    JSON.parse((await driveState(stateDir, ["get", "999"])).stdout) as {
      roundRecords?: unknown;
    }
  ).roundRecords;

describe("drive-status.ts round records", () => {
  it("records a round that fails its checks and conflicts as both", async () => {
    const fx = writeFixture({
      mergeable: "CONFLICTING",
      checkRuns: [
        REVIEWER_RUN,
        { ...REVIEWER_RUN, name: "tests", app: "ci", conclusion: "failure" },
      ],
      threads: [{ id: "PRRT_1", path: "a.ts", bot: true }],
    });
    // A re-read counts no round, so it records none.
    await probeIn(fx.dir, fx.stateDir, HEAD, ["--no-count"]);
    expect(await recordsOf(fx.stateDir)).toBeUndefined();

    const r = await probeIn(fx.dir, fx.stateDir, HEAD, ["--bump-attempt"]);
    expectSpawnExit(exitOf(r), 0);
    expect(r.state).toBe("ROUND_READY");
    expect(await recordsOf(fx.stateDir)).toEqual([
      {
        round: 1,
        head: HEAD,
        at: expect.any(String),
        newComments: null,
        unresolved: 1,
        buildFailed: true,
        conflict: true,
        // The fixture's permalinks carry no comment number.
        gaps: { newComments: "not-read" },
        seenComment: null,
      },
    ]);
  });
});
