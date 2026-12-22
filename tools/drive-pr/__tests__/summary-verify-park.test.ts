/**
 * drive-pr suite: per-fingerprint summary-finding answer history and the
 * verify-then-park terminal state for twice-verified re-emitted findings and
 * body-sourced findings whose answer cannot count at their reviewed head.
 */

import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import { checkParkedDecision } from "../../../plugin/shared/decisions/park.ts";
import { fingerprintOf } from "../../../packages/harness/src/skills/drive-pr/lib/finding-fingerprint.ts";
import { stateDirIdentityToken } from "../../../packages/harness/src/skills/drive-pr/lib/state/lease.ts";
import {
  freshState,
  isUsableState,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import {
  decideSummaryReemission,
  recordSummaryAnswerInHistory,
  summaryFixParkDecision,
  verifiedHeadsFor,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/summary-answers.ts";
import { fixAnswerCounts } from "../../../packages/harness/src/skills/drive-pr/lib/summary-addressed.ts";
import {
  SCRIPTS,
  binDir,
  gitCleanEnv,
  makeScratchRepo,
  probeIn,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";

useDrivePrSuite();

const H1 = "1111111111111111111111111111111111111111";
const H2 = "2222222222222222222222222222222222222222";
const H3 = "3333333333333333333333333333333333333333";

/** The fingerprint of the body bullet in `drive-pr-sticky-fixture.ts`. */
const BODY_BULLET_FP = fingerprintOf(
  ".claude/agents/review-arbiter.md",
  31,
  "🟡 **medium** (high confidence, quick) — The arbiter’s sensitivity input omits the shared-schema exception.",
);

/** Plain blocking backlog fingerprint (no winddown-deferred exemption). */
const BACKLOG_FP = "c773d9fdb7974e6d";

describe("fixAnswerCounts", () => {
  it("matches the behind / at-backlog / winddown rules and rejects body at reviewed head", () => {
    const backlog = new Set([BACKLOG_FP]);
    const winddown = new Set(["wd1"]);
    expect(
      fixAnswerCounts(BODY_BULLET_FP, H1, "behind", {
        backlogFingerprints: backlog,
      }),
    ).toBe(true);
    expect(
      fixAnswerCounts(BACKLOG_FP, H1, "at", { backlogFingerprints: backlog }),
    ).toBe(true);
    expect(
      fixAnswerCounts(BODY_BULLET_FP, H1, "at", {
        backlogFingerprints: backlog,
      }),
    ).toBe(false);
    expect(
      fixAnswerCounts(BACKLOG_FP, H1, "past", { backlogFingerprints: backlog }),
    ).toBe(false);
    expect(
      fixAnswerCounts("wd1", H1, "past", { winddownDeferred: winddown }),
    ).toBe(true);
    expect(
      fixAnswerCounts("wd1", H1, "unknown", { winddownDeferred: winddown }),
    ).toBe(false);
    expect(
      fixAnswerCounts(BACKLOG_FP, "", "behind", {
        backlogFingerprints: backlog,
      }),
    ).toBe(false);
  });
});

describe("DriveState.summaryAnswers validation and history", () => {
  it("accepts absent or well-formed summaryAnswers and rejects malformed shapes", () => {
    expect(isUsableState(freshState(999), 999)).toBe(true);
    expect(
      isUsableState(
        {
          ...freshState(999),
          summaryAnswers: {
            [BACKLOG_FP]: [
              { head: H1, verified: true },
              { head: H2, verified: false },
            ],
          },
        },
        999,
      ),
    ).toBe(true);

    for (const bad of [
      "not-an-object",
      [],
      { "bad@fp": [{ head: H1, verified: true }] },
      { [BACKLOG_FP]: "not-an-array" },
      { [BACKLOG_FP]: [{ head: "short", verified: true }] },
      { [BACKLOG_FP]: [{ head: H1, verified: "yes" }] },
      { [BACKLOG_FP]: [null] },
    ]) {
      expect(
        isUsableState({ ...freshState(999), summaryAnswers: bad }, 999),
      ).toBe(false);
    }
  });

  it("records distinct heads per fingerprint and updates an existing head's verified flag", () => {
    let history = recordSummaryAnswerInHistory(undefined, BACKLOG_FP, {
      head: H1,
      verified: false,
    });
    expect(verifiedHeadsFor(history, BACKLOG_FP)).toEqual([]);

    history = recordSummaryAnswerInHistory(history, BACKLOG_FP, {
      head: H1,
      verified: true,
    });
    history = recordSummaryAnswerInHistory(history, BACKLOG_FP, {
      head: H2,
      verified: true,
    });
    expect(history[BACKLOG_FP]).toEqual([
      { head: H1, verified: true },
      { head: H2, verified: true },
    ]);
    expect(verifiedHeadsFor(history, BACKLOG_FP)).toEqual([H1, H2]);
  });
});

describe("decideSummaryReemission (verify-then-park rules)", () => {
  it("parks a re-emitted fingerprint with verified answers at two distinct heads when current tree still verifies", () => {
    const decision = decideSummaryReemission({
      fingerprint: BACKLOG_FP,
      currentHead: H3,
      currentVerified: true,
      history: [
        { head: H1, verified: true },
        { head: H2, verified: true },
      ],
      bodySourced: false,
      reviewedSha: H3,
      backlogFingerprints: new Set([BACKLOG_FP]),
    });
    expect(decision.action).toBe("park");
    if (decision.action !== "park") return;
    expect(decision.trigger).toBe("twice-verified");
    expect(decision.verifiedHeads).toEqual([H1, H2]);
    expect(decision.reason).toContain(H1.slice(0, 12));
    expect(decision.reason).toContain(H2.slice(0, 12));
    expect(decision.reason).toContain(H3.slice(0, 12));

    const framed = summaryFixParkDecision("999", BACKLOG_FP, decision);
    expect(checkParkedDecision(framed, "human-decision")).toEqual([]);
    expect(framed.call.question).toContain(H1.slice(0, 12));
    expect(framed.call.question).toContain(H2.slice(0, 12));
  });

  it("keeps a twice-verified fingerprint actionable when verification on the current tree fails", () => {
    const decision = decideSummaryReemission({
      fingerprint: BACKLOG_FP,
      currentHead: H3,
      currentVerified: false,
      history: [
        { head: H1, verified: true },
        { head: H2, verified: true },
      ],
      bodySourced: false,
      reviewedSha: H3,
      backlogFingerprints: new Set([BACKLOG_FP]),
    });
    expect(decision.action).toBe("actionable");
  });

  it("does not park when fewer than two distinct heads were verified against the tree", () => {
    const oneVerifiedOneUnverified = decideSummaryReemission({
      fingerprint: BACKLOG_FP,
      currentHead: H3,
      currentVerified: true,
      history: [
        { head: H1, verified: true },
        { head: H2, verified: false },
      ],
      bodySourced: false,
      reviewedSha: H3,
      backlogFingerprints: new Set([BACKLOG_FP]),
    });
    expect(oneVerifiedOneUnverified.action).toBe("answer");

    const sameHeadTwice = decideSummaryReemission({
      fingerprint: BACKLOG_FP,
      currentHead: H2,
      currentVerified: true,
      history: [
        { head: H1, verified: true },
        { head: H1, verified: true },
      ],
      bodySourced: false,
      reviewedSha: H2,
      backlogFingerprints: new Set([BACKLOG_FP]),
    });
    expect(sameHeadTwice.action).toBe("answer");
  });

  it("parks a body-sourced fingerprint whose verified answer cannot count at its reviewed head", () => {
    const decision = decideSummaryReemission({
      fingerprint: BODY_BULLET_FP,
      currentHead: H1,
      currentVerified: true,
      history: [{ head: H1, verified: true }],
      bodySourced: true,
      reviewedSha: H1,
      backlogFingerprints: new Set([BACKLOG_FP]),
    });
    expect(decision.action).toBe("park");
    if (decision.action !== "park") return;
    expect(decision.trigger).toBe("body-uncountable");
    expect(decision.verifiedHeads).toEqual([H1]);
    expect(decision.reason).toContain(H1.slice(0, 12));

    const framed = summaryFixParkDecision("999", BODY_BULLET_FP, decision);
    expect(checkParkedDecision(framed, "human-decision")).toEqual([]);
    expect(framed.call.question).toContain(H1.slice(0, 12));
  });

  it("keeps a body-sourced fingerprint actionable when verification fails or prior answer was unverified", () => {
    const failedVerify = decideSummaryReemission({
      fingerprint: BODY_BULLET_FP,
      currentHead: H1,
      currentVerified: false,
      history: [{ head: H1, verified: true }],
      bodySourced: true,
      reviewedSha: H1,
      backlogFingerprints: new Set(),
    });
    expect(failedVerify.action).toBe("actionable");

    const priorUnverified = decideSummaryReemission({
      fingerprint: BODY_BULLET_FP,
      currentHead: H1,
      currentVerified: true,
      history: [{ head: H1, verified: false }],
      bodySourced: true,
      reviewedSha: H1,
      backlogFingerprints: new Set(),
    });
    expect(priorUnverified.action).toBe("answer");

    const reviewerBehind = decideSummaryReemission({
      fingerprint: BODY_BULLET_FP,
      currentHead: H1,
      currentVerified: true,
      history: [{ head: H1, verified: true }],
      bodySourced: true,
      reviewerPosition: () => "behind",
      backlogFingerprints: new Set(),
    });
    expect(reviewerBehind.action).toBe("answer");
  });
});

describe("end-to-end verify-then-park terminal state fixtures", () => {
  function commitIn(
    dir: string,
    file: string,
    content: string,
    msg: string,
  ): string {
    writeFileSync(join(dir, file), content);
    const add = Bun.spawnSync(["git", "add", file], {
      cwd: dir,
      env: gitCleanEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(add, 0);
    const commit = Bun.spawnSync(["git", "commit", "-m", msg], {
      cwd: dir,
      env: gitCleanEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(commit, 0);
    const rev = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
      cwd: dir,
      env: gitCleanEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(rev, 0);
    return rev.stdout.toString().trim();
  }

  async function runAnswer(
    cwd: string,
    fixtureDir: string,
    stateDir: string,
    args: string[],
    reason: string,
  ) {
    const proc = Bun.spawn(
      scriptArgv(join(SCRIPTS, "answer-summary-finding.ts"), ...args, "999"),
      {
        cwd,
        env: {
          ...gitCleanEnv(),
          PATH: `${binDir}${delimiter}${process.env.PATH}`,
          DRIVE_PR_FIXTURES: fixtureDir,
          DRIVE_PR_STATE_DIR: stateDir,
          DRIVE_PR_STATE_DIR_IDENTITY: stateDirIdentityToken(stateDir),
          DRIVE_PR_HANDOFF_DIR: join(stateDir, "handoff"),
          JIG__dispatch__person: "maintainer",
        },
        stdin: new TextEncoder().encode(reason),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const posted = await Bun.file(join(fixtureDir, "posted.jsonl"))
      .text()
      .catch(() => "");
    return { exitCode, stdout, stderr, posted };
  }

  async function runDriveStateCmd(
    cwd: string,
    fixtureDir: string,
    stateDir: string,
    args: string[],
    stdin = "",
  ) {
    const proc = Bun.spawn(
      scriptArgv(join(SCRIPTS, "drive-state.ts"), ...args),
      {
        cwd,
        env: {
          ...gitCleanEnv(),
          PATH: `${binDir}${delimiter}${process.env.PATH}`,
          DRIVE_PR_FIXTURES: fixtureDir,
          DRIVE_PR_STATE_DIR: stateDir,
          DRIVE_PR_STATE_DIR_IDENTITY: stateDirIdentityToken(stateDir),
          DRIVE_PR_HANDOFF_DIR: join(stateDir, "handoff"),
          JIG__dispatch__person: "maintainer",
        },
        stdin: new TextEncoder().encode(stdin),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  }

  const probe = (
    fixtureDir: string,
    stateDir: string,
    head: string,
    cwd: string,
  ) =>
    probeIn(fixtureDir, stateDir, head, [], {
      cwd,
      env: { DRIVE_PR_HANDOFF_DIR: join(stateDir, "handoff") },
    });

  function workOf(gate: { json: Record<string, unknown> }): {
    summaryUnaddressedKeys?: string[];
    parkedSummaryFindings?: number;
    parkedKeys?: string[];
  } {
    return gate.json.work as {
      summaryUnaddressedKeys?: string[];
      parkedSummaryFindings?: number;
      parkedKeys?: string[];
    };
  }

  async function getState(cwd: string, fixtureDir: string, stateDir: string) {
    const r = await runDriveStateCmd(cwd, fixtureDir, stateDir, ["get", "999"]);
    expectSpawnExit(r, 0);
    return JSON.parse(r.stdout) as {
      summaryAnswers?: Record<
        string,
        Array<{ head: string; verified: boolean }>
      >;
      parked: Array<{
        key: string;
        kind: string;
        class?: string;
        reason: string;
      }>;
    };
  }

  it("reaches HITL_PARKED for a twice-answered, re-emitted backlog fingerprint instead of posting a third answer", async () => {
    const repo = makeScratchRepo("twice-answered-backlog");
    const head1 = repo.head;

    // Round 1 at head1: first verified answer posts to GitHub and records in drive state.
    const f1 = writeFixture({
      head: head1,
      reviewedSha: head1,
      backlog: true,
      anchored: [".claude/agents/review-arbiter.md:31"],
    });
    const stateDir = f1.stateDir;
    const ans1 = await runAnswer(
      repo.dir,
      f1.dir,
      stateDir,
      [
        "--outcome",
        "accepted",
        "--fingerprint",
        BACKLOG_FP,
        "--pushed-sha",
        head1,
      ],
      "fixed the stale bullet count.",
    );
    expectSpawnExit(ans1, 0);
    expect(ans1.posted).toContain(
      `<!-- drive-pr-addressed: ${BACKLOG_FP}@${head1}#7 -->`,
    );
    expect(
      (await getState(repo.dir, f1.dir, stateDir)).summaryAnswers?.[BACKLOG_FP],
    ).toEqual([{ head: head1, verified: true }]);

    // Round 2 at head2: reviewer re-emits the backlog entry after a new commit.
    const head2 = commitIn(
      repo.dir,
      "other.txt",
      "unrelated edit 1\n",
      "other change 1",
    );
    const f2 = writeFixture({
      head: head2,
      reviewedSha: head2,
      backlog: true,
      anchored: [".claude/agents/review-arbiter.md:31"],
      fixDependentAddressed: [
        { fingerprint: BACKLOG_FP, sha: head1, round: 7 },
      ],
    });
    const gate2 = await probe(f2.dir, stateDir, head2, repo.dir);
    expect(gate2.state).toBe("ROUND_READY");
    expect(workOf(gate2).summaryUnaddressedKeys).toContain(BACKLOG_FP);

    const ans2 = await runAnswer(
      repo.dir,
      f2.dir,
      stateDir,
      [
        "--outcome",
        "accepted",
        "--fingerprint",
        BACKLOG_FP,
        "--pushed-sha",
        head2,
      ],
      "verified fix still present at head2.",
    );
    expectSpawnExit(ans2, 0);
    expect(ans2.posted).toContain(
      `<!-- drive-pr-addressed: ${BACKLOG_FP}@${head2}#7 -->`,
    );
    expect(
      (await getState(repo.dir, f2.dir, stateDir)).summaryAnswers?.[BACKLOG_FP],
    ).toEqual([
      { head: head1, verified: true },
      { head: head2, verified: true },
    ]);

    // Round 3 at head3: reviewer re-emits the same backlog entry a third time.
    const head3 = commitIn(
      repo.dir,
      "other.txt",
      "unrelated edit 2\n",
      "other change 2",
    );
    const f3 = writeFixture({
      head: head3,
      reviewedSha: head3,
      backlog: true,
      anchored: [".claude/agents/review-arbiter.md:31"],
      fixDependentAddressed: [
        { fingerprint: BACKLOG_FP, sha: head1, round: 7 },
        { fingerprint: BACKLOG_FP, sha: head2, round: 7 },
      ],
    });
    const gate3Before = await probe(f3.dir, stateDir, head3, repo.dir);
    expect(gate3Before.state).toBe("ROUND_READY");
    expect(workOf(gate3Before).summaryUnaddressedKeys).toContain(BACKLOG_FP);

    // Verification failed branch: refuses to park and stays actionable.
    const failedPark = await runDriveStateCmd(
      repo.dir,
      f3.dir,
      stateDir,
      ["park-verified-finding", "999"],
      JSON.stringify({
        fingerprint: BACKLOG_FP,
        head: head3,
        verified: false,
        bodySourced: false,
        reviewedSha: head3,
      }),
    );
    expectSpawnExit(failedPark, 2);
    expect((await getState(repo.dir, f3.dir, stateDir)).parked).toEqual([]);

    // Verification succeeded branch: answer-summary-finding parks instead of posting a third answer.
    const ans3 = await runAnswer(
      repo.dir,
      f3.dir,
      stateDir,
      [
        "--outcome",
        "accepted",
        "--fingerprint",
        BACKLOG_FP,
        "--pushed-sha",
        head3,
      ],
      "verified fix still holds on head3.",
    );
    expectSpawnExit(ans3, 0);
    expect(ans3.posted).toBe("");
    const parked = (await getState(repo.dir, f3.dir, stateDir)).parked;
    expect(parked).toHaveLength(1);
    expect(parked[0]?.key).toBe(BACKLOG_FP);
    expect(parked[0]?.kind).toBe("finding");
    expect(parked[0]?.class).toBe("human-decision");
    expect(parked[0]?.reason).toContain(head1.slice(0, 12));
    expect(parked[0]?.reason).toContain(head2.slice(0, 12));
    expect(parked[0]?.reason).toContain(head3.slice(0, 12));

    // Terminal state: drive-status now reaches HITL_PARKED (exit 8).
    const gate3After = await probe(f3.dir, stateDir, head3, repo.dir);
    expectSpawnExit(
      { ...gate3After, stdout: JSON.stringify(gate3After.json) },
      8,
    );
    expect(gate3After.state).toBe("HITL_PARKED");
    expect(workOf(gate3After).parkedSummaryFindings).toBe(1);
    expect(workOf(gate3After).parkedKeys).toContain(BACKLOG_FP);
  });

  it("reaches HITL_PARKED for a body-sourced fingerprint whose verified answer cannot count at its reviewed head", async () => {
    const repo = makeScratchRepo("body-sourced-uncountable");
    const head1 = repo.head;

    // Pass 1 at head1: body-sourced finding (not in backlog) is answered once at reviewed head.
    const f1 = writeFixture({
      head: head1,
      reviewedSha: head1,
      backlog: false,
      anchored: [],
    });
    const stateDir = f1.stateDir;
    const ans1 = await runAnswer(
      repo.dir,
      f1.dir,
      stateDir,
      [
        "--outcome",
        "accepted",
        "--fingerprint",
        BODY_BULLET_FP,
        "--pushed-sha",
        head1,
      ],
      "fixed the arbiter sensitivity input.",
    );
    expectSpawnExit(ans1, 0);
    expect(ans1.posted).toContain(
      `<!-- drive-pr-addressed: ${BODY_BULLET_FP}@${head1}#7 -->`,
    );
    expect(
      (await getState(repo.dir, f1.dir, stateDir)).summaryAnswers?.[
        BODY_BULLET_FP
      ],
    ).toEqual([{ head: head1, verified: true }]);

    // Gate on head1 still sees BODY_BULLET_FP unaddressed because body-sourced answers never count at reviewed head.
    const f2 = writeFixture({
      head: head1,
      reviewedSha: head1,
      backlog: false,
      anchored: [],
      fixDependentAddressed: [
        { fingerprint: BODY_BULLET_FP, sha: head1, round: 7 },
      ],
    });
    const gateBefore = await probe(f2.dir, stateDir, head1, repo.dir);
    expect(gateBefore.state).toBe("ROUND_READY");
    expect(workOf(gateBefore).summaryUnaddressedKeys).toContain(BODY_BULLET_FP);

    // Verification failed branch: stays actionable, refuses to park.
    const failedPark = await runDriveStateCmd(
      repo.dir,
      f2.dir,
      stateDir,
      ["park-verified-finding", "999"],
      JSON.stringify({
        fingerprint: BODY_BULLET_FP,
        head: head1,
        verified: false,
        bodySourced: true,
        reviewedSha: head1,
      }),
    );
    expectSpawnExit(failedPark, 2);
    expect((await getState(repo.dir, f2.dir, stateDir)).parked).toEqual([]);

    // Verification succeeded branch: parks instead of posting again or looping as a no-op.
    const ans2 = await runAnswer(
      repo.dir,
      f2.dir,
      stateDir,
      [
        "--outcome",
        "accepted",
        "--fingerprint",
        BODY_BULLET_FP,
        "--pushed-sha",
        head1,
      ],
      "verified the fix is present at head1.",
    );
    expectSpawnExit(ans2, 0);
    expect(ans2.posted).toBe("");
    const parked = (await getState(repo.dir, f2.dir, stateDir)).parked;
    expect(parked).toHaveLength(1);
    expect(parked[0]?.key).toBe(BODY_BULLET_FP);
    expect(parked[0]?.kind).toBe("finding");
    expect(parked[0]?.class).toBe("human-decision");
    expect(parked[0]?.reason).toContain(head1.slice(0, 12));

    // Terminal state: drive-status now reaches HITL_PARKED (exit 8).
    const gateAfter = await probe(f2.dir, stateDir, head1, repo.dir);
    expectSpawnExit(
      { ...gateAfter, stdout: JSON.stringify(gateAfter.json) },
      8,
    );
    expect(gateAfter.state).toBe("HITL_PARKED");
    expect(workOf(gateAfter).parkedSummaryFindings).toBe(1);
    expect(workOf(gateAfter).parkedKeys).toContain(BODY_BULLET_FP);
  });

  it("refuses --unverified fix-dependent answers so they stay actionable, and handles abbreviated reviewedSha in park-verified-finding", async () => {
    const repo = makeScratchRepo("unverified-and-short-sha");
    const head1 = repo.head;
    const f1 = writeFixture({
      head: head1,
      reviewedSha: head1,
      backlog: true,
      anchored: [".claude/agents/review-arbiter.md:31"],
    });
    const stateDir = f1.stateDir;

    // Unverified answer refuses to post a marker or record verified: true, leaving it actionable.
    const ansUnverified = await runAnswer(
      repo.dir,
      f1.dir,
      stateDir,
      [
        "--outcome",
        "accepted",
        "--fingerprint",
        BACKLOG_FP,
        "--pushed-sha",
        head1,
        "--unverified",
      ],
      "answered without tree verification.",
    );
    expectSpawnExit(ansUnverified, 2);
    expect(ansUnverified.posted).toBe("");
    expect(
      (await getState(repo.dir, f1.dir, stateDir)).summaryAnswers,
    ).toBeUndefined();

    // Direct --batch with verified: false also refuses when reviewer is behind the head.
    const head2 = commitIn(
      repo.dir,
      "ahead.txt",
      "ahead of reviewer\n",
      "ahead commit",
    );
    const fAhead = writeFixture({
      head: head2,
      reviewedSha: head1,
      backlog: true,
      anchored: [".claude/agents/review-arbiter.md:31"],
    });
    const batchUnverified = await runAnswer(
      repo.dir,
      fAhead.dir,
      stateDir,
      ["--batch", "--pushed-sha", head2],
      JSON.stringify([
        {
          fingerprint: BACKLOG_FP,
          outcome: "accepted",
          reason: "unverified fix ahead of reviewer",
          verified: false,
        },
      ]),
    );
    expectSpawnExit(batchUnverified, 2);
    expect(batchUnverified.posted).toBe("");
    expect(
      (await getState(repo.dir, fAhead.dir, stateDir)).summaryAnswers,
    ).toBeUndefined();

    // Direct record-summary-answer can explicitly record verified: false.
    const recUnverified = await runDriveStateCmd(
      repo.dir,
      f1.dir,
      stateDir,
      ["record-summary-answer", "999"],
      JSON.stringify({
        fingerprint: BACKLOG_FP,
        head: head1,
        verified: false,
      }),
    );
    expectSpawnExit(recUnverified, 0);
    expect(
      (await getState(repo.dir, f1.dir, stateDir)).summaryAnswers?.[BACKLOG_FP],
    ).toEqual([{ head: head1, verified: false }]);

    // Direct park-verified-finding with abbreviated reviewedSha parks a body-sourced finding.
    const rec = await runDriveStateCmd(
      repo.dir,
      f1.dir,
      stateDir,
      ["record-summary-answer", "999"],
      JSON.stringify({
        fingerprint: BODY_BULLET_FP,
        head: head1,
        verified: true,
      }),
    );
    expectSpawnExit(rec, 0);
    const parked = await runDriveStateCmd(
      repo.dir,
      f1.dir,
      stateDir,
      ["park-verified-finding", "999"],
      JSON.stringify({
        fingerprint: BODY_BULLET_FP,
        head: head1,
        verified: true,
        bodySourced: true,
        reviewedSha: head1.slice(0, 7),
      }),
    );
    expectSpawnExit(parked, 0);
    expect(JSON.parse(parked.stdout)).toMatchObject({
      parked: true,
      key: BODY_BULLET_FP,
      trigger: "body-uncountable",
    });
  });
});
