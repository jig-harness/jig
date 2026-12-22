/**
 * Regression tests for summary-finding verify-then-park:
 * - unreadable state refuses dispatch instead of reading as empty history
 * - truncated ledger history (`summaryAnswersLost`) refuses new repeat posts
 *   while still parking from surviving verified heads
 * - `park-verified-finding` leaves `summaryAnswers` to posted answers
 * - body+backlog overlapping fingerprints are treated as body-sourced
 * - reconciliation restores verified delivery history after an interrupted write
 * - reconciliation preserves recorded `verified: false` and requires explicit evidence
 */
import { describe, expect, it } from "bun:test";
import { unlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import { fingerprintOf } from "../../../packages/harness/src/skills/drive-pr/lib/finding-fingerprint.ts";
import { stateDirIdentityToken } from "../../../packages/harness/src/skills/drive-pr/lib/state/lease.ts";
import { ANSWER_VERIFIED_MARKER } from "../../../plugin/shared/summary-answer-blocks.ts";
import { freshState } from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import {
  SCRIPTS,
  binDir,
  gitCleanEnv,
  makeScratchRepo,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";

import { writeState } from "./state-rows.ts";

useDrivePrSuite();

const BODY_BULLET_FP = fingerprintOf(
  ".claude/agents/review-arbiter.md",
  31,
  "🟡 **medium** (high confidence, quick) — The arbiter’s sensitivity input omits the shared-schema exception.",
);
const BACKLOG_FP = "c773d9fdb7974e6d";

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

function fixtureEnv(fixtureDir: string, stateDir: string) {
  return {
    ...gitCleanEnv(),
    PATH: `${binDir}${delimiter}${process.env.PATH}`,
    DRIVE_PR_FIXTURES: fixtureDir,
    DRIVE_PR_STATE_DIR: stateDir,
    DRIVE_PR_STATE_DIR_IDENTITY: stateDirIdentityToken(stateDir),
    DRIVE_PR_HANDOFF_DIR: join(stateDir, "handoff"),
    JIG__dispatch__person: "maintainer",
  };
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
      env: fixtureEnv(fixtureDir, stateDir),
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
  const proc = Bun.spawn(scriptArgv(join(SCRIPTS, "drive-state.ts"), ...args), {
    cwd,
    env: fixtureEnv(fixtureDir, stateDir),
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

async function getState(cwd: string, fixtureDir: string, stateDir: string) {
  const r = await runDriveStateCmd(cwd, fixtureDir, stateDir, ["get", "999"]);
  expectSpawnExit(r, 0);
  return JSON.parse(r.stdout) as {
    summaryAnswers?: Record<string, Array<{ head: string; verified: boolean }>>;
    parked: Array<{ key: string; kind: string; reason: string }>;
  };
}

describe("verify-then-park regressions", () => {
  it("refuses dispatch when summary-answer state cannot be read (does not treat failure as empty history)", async () => {
    const repo = makeScratchRepo("unreadable-state-dispatch");
    const head1 = repo.head;
    const f1 = writeFixture(
      {
        head: head1,
        reviewedSha: head1,
        backlog: true,
        anchored: [".claude/agents/review-arbiter.md:31"],
      },
      repo.dir,
    );
    writeState(f1.stateDir, "999", "not json");

    const ans = await runAnswer(
      repo.dir,
      f1.dir,
      f1.stateDir,
      [
        "--outcome",
        "accepted",
        "--fingerprint",
        BACKLOG_FP,
        "--pushed-sha",
        head1,
      ],
      "should refuse without readable history.",
    );
    expectSpawnExit(ans, 3);
    expect(ans.posted).toBe("");
    expect(ans.stderr).toContain("summary-answer history");
  });

  it("refuses new fix-dependent posts when summaryAnswersLost is set, while still parking from surviving verified heads", async () => {
    const repo = makeScratchRepo("truncated-ledger-history-lost");
    const head1 = repo.head;
    const head2 = commitIn(repo.dir, "second.txt", "second\n", "second");
    const f1 = writeFixture(
      {
        head: head2,
        reviewedSha: head2,
        backlog: true,
        anchored: [".claude/agents/review-arbiter.md:31"],
      },
      repo.dir,
    );
    writeState(f1.stateDir, "999", {
      ...freshState(999),
      summaryAnswers: { [BACKLOG_FP]: [{ head: head1, verified: true }] },
      summaryAnswersLost: true,
    });

    const refused = await runAnswer(
      repo.dir,
      f1.dir,
      f1.stateDir,
      [
        "--outcome",
        "accepted",
        "--fingerprint",
        BACKLOG_FP,
        "--pushed-sha",
        head2,
      ],
      "must refuse when history was truncated.",
    );
    expectSpawnExit(refused, 1);
    expect(refused.posted).toBe("");
    expect(refused.stderr).toContain("truncated from the drive ledger");

    const rec2 = await runDriveStateCmd(
      repo.dir,
      f1.dir,
      f1.stateDir,
      ["record-summary-answer", "999"],
      JSON.stringify({
        fingerprint: BACKLOG_FP,
        head: head2,
        verified: true,
      }),
    );
    expectSpawnExit(rec2, 0);
    const parkedAns = await runAnswer(
      repo.dir,
      f1.dir,
      f1.stateDir,
      [
        "--outcome",
        "accepted",
        "--fingerprint",
        BACKLOG_FP,
        "--pushed-sha",
        head2,
      ],
      "two surviving verified heads still park.",
    );
    expectSpawnExit(parkedAns, 0);
    expect(parkedAns.posted).toBe("");
    expect(
      (await getState(repo.dir, f1.dir, f1.stateDir)).parked.map((p) => p.key),
    ).toContain(BACKLOG_FP);
  });

  it("keeps summaryAnswers to posted answers when parking instead of recording the skipped head", async () => {
    const repo = makeScratchRepo("park-does-not-record-head");
    const head1 = repo.head;
    const head2 = commitIn(repo.dir, "second.txt", "second\n", "second");
    const f1 = writeFixture({
      head: head2,
      reviewedSha: head2,
      backlog: false,
      anchored: [],
    });
    const rec = await runDriveStateCmd(
      repo.dir,
      f1.dir,
      f1.stateDir,
      ["record-summary-answer", "999"],
      JSON.stringify({
        fingerprint: BODY_BULLET_FP,
        head: head1,
        verified: true,
      }),
    );
    expectSpawnExit(rec, 0);

    const park = await runDriveStateCmd(
      repo.dir,
      f1.dir,
      f1.stateDir,
      ["park-verified-finding", "999"],
      JSON.stringify({
        fingerprint: BODY_BULLET_FP,
        head: head2,
        verified: true,
        bodySourced: true,
        reviewedSha: head1,
      }),
    );
    expectSpawnExit(park, 0);
    expect(
      (await getState(repo.dir, f1.dir, f1.stateDir)).summaryAnswers?.[
        BODY_BULLET_FP
      ],
    ).toEqual([{ head: head1, verified: true }]);
  });

  it("treats a fingerprint present in both sticky body and backlog as body-sourced and parks on same-head retry", async () => {
    const repo = makeScratchRepo("body-and-backlog-overlap");
    const head1 = repo.head;
    const f1 = writeFixture({
      head: head1,
      reviewedSha: head1,
      backlog: true,
      backlogEntries: [
        {
          fingerprint: BODY_BULLET_FP,
          path: ".claude/agents/review-arbiter.md",
          line: 31,
          severity: "medium",
          dimension: "correctness",
          category: "correctness",
          comment: "Overlapping backlog copy of the body bullet.",
          firstRound: 1,
          lastConfirmedSha: "0000000000000000000000000000000000000001",
          blocking: true,
        },
      ],
      anchored: [],
      fixDependentAddressed: [
        { fingerprint: BODY_BULLET_FP, sha: head1, round: 7 },
      ],
    });
    const rec = await runDriveStateCmd(
      repo.dir,
      f1.dir,
      f1.stateDir,
      ["record-summary-answer", "999"],
      JSON.stringify({
        fingerprint: BODY_BULLET_FP,
        head: head1,
        verified: true,
      }),
    );
    expectSpawnExit(rec, 0);

    const ans = await runAnswer(
      repo.dir,
      f1.dir,
      f1.stateDir,
      [
        "--outcome",
        "accepted",
        "--fingerprint",
        BODY_BULLET_FP,
        "--pushed-sha",
        head1,
      ],
      "verified fix still holds for overlapping body+backlog finding.",
    );
    expectSpawnExit(ans, 0);
    expect(ans.posted).toBe("");
    const parked = (await getState(repo.dir, f1.dir, f1.stateDir)).parked;
    expect(parked).toHaveLength(1);
    expect(parked[0]?.key).toBe(BODY_BULLET_FP);
  });

  it("recovers a verified answer after the comment posts but its history write fails", async () => {
    const repo = makeScratchRepo("reconcile-interrupted-post");
    const { dir, stateDir } = writeFixture(
      {
        head: repo.head,
        reviewedSha: repo.head,
        anchored: [],
        addressed: ["another-finding"],
      },
      repo.dir,
    );
    const args = [
      "--outcome",
      "accepted",
      "--fingerprint",
      BODY_BULLET_FP,
      "--pushed-sha",
      repo.head,
    ];
    const failure = join(dir, "corrupt-state-on-post");
    writeFileSync(failure, "");
    const first = await runAnswer(
      repo.dir,
      dir,
      stateDir,
      args,
      "the current tree verifies the fix.",
    );
    expectSpawnExit(first, 3);

    // Keep the forge's delivered comment while restoring the last good local row.
    const { body } = JSON.parse(first.posted) as { body: string };
    const commentsPath = join(dir, "issue-comments.json");
    const comments = await Bun.file(commentsPath).json();
    const deliver = (postedBody: string) => {
      writeFileSync(
        commentsPath,
        JSON.stringify([
          ...comments,
          {
            id: 9001,
            body: postedBody,
            user: { login: "example-user-2" },
            author_association: "OWNER",
          },
        ]),
      );
    };
    unlinkSync(failure);
    writeState(stateDir, "999", freshState(999));

    deliver(
      body.replace(ANSWER_VERIFIED_MARKER, `${ANSWER_VERIFIED_MARKER}-example`),
    );
    const nearMiss = await runAnswer(
      repo.dir,
      dir,
      stateDir,
      args,
      "the current check still verifies.",
    );
    expectSpawnExit(nearMiss, 0);
    expect(nearMiss.posted).toBe(first.posted);
    expect(
      (await getState(repo.dir, dir, stateDir)).summaryAnswers,
    ).toBeUndefined();

    deliver(body);
    const retry = await runAnswer(
      repo.dir,
      dir,
      stateDir,
      args,
      "the fix still verifies on the same head.",
    );
    expectSpawnExit(retry, 0);
    expect(retry.posted).toBe(first.posted);
    const state = await getState(repo.dir, dir, stateDir);
    expect(state.summaryAnswers?.[BODY_BULLET_FP]).toEqual([
      { head: repo.head, verified: true },
    ]);
    expect(state.parked.map((park) => park.key)).toEqual([BODY_BULLET_FP]);
  });

  it("preserves recorded verified: false on reconciliation no-op retry and does not infer verification from a legacy marker", async () => {
    const repo = makeScratchRepo("reconcile-preserves-unverified");
    const head1 = repo.head;
    const f1 = writeFixture({
      head: head1,
      reviewedSha: head1,
      backlog: true,
      anchored: [".claude/agents/review-arbiter.md:31"],
      fixDependentAddressed: [
        { fingerprint: BACKLOG_FP, sha: head1, round: 7 },
      ],
    });
    const commentsPath = join(f1.dir, "issue-comments.json");
    const comments = await Bun.file(commentsPath).json();
    const marker = `<!-- drive-pr-addressed: ${BACKLOG_FP}@${head1}#7 -->`;
    writeFileSync(
      commentsPath,
      JSON.stringify(
        comments.map((comment: { body: string }) => ({
          ...comment,
          body: comment.body.replace(
            marker,
            `${marker} <!-- ${ANSWER_VERIFIED_MARKER} -->`,
          ),
        })),
      ),
    );
    const rec = await runDriveStateCmd(
      repo.dir,
      f1.dir,
      f1.stateDir,
      ["record-summary-answer", "999"],
      JSON.stringify({
        fingerprint: BACKLOG_FP,
        head: head1,
        verified: false,
      }),
    );
    expectSpawnExit(rec, 0);

    const retry = await runAnswer(
      repo.dir,
      f1.dir,
      f1.stateDir,
      [
        "--outcome",
        "accepted",
        "--fingerprint",
        BACKLOG_FP,
        "--pushed-sha",
        head1,
      ],
      "retry over already-posted unverified marker.",
    );
    expectSpawnExit(retry, 0);
    expect(retry.posted).toBe("");
    expect(
      (await getState(repo.dir, f1.dir, f1.stateDir)).summaryAnswers?.[
        BACKLOG_FP
      ],
    ).toEqual([{ head: head1, verified: false }]);

    const f2 = writeFixture({
      head: head1,
      reviewedSha: head1,
      backlog: true,
      anchored: [".claude/agents/review-arbiter.md:31"],
      fixDependentAddressed: [
        { fingerprint: BACKLOG_FP, sha: head1, round: 7 },
      ],
    });
    const retryMissing = await runAnswer(
      repo.dir,
      f2.dir,
      f2.stateDir,
      [
        "--outcome",
        "accepted",
        "--fingerprint",
        BACKLOG_FP,
        "--pushed-sha",
        head1,
      ],
      "retry over marker with no local history.",
    );
    expectSpawnExit(retryMissing, 0);
    expect(retryMissing.posted).toBe("");
    expect(
      (await getState(repo.dir, f2.dir, f2.stateDir)).summaryAnswers,
    ).toBeUndefined();
  });
});
