// Scope: local drive-pr review-answers behavior: replies.json draft `rejected: true`,
// review-reply schema stripping, mixed fix+reject rounds and only-rejected commit
// refusal through the real local loop.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalLoop } from "../../packages/harness/src/skills/drive-pr/lib/local/loop.ts";
import { localRecords } from "../../packages/harness/src/skills/drive-pr/lib/local/records.ts";
import {
  REPLIES_DRAFT,
  reviewProposal,
} from "../../packages/harness/src/skills/drive-pr/lib/round-tasks/review.ts";
import { resolveActor } from "../../packages/harness/src/skills/drive-pr/lib/state/actor.ts";
import { isReviewReply } from "../../packages/protocol/src/worker-files.ts";
import {
  conflictingRepo,
  gitIn,
  LOOP_OPTIONS,
  recordedForge,
  scratch as driveScratch,
  steppedClock,
} from "../drive-pr/__tests__/drive-local-fixtures.ts";
import { sampleReviewOrder } from "./review-answers-fixture.ts";

describe("point 1 (local): rejected draft, mixed round and local forge rule", () => {
  test("local draft rejected: true becomes disposition rejected, keeps review-reply schema clean, and refuses fix-commit conflict or blank text", () => {
    const outDir = mkdtempSync(join(tmpdir(), "jig-review-draft-"));
    try {
      const order = sampleReviewOrder([
        { threadId: "t1", threadRevision: 1 },
        { threadId: "t2", threadRevision: 2 },
      ]);
      // Without a commit: resolve: true + rejected: true -> disposition rejected, artifact keeps resolve: true without extra key.
      writeFileSync(
        join(outDir, REPLIES_DRAFT),
        JSON.stringify({
          replies: [
            {
              threadId: "t1",
              threadRevision: 1,
              body: "Not a bug: invariant holds.",
              resolve: true,
              rejected: true,
            },
            {
              threadId: "t2",
              threadRevision: 2,
              body: "Comment is wrong, leaving open.",
              resolve: false,
              rejected: true,
            },
          ],
        }),
      );
      const proposed = reviewProposal(order, outDir, false);
      expect("refusal" in proposed).toBe(false);
      if ("refusal" in proposed) throw new Error(proposed.refusal);
      expect(proposed.outcomes).toEqual([
        { threadId: "t1", threadRevision: 1, disposition: "rejected" },
        { threadId: "t2", threadRevision: 2, disposition: "rejected" },
      ]);
      expect(proposed.artifact).not.toBeNull();
      const written = JSON.parse(
        readFileSync(join(outDir, "review-reply.json"), "utf8"),
      ) as unknown;
      expect(isReviewReply(written)).toBe(true);
      expect(written).toEqual({
        replies: [
          {
            threadId: "t1",
            threadRevision: 1,
            body: "Not a bug: invariant holds.",
            resolve: true,
          },
          {
            threadId: "t2",
            threadRevision: 2,
            body: "Comment is wrong, leaving open.",
            resolve: false,
          },
        ],
      });

      // With a commit in the same round: t1 fixed (resolve: true), t2 rejected (resolve: false) is allowed.
      writeFileSync(
        join(outDir, REPLIES_DRAFT),
        JSON.stringify({
          replies: [
            {
              threadId: "t1",
              threadRevision: 1,
              body: "Fixed.",
              resolve: true,
            },
            {
              threadId: "t2",
              threadRevision: 2,
              body: "Wrong assumption.",
              resolve: false,
              rejected: true,
            },
          ],
        }),
      );
      const mixed = reviewProposal(order, outDir, true);
      expect("refusal" in mixed).toBe(false);
      if ("refusal" in mixed) throw new Error(mixed.refusal);
      expect(mixed.outcomes).toEqual([
        { threadId: "t1", threadRevision: 1, disposition: "fixed" },
        { threadId: "t2", threadRevision: 2, disposition: "rejected" },
      ]);

      // Together with a commit and no other thread claiming the fix: refused.
      writeFileSync(
        join(outDir, REPLIES_DRAFT),
        JSON.stringify({
          replies: [
            {
              threadId: "t1",
              threadRevision: 1,
              body: "Fixed and rejected.",
              resolve: true,
              rejected: true,
            },
          ],
        }),
      );
      const conflicting = reviewProposal(order, outDir, true);
      expect("refusal" in conflicting).toBe(true);

      // The same without a claim to settle the thread, stated or left out, also
      // beside a deferred thread: nothing in the round accounts for the commit.
      for (const settled of [{ resolve: false }, {}]) {
        const rejected = {
          threadId: "t1",
          threadRevision: 1,
          body: "The comment is wrong.",
          rejected: true,
          ...settled,
        };
        const deferred = {
          threadId: "t2",
          threadRevision: 2,
          body: "Right, but for later.",
          resolve: false,
        };
        for (const replies of [[rejected], [rejected, deferred]]) {
          writeFileSync(
            join(outDir, REPLIES_DRAFT),
            JSON.stringify({ replies }),
          );
          expect("refusal" in reviewProposal(order, outDir, true)).toBe(true);
          expect("refusal" in reviewProposal(order, outDir, false)).toBe(false);
        }
      }

      // Mixed round: fixing t1 while rejecting and resolving t2 is permitted.
      writeFileSync(
        join(outDir, REPLIES_DRAFT),
        JSON.stringify({
          replies: [
            {
              threadId: "t1",
              threadRevision: 1,
              body: "Fixed in the new commit.",
              resolve: true,
            },
            {
              threadId: "t2",
              threadRevision: 2,
              body: "Comment is wrong; invariant already holds.",
              resolve: true,
              rejected: true,
            },
          ],
        }),
      );
      const mixedResolved = reviewProposal(order, outDir, true);
      expect("refusal" in mixedResolved).toBe(false);
      if ("refusal" in mixedResolved) throw new Error(mixedResolved.refusal);
      expect(mixedResolved.outcomes).toEqual([
        { threadId: "t1", threadRevision: 1, disposition: "fixed" },
        { threadId: "t2", threadRevision: 2, disposition: "rejected" },
      ]);

      // Blank text for the reader of the thread: refused.
      writeFileSync(
        join(outDir, REPLIES_DRAFT),
        JSON.stringify({
          replies: [
            {
              threadId: "t1",
              threadRevision: 1,
              body: "   ",
              resolve: false,
              rejected: true,
            },
          ],
        }),
      );
      const blank = reviewProposal(order, outDir, false);
      expect("refusal" in blank).toBe(true);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test("local loop keeps today's forge rule for rejected replies (resolve true resolves and converges; resolve false leaves open and parks)", async () => {
    const thread = {
      threadId: "PRRT_thread1",
      threadRevision: 1,
      path: "a.txt",
      line: 1,
      comments: [{ author: "reviewer", body: "Wrong claim.", createdAtMs: 1 }],
    };
    const runCase = async (resolve: boolean) => {
      const root = driveScratch("drive-local-rejected-");
      const repo = conflictingRepo(root);
      const afterReply = {
        ...thread,
        threadRevision: 2,
        comments: [
          ...thread.comments,
          { author: "author", body: "Wrong claim explained.", createdAtMs: 2 },
        ],
      };
      const forge = recordedForge(
        repo,
        resolve
          ? [
              { threads: [thread] },
              { threads: [thread] },
              { threads: [afterReply] },
              { threads: [] },
            ]
          : [
              { threads: [thread] },
              { threads: [thread] },
              { threads: [afterReply] },
            ],
      );
      const clock = steppedClock();
      const outcome = await runLocalLoop(
        { ...LOOP_OPTIONS, workspace: repo.dir, outputRoot: join(root, "out") },
        {
          forge,
          records: localRecords({
            stateDir: join(root, "state", "clone"),
            pr: LOOP_OPTIONS.pr,
            actor: await resolveActor(),
            worktree: repo.dir,
            mailboxDir: join(root, "mailbox"),
          }),
          task: {
            agent: async (req) => {
              writeFileSync(
                join(req.outDir, REPLIES_DRAFT),
                JSON.stringify({
                  replies: [
                    {
                      threadId: thread.threadId,
                      threadRevision: thread.threadRevision,
                      body: "Wrong claim explained.",
                      resolve,
                      rejected: true,
                    },
                  ],
                }),
              );
              return {
                ok: true,
                summary: "Rejected comment.",
                checksPassed: true,
              };
            },
            nowMs: clock.nowMs,
          },
          clock,
          log: () => undefined,
        },
      );
      return { outcome, forge };
    };

    const resolved = await runCase(true);
    expect(resolved.outcome.state).toBe("CONVERGED");
    expect(resolved.forge.calls.filter((c) => c.startsWith("reply"))).toEqual([
      "reply PRRT_thread1",
    ]);
    expect(resolved.forge.calls.filter((c) => c.startsWith("resolve"))).toEqual(
      ["resolve PRRT_thread1"],
    );

    const keptOpen = await runCase(false);
    expect(keptOpen.outcome.state).toBe("HITL_PARKED");
    expect(keptOpen.outcome.reason).toContain("PRRT_thread1 (rejected)");
    expect(keptOpen.forge.calls.filter((c) => c.startsWith("reply"))).toEqual([
      "reply PRRT_thread1",
    ]);
    expect(keptOpen.forge.calls.filter((c) => c.startsWith("resolve"))).toEqual(
      [],
    );
  });

  test("local loop permits fixing thread A and rejecting-and-resolving thread B in one round, and still refuses only-rejected beside a commit", async () => {
    const threadA = {
      threadId: "PRRT_A",
      threadRevision: 1,
      path: "a.txt",
      line: 1,
      comments: [{ author: "reviewer", body: "Fix this bug.", createdAtMs: 1 }],
    };
    const threadB = {
      threadId: "PRRT_B",
      threadRevision: 1,
      path: "b.txt",
      line: 1,
      comments: [{ author: "reviewer", body: "Wrong claim.", createdAtMs: 2 }],
    };

    // Mixed round: fix thread A (committed + resolve: true) and reject thread B (resolve: true, rejected: true).
    const mixedRoot = driveScratch("drive-local-mixed-rejected-");
    const mixedRepo = conflictingRepo(mixedRoot);
    const threadAAfter = {
      ...threadA,
      threadRevision: 2,
      comments: [
        ...threadA.comments,
        { author: "author", body: "Fixed in the new commit.", createdAtMs: 3 },
      ],
    };
    const threadBAfter = {
      ...threadB,
      threadRevision: 2,
      comments: [
        ...threadB.comments,
        {
          author: "author",
          body: "Wrong claim: invariant already holds.",
          createdAtMs: 4,
        },
      ],
    };
    const baseForge = recordedForge(mixedRepo, [
      { threads: [threadA, threadB] },
      { threads: [threadA, threadB] },
      { threads: [threadA, threadB] },
      { threads: [threadAAfter, threadB] },
      { threads: [threadB] },
      { threads: [threadBAfter] },
      { threads: [] },
    ]);
    let pushedHead = "";
    let lastReadHead = "";
    const mixedForge = {
      ...baseForge,
      async read(pr: number) {
        const res = await baseForge.read(pr);
        if (res.ok) lastReadHead = res.view.headSha;
        return res;
      },
      async push(workspace: string, branch: string, expectedHeadSha: string) {
        const res = await baseForge.push(workspace, branch, expectedHeadSha);
        if (res.ok) pushedHead = gitIn(workspace, "rev-parse", "HEAD");
        return res;
      },
    };
    const mixedClock = steppedClock();
    let committedSha = "";
    const mixedOutcome = await runLocalLoop(
      {
        ...LOOP_OPTIONS,
        workspace: mixedRepo.dir,
        outputRoot: join(mixedRoot, "out"),
      },
      {
        forge: mixedForge,
        records: localRecords({
          stateDir: join(mixedRoot, "state", "clone"),
          pr: LOOP_OPTIONS.pr,
          actor: await resolveActor(),
          worktree: mixedRepo.dir,
          mailboxDir: join(mixedRoot, "mailbox"),
        }),
        task: {
          agent: async (req) => {
            writeFileSync(join(req.workspace, "fix-a.txt"), "fixed\n");
            gitIn(req.workspace, "add", "fix-a.txt");
            gitIn(req.workspace, "commit", "-q", "-m", "fix thread A");
            committedSha = gitIn(req.workspace, "rev-parse", "HEAD");
            writeFileSync(
              join(req.outDir, REPLIES_DRAFT),
              JSON.stringify({
                replies: [
                  {
                    threadId: threadA.threadId,
                    threadRevision: threadA.threadRevision,
                    body: "Fixed in the new commit.",
                    resolve: true,
                  },
                  {
                    threadId: threadB.threadId,
                    threadRevision: threadB.threadRevision,
                    body: "Wrong claim: invariant already holds.",
                    resolve: true,
                    rejected: true,
                  },
                ],
              }),
            );
            return {
              ok: true,
              summary: "Fixed A and rejected B.",
              checksPassed: true,
            };
          },
          nowMs: mixedClock.nowMs,
        },
        clock: mixedClock,
        log: () => undefined,
      },
    );
    expect(mixedOutcome.state).toBe("CONVERGED");
    expect(mixedForge.calls.filter((c) => c.startsWith("push"))).toEqual([
      "push feature",
    ]);
    expect(mixedForge.calls.filter((c) => c.startsWith("reply"))).toEqual([
      "reply PRRT_A",
      "reply PRRT_B",
    ]);
    expect(mixedForge.calls.filter((c) => c.startsWith("resolve"))).toEqual([
      "resolve PRRT_A",
      "resolve PRRT_B",
    ]);
    expect(committedSha).not.toBe(mixedRepo.head);
    expect(pushedHead).toBe(committedSha);
    expect(lastReadHead).toBe(committedSha);
    expect(gitIn(mixedRepo.dir, "rev-parse", "HEAD")).toBe(committedSha);
    expect(gitIn(mixedRepo.dir, "status", "--porcelain")).toBe("");
    const mixedReply = mixedOutcome.rounds[0]?.reply;
    expect(mixedReply?.kind).toBe("review.proposed");
    if (mixedReply?.kind === "review.proposed") {
      expect(mixedReply.payload.threadOutcomes).toEqual([
        { threadId: "PRRT_A", threadRevision: 1, disposition: "fixed" },
        { threadId: "PRRT_B", threadRevision: 1, disposition: "rejected" },
      ]);
    }

    // Only rejected entries beside a commit: still refused.
    const onlyRejectedRoot = driveScratch("drive-local-only-rejected-commit-");
    const onlyRejectedRepo = conflictingRepo(onlyRejectedRoot);
    const onlyRejectedForge = recordedForge(onlyRejectedRepo, [
      { threads: [threadA, threadB] },
    ]);
    const onlyRejectedClock = steppedClock();
    const onlyRejectedOutcome = await runLocalLoop(
      {
        ...LOOP_OPTIONS,
        workspace: onlyRejectedRepo.dir,
        outputRoot: join(onlyRejectedRoot, "out"),
      },
      {
        forge: onlyRejectedForge,
        records: localRecords({
          stateDir: join(onlyRejectedRoot, "state", "clone"),
          pr: LOOP_OPTIONS.pr,
          actor: await resolveActor(),
          worktree: onlyRejectedRepo.dir,
          mailboxDir: join(onlyRejectedRoot, "mailbox"),
        }),
        task: {
          agent: async (req) => {
            writeFileSync(join(req.workspace, "stray.txt"), "stray\n");
            gitIn(req.workspace, "add", "stray.txt");
            gitIn(req.workspace, "commit", "-q", "-m", "stray commit");
            writeFileSync(
              join(req.outDir, REPLIES_DRAFT),
              JSON.stringify({
                replies: [
                  {
                    threadId: threadA.threadId,
                    threadRevision: threadA.threadRevision,
                    body: "Wrong claim A.",
                    resolve: false,
                    rejected: true,
                  },
                  {
                    threadId: threadB.threadId,
                    threadRevision: threadB.threadRevision,
                    body: "Wrong claim B.",
                    resolve: false,
                    rejected: true,
                  },
                ],
              }),
            );
            return {
              ok: true,
              summary: "Rejected both.",
              checksPassed: true,
            };
          },
          nowMs: onlyRejectedClock.nowMs,
        },
        clock: onlyRejectedClock,
        log: () => undefined,
      },
    );
    expect(onlyRejectedOutcome.state).toBe("HITL_PARKED");
    expect(onlyRejectedOutcome.reason).toContain("proposal-mismatch");
    expect(onlyRejectedOutcome.reason).toContain("PRRT_A");
    expect(onlyRejectedOutcome.rounds[0]?.reply?.kind).toBe("worker.refused");
    expect(onlyRejectedForge.calls).toEqual(["read"]);
  });
});
