// Scope: local drive-pr review-answers behavior: replies.json draft `rejected: true`,
// review-reply schema stripping, mixed/human/Hub/non-thread commit+reject rounds,
// per-thread fixed-vs-rejected exclusivity, and local forge rules.
import { describe, expect, test } from "bun:test";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { driveOrder } from "../../packages/dispatcher/src/drives/order.ts";
import { runLocalLoop } from "../../packages/harness/src/skills/drive-pr/lib/local/loop.ts";
import { localRecords } from "../../packages/harness/src/skills/drive-pr/lib/local/records.ts";
import {
  REPLIES_DRAFT,
  reviewProposal,
} from "../../packages/harness/src/skills/drive-pr/lib/round-tasks/review.ts";
import { runRoundTask } from "../../packages/harness/src/skills/drive-pr/lib/round-tasks/run.ts";
import { sha256Digest } from "../../packages/harness/src/skills/drive-pr/lib/round-tasks/workspace.ts";
import { resolveActor } from "../../packages/harness/src/skills/drive-pr/lib/state/actor.ts";
import { nextRound } from "../../packages/hub/src/drives/round.ts";
import {
  isReviewReply,
  type WorkerSnapshotFile,
} from "../../packages/protocol/src/worker-files.ts";
import {
  conflictingRepo,
  gitIn,
  LOOP_OPTIONS,
  recordedForge,
  scratch as driveScratch,
  steppedClock,
} from "../drive-pr/__tests__/drive-local-fixtures.ts";
import { sampleReviewOrder } from "./review-answers-fixture.ts";

const writeDraft = (outDir: string, replies: unknown[]) =>
  writeFileSync(join(outDir, REPLIES_DRAFT), JSON.stringify({ replies }));

const readReplyArtifact = (outDir: string): unknown =>
  JSON.parse(readFileSync(join(outDir, "review-reply.json"), "utf8"));

const ROUND_TASK_CLI = resolve(
  import.meta.dir,
  "../../packages/harness/src/skills/drive-pr/round-task.ts",
);

async function runReviewLoop(
  prefix: string,
  reads: Parameters<typeof recordedForge>[1],
  agent: Parameters<typeof runLocalLoop>[1]["task"]["agent"],
) {
  const root = driveScratch(prefix);
  const repo = conflictingRepo(root);
  const forge = recordedForge(repo, reads);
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
      task: { agent, nowMs: clock.nowMs },
      clock,
      log: () => undefined,
    },
  );
  return { root, repo, forge, outcome };
}

describe("point 1 (local): rejected draft, mixed round and local forge rule", () => {
  test("local draft rejected: true becomes disposition rejected, keeps review-reply schema clean, and never marks a rejected comment fixed", () => {
    const outDir = mkdtempSync(join(tmpdir(), "jig-review-draft-"));
    try {
      const order = sampleReviewOrder([
        { threadId: "t1", threadRevision: 1 },
        { threadId: "t2", threadRevision: 2 },
      ]);
      // Without a commit: resolve: true + rejected: true -> disposition rejected, artifact keeps resolve: true without extra key.
      writeDraft(outDir, [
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
      ]);
      const proposed = reviewProposal(order, outDir, false);
      expect("refusal" in proposed).toBe(false);
      if ("refusal" in proposed) throw new Error(proposed.refusal);
      expect(proposed.outcomes).toEqual([
        { threadId: "t1", threadRevision: 1, disposition: "rejected" },
        { threadId: "t2", threadRevision: 2, disposition: "rejected" },
      ]);
      expect(proposed.artifact).not.toBeNull();
      const written = readReplyArtifact(outDir);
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
      writeDraft(outDir, [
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
      ]);
      const mixed = reviewProposal(order, outDir, true);
      expect("refusal" in mixed).toBe(false);
      if ("refusal" in mixed) throw new Error(mixed.refusal);
      expect(mixed.outcomes).toEqual([
        { threadId: "t1", threadRevision: 1, disposition: "fixed" },
        { threadId: "t2", threadRevision: 2, disposition: "rejected" },
      ]);

      // With a commit and a human thread left open (resolve false, resolve omitted, or omitted from replies) beside a rejected comment: accepted; rejected never becomes fixed.
      for (const humanReply of [
        [
          {
            threadId: "t1",
            threadRevision: 1,
            body: "Fixed; leaving open for you.",
            resolve: false,
          },
        ],
        [
          {
            threadId: "t1",
            threadRevision: 1,
            body: "Fixed; leaving open for you.",
          },
        ],
        [],
      ]) {
        for (const settled of [{ resolve: false }, { resolve: true }, {}]) {
          writeDraft(outDir, [
            ...humanReply,
            {
              threadId: "t2",
              threadRevision: 2,
              body: "The comment is wrong.",
              rejected: true,
              ...settled,
            },
          ]);
          const accepted = reviewProposal(order, outDir, true);
          expect("refusal" in accepted).toBe(false);
          if ("refusal" in accepted) throw new Error(accepted.refusal);
          expect(accepted.outcomes).toEqual([
            {
              threadId: "t1",
              threadRevision: 1,
              disposition: humanReply.length === 0 ? "needs-human" : "deferred",
            },
            { threadId: "t2", threadRevision: 2, disposition: "rejected" },
          ]);
        }
      }

      // Mixed round: fixing t1 while rejecting and resolving t2 is permitted.
      writeDraft(outDir, [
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
      ]);
      const mixedResolved = reviewProposal(order, outDir, true);
      expect("refusal" in mixedResolved).toBe(false);
      if ("refusal" in mixedResolved) throw new Error(mixedResolved.refusal);
      expect(mixedResolved.outcomes).toEqual([
        { threadId: "t1", threadRevision: 1, disposition: "fixed" },
        { threadId: "t2", threadRevision: 2, disposition: "rejected" },
      ]);

      // One comment can never say both fixed and rejected (duplicate replies or contradictory extra fields).
      writeDraft(outDir, [
        {
          threadId: "t1",
          threadRevision: 1,
          body: "Fixed.",
          resolve: true,
        },
        {
          threadId: "t1",
          threadRevision: 1,
          body: "Wrong.",
          resolve: false,
          rejected: true,
        },
      ]);
      expect("refusal" in reviewProposal(order, outDir, true)).toBe(true);

      // Extra fields on a rejected reply (even fixed: true or disposition: "fixed") never make it fixed and are stripped from review-reply.json; an unknown field alone stops no round.
      for (const extra of [
        { fixed: true },
        { disposition: "fixed" },
        { note: "extra" },
      ]) {
        writeDraft(outDir, [
          {
            threadId: "t1",
            threadRevision: 1,
            body: "Wrong claim.",
            resolve: false,
            rejected: true,
            ...extra,
          },
        ]);
        const withExtra = reviewProposal(order, outDir, true);
        expect("refusal" in withExtra).toBe(false);
        if ("refusal" in withExtra) throw new Error(withExtra.refusal);
        expect(withExtra.outcomes).toEqual([
          { threadId: "t1", threadRevision: 1, disposition: "rejected" },
          { threadId: "t2", threadRevision: 2, disposition: "needs-human" },
        ]);
        const stripped = readReplyArtifact(outDir);
        expect(isReviewReply(stripped)).toBe(true);
        expect(stripped).toEqual({
          replies: [
            {
              threadId: "t1",
              threadRevision: 1,
              body: "Wrong claim.",
              resolve: false,
            },
          ],
        });
      }

      // An unknown field on a normal reply stops no round either and is stripped from review-reply.json.
      writeDraft(outDir, [
        {
          threadId: "t1",
          threadRevision: 1,
          body: "Fixed.",
          resolve: true,
          note: "extra metadata",
        },
      ]);
      const normalWithExtra = reviewProposal(order, outDir, true);
      expect("refusal" in normalWithExtra).toBe(false);
      if ("refusal" in normalWithExtra)
        throw new Error(normalWithExtra.refusal);
      expect(normalWithExtra.outcomes).toEqual([
        { threadId: "t1", threadRevision: 1, disposition: "fixed" },
        { threadId: "t2", threadRevision: 2, disposition: "needs-human" },
      ]);
      expect(isReviewReply(readReplyArtifact(outDir))).toBe(true);

      // Blank text for the reader of the thread: refused.
      writeDraft(outDir, [
        {
          threadId: "t1",
          threadRevision: 1,
          body: "   ",
          resolve: false,
          rejected: true,
        },
      ]);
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
    const runCase = async (resolveThread: boolean) => {
      const afterReply = {
        ...thread,
        threadRevision: 2,
        comments: [
          ...thread.comments,
          { author: "author", body: "Wrong claim explained.", createdAtMs: 2 },
        ],
      };
      return runReviewLoop(
        "drive-local-rejected-",
        resolveThread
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
        async (req) => {
          writeDraft(req.outDir, [
            {
              threadId: thread.threadId,
              threadRevision: thread.threadRevision,
              body: "Wrong claim explained.",
              resolve: resolveThread,
              rejected: true,
            },
          ]);
          return {
            ok: true,
            summary: "Rejected comment.",
            checksPassed: true,
          };
        },
      );
    };

    const resolved = await runCase(true);
    try {
      expect(resolved.outcome.state).toBe("CONVERGED");
      expect(resolved.forge.calls.filter((c) => c.startsWith("reply"))).toEqual(
        ["reply PRRT_thread1"],
      );
      expect(
        resolved.forge.calls.filter((c) => c.startsWith("resolve")),
      ).toEqual(["resolve PRRT_thread1"]);
    } finally {
      rmSync(resolved.root, { recursive: true, force: true });
    }

    const keptOpen = await runCase(false);
    try {
      expect(keptOpen.outcome.state).toBe("HITL_PARKED");
      expect(keptOpen.outcome.reason).toContain("PRRT_thread1 (rejected)");
      expect(keptOpen.forge.calls.filter((c) => c.startsWith("reply"))).toEqual(
        ["reply PRRT_thread1"],
      );
      expect(
        keptOpen.forge.calls.filter((c) => c.startsWith("resolve")),
      ).toEqual([]);
    } finally {
      rmSync(keptOpen.root, { recursive: true, force: true });
    }
  });

  test("local loop publishes fixing a human thread left open beside a rejected comment, and fixing thread A beside rejecting-and-resolving thread B", async () => {
    const humanThread = {
      threadId: "PRRT_HUMAN",
      threadRevision: 1,
      path: "a.txt",
      line: 1,
      comments: [
        { author: "reviewer", body: "Please guard null.", createdAtMs: 1 },
      ],
    };
    const botThread = {
      threadId: "PRRT_BOT",
      threadRevision: 1,
      path: "b.txt",
      line: 1,
      comments: [
        { author: "review-bot", body: "Wrong claim.", createdAtMs: 2 },
      ],
    };

    // Smallest case: human thread fixed in commit with resolve: false + bot thread rejected with resolve: false.
    const humanRun = await runReviewLoop(
      "drive-local-human-open-reject-",
      [
        { threads: [humanThread, botThread] }, // round 1 decision
        { threads: [humanThread, botThread] }, // before push
        { threads: [humanThread, botThread] }, // before reply PRRT_HUMAN
        { threads: [humanThread, botThread] }, // before reply PRRT_BOT
      ],
      async (req) => {
        writeFileSync(join(req.workspace, "fix-human.txt"), "guarded\n");
        gitIn(req.workspace, "add", "fix-human.txt");
        gitIn(req.workspace, "commit", "-q", "-m", "fix human comment");
        writeDraft(req.outDir, [
          {
            threadId: humanThread.threadId,
            threadRevision: humanThread.threadRevision,
            body: "**accepted** — added the guard; leaving open for you.",
            resolve: false,
          },
          {
            threadId: botThread.threadId,
            threadRevision: botThread.threadRevision,
            body: "**rejected** — invariant already holds.",
            resolve: false,
            rejected: true,
          },
        ]);
        return {
          ok: true,
          summary: "Fixed human thread and rejected bot thread.",
          checksPassed: true,
        };
      },
    );
    try {
      expect(humanRun.outcome.state).toBe("HITL_PARKED");
      expect(humanRun.outcome.reason).toContain("PRRT_HUMAN (deferred)");
      expect(humanRun.outcome.reason).toContain("PRRT_BOT (rejected)");
      expect(humanRun.forge.calls.filter((c) => c.startsWith("push"))).toEqual([
        "push feature",
      ]);
      expect(humanRun.forge.calls.filter((c) => c.startsWith("reply"))).toEqual(
        ["reply PRRT_HUMAN", "reply PRRT_BOT"],
      );
      expect(
        humanRun.forge.calls.filter((c) => c.startsWith("resolve")),
      ).toEqual([]);
      const reply = humanRun.outcome.rounds[0]?.reply;
      expect(reply?.kind).toBe("review.proposed");
      if (reply?.kind === "review.proposed") {
        expect(reply.payload.threadOutcomes).toEqual([
          {
            threadId: "PRRT_HUMAN",
            threadRevision: 1,
            disposition: "deferred",
          },
          { threadId: "PRRT_BOT", threadRevision: 1, disposition: "rejected" },
        ]);
      }
    } finally {
      rmSync(humanRun.root, { recursive: true, force: true });
    }

    // Mixed round: fix thread A (committed + resolve: true) and reject thread B (resolve: true, rejected: true).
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
    const mixedRoot = driveScratch("drive-local-mixed-rejected-");
    try {
      const mixedRepo = conflictingRepo(mixedRoot);
      const threadAAfter = {
        ...threadA,
        threadRevision: 2,
        comments: [
          ...threadA.comments,
          {
            author: "author",
            body: "Fixed in the new commit.",
            createdAtMs: 3,
          },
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
              writeDraft(req.outDir, [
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
              ]);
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
    } finally {
      rmSync(mixedRoot, { recursive: true, force: true });
    }
  });

  test("round-task.ts accepts a Hub review.respond order with a failed check when the commit repairs the check and rejects the only comment", () => {
    const root = driveScratch("round-task-hub-check-reject-");
    try {
      const repo = conflictingRepo(root);
      const planned = nextRound({
        pull: {
          repo: "example/widgets",
          prNumber: 42,
          branch: "feature",
          headSha: repo.head,
          baseSha: repo.base,
        },
        isOpen: true,
        isDraft: true,
        held: false,
        elsewhere: false,
        working: false,
        unsettled: false,
        readiness: {
          points: [{ id: "PRRT_ONLY", revision: 1 }],
          policy: {
            revision: null,
            requiredChecks: ["gates"],
            reviewerApp: null,
            reviewerPattern: null,
            reviewWitness: null,
            holdLabels: [],
          },
          checks: [
            {
              id: "12",
              kind: "CheckRun",
              name: "gates",
              app: "github-actions",
              required: true,
              status: "failed",
              startedAtMs: 1,
              reviewSkipped: false,
            },
          ],
          mergeable: "MERGEABLE",
          mergeState: "CLEAN",
          threadsComplete: true,
          reviewedHead: true,
        },
        answered: new Map(),
        rounds: [],
      });
      expect(planned.kind).toBe("round");
      if (planned.kind !== "round") throw new Error("expected round");
      expect(planned.round.task).toBe("review.respond");
      expect(planned.round.checks.map((c) => c.name)).toEqual(["gates"]);

      const workId = "pull:github.com:12345:42";
      const snapshotPath = join(root, "snapshot.json");
      const frozen: WorkerSnapshotFile = {
        snapshotId: "snap-1",
        workId,
        repo: "example/widgets",
        evidenceRevision: 1,
        authorityGeneration: 1,
        observedAtMs: 1_800_000_000_000,
        pr: {
          prNumber: 42,
          branch: "feature",
          headSha: repo.head,
          baseSha: repo.base,
          mergeableState: "clean",
        },
        threads: [
          {
            threadId: "PRRT_ONLY",
            threadRevision: 1,
            resolved: false,
            comments: [
              { author: "reviewer", body: "Wrong claim.", createdAtMs: 1 },
            ],
          },
        ],
        failedChecks: [
          {
            checkName: "gates",
            provider: "github-actions",
            runId: "12",
            runAttempt: 1,
          },
        ],
      };
      const snapshotBytes = `${JSON.stringify(frozen)}\n`;
      writeFileSync(snapshotPath, snapshotBytes);

      const order = driveOrder(
        "order-hub-1",
        {
          actionKind: planned.round.task,
          workId,
          repo: "example/widgets",
          evidenceRevision: 1,
          target: {
            targetKind: "pr-branch",
            prNumber: 42,
            branch: "feature",
            headSha: repo.head,
            baseSha: repo.base,
          },
        },
        {
          attempt: 1,
          authorityGeneration: 1,
          snapshot: {
            mode: "file-ref",
            snapshotDigest: sha256Digest(snapshotBytes),
            evidenceRevision: 1,
            snapshotRef: snapshotPath,
          },
          execution: {
            workspaceRef: repo.dir,
            outputDir: "r1",
            procedure: "review.respond",
            model: "default",
            deadlineAtMs: Date.now() + 120_000,
          },
        },
        frozen,
      );
      expect(order?.kind).toBe("review.respond");
      if (order === undefined) throw new Error("expected review.respond order");

      const outRoot = join(root, "out");
      const repliesPath = join(outRoot, "r1", REPLIES_DRAFT);
      const binDir = join(root, "bin");
      const fakeClaude = join(binDir, "claude");
      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        fakeClaude,
        `#!/usr/bin/env bash
set -euo pipefail
printf 'gates fixed\\n' > fix-check.txt
git -c commit.gpgsign=false add fix-check.txt
git -c commit.gpgsign=false commit -q -m 'fix failed gates check'
cat > ${JSON.stringify(repliesPath)} <<'JSON'
{"replies":[{"threadId":"PRRT_ONLY","threadRevision":1,"body":"Wrong claim: invariant holds.","resolve":false,"rejected":true}]}
JSON
printf '{"result":"Repaired gates and rejected PRRT_ONLY.","usage":{"input_tokens":12,"output_tokens":6}}\\n'
`,
      );
      chmodSync(fakeClaude, 0o755);

      const run = Bun.spawnSync(
        ["bun", ROUND_TASK_CLI, "--output-root", outRoot],
        {
          stdin: Buffer.from(JSON.stringify(order)),
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
          },
        },
      );
      expectSpawnExit(run, 0);
      const reply = JSON.parse(run.stdout.toString("utf8")) as {
        kind: string;
        payload: {
          patchDigest?: string;
          threadOutcomes: {
            threadId: string;
            threadRevision: number;
            disposition: string;
          }[];
          artifacts: { kind: string; relativePath: string }[];
        };
      };
      expect(reply.kind).toBe("review.proposed");
      expect(reply.payload.patchDigest).toMatch(/^sha256:/);
      expect(reply.payload.artifacts.map((a) => a.kind).sort()).toEqual([
        "evidence",
        "patch",
        "review-reply",
      ]);
      expect(reply.payload.threadOutcomes).toEqual([
        { threadId: "PRRT_ONLY", threadRevision: 1, disposition: "rejected" },
      ]);
      const replyArtifact = JSON.parse(
        readFileSync(join(outRoot, "r1", "review-reply.json"), "utf8"),
      ) as unknown;
      expect(isReviewReply(replyArtifact)).toBe(true);
      expect(replyArtifact).toEqual({
        replies: [
          {
            threadId: "PRRT_ONLY",
            threadRevision: 1,
            body: "Wrong claim: invariant holds.",
            resolve: false,
          },
        ],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("local loop and round-task publish a commit without a fixed thread (generated file or summary finding) beside a rejected comment", async () => {
    const thread = {
      threadId: "PRRT_ONLY",
      threadRevision: 1,
      path: "a.txt",
      line: 1,
      comments: [{ author: "reviewer", body: "Wrong claim.", createdAtMs: 1 }],
    };

    // Case 3a: generated/formatting commit with no fixed thread through runLocalLoop.
    const generatedRun = await runReviewLoop(
      "drive-local-commit-no-thread-",
      [
        { threads: [thread] }, // round 1 decision
        { threads: [thread] }, // before push
        { threads: [thread] }, // before reply
      ],
      async (req) => {
        writeFileSync(join(req.workspace, "generated.txt"), "refreshed\n");
        gitIn(req.workspace, "add", "generated.txt");
        gitIn(req.workspace, "commit", "-q", "-m", "refresh generated file");
        writeDraft(req.outDir, [
          {
            threadId: thread.threadId,
            threadRevision: thread.threadRevision,
            body: "Wrong claim: invariant holds.",
            resolve: false,
            rejected: true,
          },
        ]);
        return {
          ok: true,
          summary: "Refreshed generated file and rejected PRRT_ONLY.",
          checksPassed: true,
        };
      },
    );
    try {
      expect(generatedRun.outcome.state).toBe("HITL_PARKED");
      expect(generatedRun.outcome.reason).toContain("PRRT_ONLY (rejected)");
      expect(
        generatedRun.forge.calls.filter((c) => c.startsWith("push")),
      ).toEqual(["push feature"]);
      expect(
        generatedRun.forge.calls.filter((c) => c.startsWith("reply")),
      ).toEqual(["reply PRRT_ONLY"]);
      expect(
        generatedRun.forge.calls.filter((c) => c.startsWith("resolve")),
      ).toEqual([]);
      const reply = generatedRun.outcome.rounds[0]?.reply;
      expect(reply?.kind).toBe("review.proposed");
      if (reply?.kind === "review.proposed") {
        expect(reply.payload.patchDigest).toMatch(/^sha256:/);
        expect(reply.payload.threadOutcomes).toEqual([
          { threadId: "PRRT_ONLY", threadRevision: 1, disposition: "rejected" },
        ]);
      }
    } finally {
      rmSync(generatedRun.root, { recursive: true, force: true });
    }

    // Case 3b: summary comment (isSummary: true) fixed in commit + inline thread rejected through runRoundTask.
    const summaryRoot = driveScratch("round-task-summary-reject-");
    try {
      const repo = conflictingRepo(summaryRoot);
      const snapshotRef = join(summaryRoot, "snapshot.json");
      const snapshotBytes = `${JSON.stringify({
        threads: [
          { threadId: "IC_SUMMARY", threadRevision: 1, isSummary: true },
          { threadId: "PRRT_ONLY", threadRevision: 1 },
        ],
      })}\n`;
      writeFileSync(snapshotRef, snapshotBytes);
      const startMs = 1_800_000_000_000;
      const result = await runRoundTask(
        {
          kind: "review.respond",
          v: 1,
          id: "order-summary-1",
          payload: {
            workId: "pull:github.com:12345:42",
            attempt: 1,
            authorityGeneration: 1,
            repo: "example/widgets",
            prNumber: 42,
            headSha: repo.head,
            threads: [],
            threadsInSnapshot: true,
            snapshot: {
              mode: "file-ref",
              snapshotDigest: sha256Digest(snapshotBytes),
              evidenceRevision: 1,
              snapshotRef,
            },
            execution: {
              workspaceRef: repo.dir,
              outputDir: "r1",
              procedure: "review.respond",
              model: "default",
              deadlineAtMs: startMs + 60_000,
            },
            publicationMode: "proposal-only",
          },
        },
        {
          agent: async (req) => {
            writeFileSync(join(req.workspace, "summary-fix.txt"), "fixed\n");
            gitIn(req.workspace, "add", "summary-fix.txt");
            gitIn(req.workspace, "commit", "-q", "-m", "fix summary finding");
            writeDraft(req.outDir, [
              {
                threadId: "IC_SUMMARY",
                threadRevision: 1,
                body: "Fixed the summary finding.",
                resolve: false,
              },
              {
                threadId: "PRRT_ONLY",
                threadRevision: 1,
                body: "Wrong claim: invariant holds.",
                resolve: false,
                rejected: true,
              },
            ]);
            return {
              ok: true,
              summary: "Fixed summary finding and rejected inline comment.",
              checksPassed: true,
            };
          },
          outputRoot: join(summaryRoot, "out"),
          nowMs: () => startMs,
        },
      );
      expect(result.exit).toBe(0);
      expect(result.reply?.kind).toBe("review.proposed");
      if (result.reply?.kind === "review.proposed") {
        expect(result.reply.payload.patchDigest).toMatch(/^sha256:/);
        expect(result.reply.payload.threadOutcomes).toEqual([
          {
            threadId: "IC_SUMMARY",
            threadRevision: 1,
            disposition: "deferred",
          },
          { threadId: "PRRT_ONLY", threadRevision: 1, disposition: "rejected" },
        ]);
      }
    } finally {
      rmSync(summaryRoot, { recursive: true, force: true });
    }
  });
});
