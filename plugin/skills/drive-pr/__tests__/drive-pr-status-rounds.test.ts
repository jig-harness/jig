/**
 * drive-pr suite: what a counting gate of drive-status.ts records of its
 * round for the dashboard (`lib/state/round-records.ts`), end to end: a
 * failing check and a conflict on one round are both kept, the review
 * comments are counted by their numbers without the drive's own replies,
 * comments that cannot be numbered are a gap, and a re-read records nothing.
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

const finding = (id: number) => ({ id, body: "a finding", bot: true });

const recordsOf = async (stateDir: string): Promise<unknown> =>
  (
    JSON.parse((await driveState(stateDir, ["get", "999"])).stdout) as {
      roundRecords?: unknown;
    }
  ).roundRecords;

describe("drive-status.ts round records", () => {
  it("counts the review comments by number, never the drive's own reply", async () => {
    const fx = writeFixture({
      threads: [
        { id: "PRRT_1", path: "a.ts", bot: true, comments: [finding(41)] },
        {
          id: "PRRT_2",
          path: "b.ts",
          bot: true,
          comments: [
            finding(42),
            {
              id: 43,
              authorAssociation: "OWNER",
              body: "**accepted** — guarded the empty list.",
            },
          ],
        },
      ],
    });
    const r = await probeIn(fx.dir, fx.stateDir, HEAD, ["--bump-attempt"], {
      reconcile: false,
    });
    expectSpawnExit(exitOf(r), 0);
    expect(await recordsOf(fx.stateDir)).toMatchObject([
      { round: 1, newComments: 2, unresolved: 2, gaps: {}, seenComment: 43 },
    ]);
  });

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
        // This thread's permalink carries no comment number.
        gaps: { newComments: "not-read" },
        seenComment: null,
      },
    ]);
  });
});
