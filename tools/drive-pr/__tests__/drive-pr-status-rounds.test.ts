/**
 * drive-pr suite: what a counting gate of drive-status.ts records of its
 * round for the dashboard (`lib/state/round-records.ts`), end to end: a
 * failing check and a conflict on one round are both kept, the review
 * comments are counted by their numbers without the drive's own replies,
 * comments that cannot be numbered are a gap, and a re-read records nothing.
 * Shared fixtures and probes live in drive-pr-harness.ts.
 */
import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import {
  gitCleanEnv,
  HEAD,
  PREV,
  probeIn,
  type ProbeResult,
  REVIEWER_RUN,
  SCRIPTS,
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

const evidenceOf = async (stateDir: string): Promise<unknown> =>
  (
    JSON.parse((await driveState(stateDir, ["get", "999"])).stdout) as {
      roundEvidence?: unknown;
    }
  ).roundEvidence;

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
    expect(await evidenceOf(fx.stateDir)).toMatchObject([
      { round: 1, head: HEAD, newComments: 2, unresolvedThreads: 2 },
    ]);
  });

  it("keeps the first roundEvidence observation on same-round re-read and counts delta comments on the next round", async () => {
    const round1 = writeFixture({
      head: PREV,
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
    const first = await probeIn(round1.dir, round1.stateDir, PREV, [], {
      reconcile: false,
    });
    expectSpawnExit(exitOf(first), 0);
    const afterFirst = (await evidenceOf(round1.stateDir)) as Array<{
      round: number;
      newComments: number | null;
      unresolvedThreads: number | null;
      observedAt: string | null;
    }>;
    expect(afterFirst).toMatchObject([
      { round: 1, head: PREV, newComments: 2, unresolvedThreads: 2 },
    ]);

    // A second counted evaluation on the same head (round 1) after a thread
    // was resolved must keep round 1's original observation.
    const sameRound = writeFixture({
      head: PREV,
      threads: [
        { id: "PRRT_1", path: "a.ts", bot: true, comments: [finding(41)] },
      ],
    });
    const reread = await probeIn(sameRound.dir, round1.stateDir, PREV, [], {
      reconcile: false,
    });
    expectSpawnExit(exitOf(reread), 0);
    expect(await evidenceOf(round1.stateDir)).toEqual(afterFirst);

    // Round 2 on a new head: comment 41 is carried over from round 1 and
    // comment 44 is new, so round 2 records 1 new comment.
    const round2 = writeFixture({
      head: HEAD,
      threads: [
        { id: "PRRT_1", path: "a.ts", bot: true, comments: [finding(41)] },
        { id: "PRRT_3", path: "c.ts", bot: true, comments: [finding(44)] },
      ],
    });
    const second = await probeIn(round2.dir, round1.stateDir, HEAD, [], {
      reconcile: false,
    });
    expectSpawnExit(exitOf(second), 0);
    expect(await evidenceOf(round1.stateDir)).toMatchObject([
      afterFirst[0],
      { round: 2, head: HEAD, newComments: 1, unresolvedThreads: 2 },
    ]);
  });

  it("refuses roundEvidence carrying round on record-paths --stdin-json", async () => {
    const fx = writeFixture({
      threads: [
        { id: "PRRT_1", path: "a.ts", bot: true, comments: [finding(41)] },
      ],
    });
    const bump = await driveState(fx.stateDir, [
      "bump-round",
      "999",
      "--head",
      HEAD,
    ]);
    expectSpawnExit({ ...bump, stderr: "" }, 0);
    const proc = Bun.spawn(
      scriptArgv(
        join(SCRIPTS, "drive-state.ts"),
        "record-paths",
        "999",
        "--stdin-json",
      ),
      {
        env: { ...gitCleanEnv(), DRIVE_PR_STATE_DIR: fx.stateDir },
        stdin: new Blob([
          JSON.stringify({
            paths: ["a.ts"],
            roundEvidence: {
              round: 99,
              head: HEAD,
              newComments: 1,
              unresolvedThreads: 1,
              observedAt: "2026-10-01T11:00:00.000Z",
              buildFailed: false,
              hasConflict: false,
            },
          }),
        ]),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expectSpawnExit({ stdout, stderr, exitCode }, 2);
    expect(await evidenceOf(fx.stateDir)).toBeUndefined();
  });

  it("stores null newComments when record-paths --stdin-json receives roundEvidence without evidence", async () => {
    const fx = writeFixture({
      threads: [
        { id: "PRRT_1", path: "a.ts", bot: true, comments: [finding(41)] },
      ],
    });
    const record = async (payload: Record<string, unknown>) => {
      const proc = Bun.spawn(
        scriptArgv(
          join(SCRIPTS, "drive-state.ts"),
          "record-paths",
          "999",
          "--stdin-json",
        ),
        {
          env: { ...gitCleanEnv(), DRIVE_PR_STATE_DIR: fx.stateDir },
          stdin: new Blob([JSON.stringify(payload)]),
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
    };
    const evidence = (head: string, newComments: number) => ({
      head,
      newComments,
      unresolvedThreads: 1,
      observedAt: "2026-10-01T11:00:00.000Z",
      buildFailed: false,
      hasConflict: false,
    });

    // Round 1 without companion evidence: delta cannot be established.
    expectSpawnExit(
      {
        ...(await driveState(fx.stateDir, [
          "bump-round",
          "999",
          "--head",
          PREV,
        ])),
        stderr: "",
      },
      0,
    );
    await record({ paths: ["a.ts"], roundEvidence: evidence(PREV, 3) });

    // Round 2 without companion evidence: supplied count must not leak through.
    expectSpawnExit(
      {
        ...(await driveState(fx.stateDir, [
          "bump-round",
          "999",
          "--head",
          HEAD,
        ])),
        stderr: "",
      },
      0,
    );
    await record({ paths: ["a.ts"], roundEvidence: evidence(HEAD, 3) });

    expect(await evidenceOf(fx.stateDir)).toEqual([
      { ...evidence(PREV, 3), newComments: null, round: 1 },
      { ...evidence(HEAD, 3), newComments: null, round: 2 },
    ]);

    // Round 3 with companion evidence after round 2 left no mark: still null.
    expectSpawnExit(
      {
        ...(await driveState(fx.stateDir, [
          "bump-round",
          "999",
          "--head",
          "b".repeat(40),
        ])),
        stderr: "",
      },
      0,
    );
    await record({
      paths: ["a.ts"],
      evidence: {
        head: "b".repeat(40),
        comments: [41],
        replies: [],
        unresolved: 1,
        buildFailed: false,
        conflict: false,
        gaps: {},
      },
      roundEvidence: evidence("b".repeat(40), 1),
    });

    // Round 4 with companion evidence where all open comments are old: delta 0 is kept (not coerced to null).
    expectSpawnExit(
      {
        ...(await driveState(fx.stateDir, [
          "bump-round",
          "999",
          "--head",
          "c".repeat(40),
        ])),
        stderr: "",
      },
      0,
    );
    await record({
      paths: ["a.ts"],
      evidence: {
        head: "c".repeat(40),
        comments: [41],
        replies: [],
        unresolved: 1,
        buildFailed: false,
        conflict: false,
        gaps: {},
      },
      roundEvidence: evidence("c".repeat(40), 1),
    });

    expect(await evidenceOf(fx.stateDir)).toEqual([
      { ...evidence(PREV, 3), newComments: null, round: 1 },
      { ...evidence(HEAD, 3), newComments: null, round: 2 },
      { ...evidence("b".repeat(40), 1), newComments: null, round: 3 },
      { ...evidence("c".repeat(40), 1), newComments: 0, round: 4 },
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
        grounds: [],
        // This thread's permalink carries no comment number.
        gaps: { newComments: "not-read" },
        seenComment: null,
      },
    ]);
  });
});
