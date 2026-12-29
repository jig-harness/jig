// Scope: review comment answers end to end: agent draft `rejected: true`,
// disposition `rejected`, unchanged forge thread rule, `reviewAnswers` in
// `work.result`, all four old/new pairs, and a proposal stored before update.
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Grant } from "../../packages/dispatcher/src/host/hub.ts";
import {
  type HarnessRelease,
  type Order,
  startHarness,
} from "../../packages/dispatcher/src/host/harness.ts";
import type { Measured } from "../../packages/dispatcher/src/host/usage.ts";
import {
  digestOf,
  type Proposal,
  readRound,
} from "../../packages/dispatcher/src/publisher/proposal.ts";
import {
  hubResults,
  measuredResult,
  proposalResult,
} from "../../packages/dispatcher/src/publisher/results.ts";
import { proposalPayload } from "../../packages/harness/src/orders.ts";
import { orderPrompt } from "../../packages/harness/src/prompt.ts";
import { parseResult } from "../../packages/harness/src/result.ts";
import { replyProblem } from "../../packages/harness/src/review.ts";
import { runLocalLoop } from "../../packages/harness/src/skills/drive-pr/lib/local/loop.ts";
import { localRecords } from "../../packages/harness/src/skills/drive-pr/lib/local/records.ts";
import { commandAgent } from "../../packages/harness/src/skills/drive-pr/lib/round-tasks/agent.ts";
import {
  REPLIES_DRAFT,
  reviewProposal,
} from "../../packages/harness/src/skills/drive-pr/lib/round-tasks/review.ts";
import { resolveActor } from "../../packages/harness/src/skills/drive-pr/lib/state/actor.ts";
import type { WorkResultRequest } from "../../packages/protocol/src/contract/entry.ts";
import { HubRefusal } from "../../packages/protocol/src/enrollment-failure.ts";
import type {
  HostSigner,
  HubClient,
} from "../../packages/protocol/src/hub-client.ts";
import { isReviewReply } from "../../packages/protocol/src/worker-files.ts";
import {
  conflictingRepo,
  LOOP_OPTIONS,
  recordedForge,
  scratch as driveScratch,
  steppedClock,
} from "../drive-pr/__tests__/drive-local-fixtures.ts";
import { enrollmentScratch, openHub } from "./hub-enrollment-fixture.ts";
import {
  claimedWork,
  LEASE,
  repositories,
  WORK,
} from "./hub-work-result-fixture.ts";
import { publisherScratch } from "./publisher-fixture.ts";
import {
  openPull,
  patchFor,
  protecting,
  published,
  roundRequest,
} from "./publisher-rounds-fixture.ts";

type Payload = WorkResultRequest["payload"];

const MEASURED: Measured = {
  usage: {
    inputTokens: 40,
    outputTokens: 9,
    cachedInputTokens: 60,
    longCacheWriteTokens: 12,
    modelCalls: 3,
    turns: 2,
    tokenBreakdown: [
      {
        provider: "openai",
        model: "real-model",
        stage: "review.respond",
        inputTokens: 40,
        outputTokens: 9,
        cacheReadTokens: 60,
        startedAtMs: 1_000,
        endedAtMs: 2_000,
      },
    ],
  },
  runEvidence: {
    runId: "run:lease",
    stage: "review.respond",
    coverage: "complete",
    billingClass: "unknown",
    includesChildren: true,
  },
};

const sampleReviewOrder = (
  threads = [{ threadId: "t1", threadRevision: 1 }],
) => ({
  kind: "review.respond" as const,
  v: 1 as const,
  id: "order-1",
  payload: {
    workId: "pull:github.com:12345:41",
    attempt: 1,
    authorityGeneration: 1,
    repo: "sample/widgets",
    prNumber: 41,
    headSha: "a".repeat(40),
    threads,
    snapshot: {
      mode: "file-ref" as const,
      snapshotDigest: digestOf("{}"),
      evidenceRevision: 1,
      snapshotRef: "snapshot.json",
    },
    execution: {
      workspaceRef: "/tmp/ws",
      outputDir: "r1",
      procedure: "resolve-review-comments",
      model: "default",
      deadlineAtMs: 2_000_000_000_000,
    },
    publicationMode: "proposal-only" as const,
  },
});

describe("point 1: rejected draft, disposition, forge rule and agent instructions", () => {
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

      // Together with a commit claimed as a fix for that thread: refused.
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

  test("managed hand-in accepts rejected with a reply, refuses it without a reply, and publisher leaves rejected threads open", () => {
    const parsed = parseResult(
      JSON.stringify({
        schema: "jig-worker-result/v1",
        summary: "Rejected the wrong comment.",
        artifacts: [
          {
            artifactId: "r",
            kind: "review-reply",
            relativePath: "replies.json",
          },
        ],
        threadOutcomes: [
          { threadId: "t1", threadRevision: 1, disposition: "rejected" },
        ],
        summaryOutcomes: [],
      }),
      ["threadOutcomes", "summaryOutcomes"],
    );
    expect(parsed.ok).toBe(true);

    const targets = {
      threads: [{ threadId: "t1", threadRevision: 1 }],
      findings: [],
    };
    expect(
      replyProblem(
        targets,
        [{ threadId: "t1", threadRevision: 1, disposition: "rejected" }],
        [],
      ),
    ).toContain("rejected");
    expect(
      replyProblem(
        targets,
        [{ threadId: "t1", threadRevision: 1, disposition: "rejected" }],
        [{ threadId: "t1", threadRevision: 1, body: "   " }],
      ),
    ).toContain("rejected");
    expect(
      replyProblem(
        targets,
        [{ threadId: "t1", threadRevision: 1, disposition: "rejected" }],
        [{ threadId: "t1", threadRevision: 1, body: "Not a bug." }],
      ),
    ).toBeUndefined();

    // Publisher forge rule: rejected stays open even if resolve: true was set, and needs no patch.
    const dir = mkdtempSync(join(tmpdir(), "jig-pub-rejected-"));
    try {
      const repliesText = JSON.stringify({
        replies: [
          {
            threadId: "t1",
            threadRevision: 1,
            body: "The invariant holds already.",
            resolve: true,
          },
        ],
      });
      writeFileSync(join(dir, "replies.json"), repliesText);
      const claim = {
        workId: "pull:github.com:1:7",
        attempt: 1,
        leaseId: LEASE,
        evidenceRevision: 1,
        authorityGeneration: 1,
        repo: "sample/widgets",
        baseSha: "a".repeat(40),
      };
      const proposal = {
        workId: claim.workId,
        attempt: 1,
        evidenceRevision: 1,
        artifacts: [
          {
            artifactId: "r",
            kind: "review-reply",
            relativePath: "replies.json",
            digest: digestOf(repliesText),
            sizeBytes: Buffer.byteLength(repliesText),
          },
        ],
        threadOutcomes: [
          { threadId: "t1", threadRevision: 1, disposition: "rejected" },
        ],
        summary: "Rejected comment.",
      } as unknown as Proposal;
      const read = readRound(claim, proposal, dir);
      expect(read.patch).toBeUndefined();
      expect(read.replies).toHaveLength(1);
      expect(read.replies[0]?.resolve).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agent instructions explain when to use rejected (wrong comment only, not deferred)", async () => {
    const managedPrompt = orderPrompt(
      sampleReviewOrder() as unknown as Parameters<typeof orderPrompt>[0],
      {
        snapshot: "/s.json",
        outputDir: "/out",
        pluginRoot: "/plugin",
      },
    );
    expect(managedPrompt).toContain("rejected");
    expect(managedPrompt.toLowerCase()).toContain("wrong");
    expect(managedPrompt.toLowerCase()).toContain("later");

    let localPrompt = "";
    const runner = commandAgent(() => 1_000, {
      runner: async (argv) => {
        localPrompt = argv.at(-1) ?? "";
        return {
          code: 0,
          stdout: "",
          stderr: "",
          stderrTail: "",
          timedOut: false,
          bufferExceeded: false,
          spawnFailed: false,
        };
      },
    });
    const workspace = mkdtempSync(join(tmpdir(), "jig-local-prompt-"));
    try {
      await runner({
        kind: "review.respond",
        order: sampleReviewOrder(),
        workspace,
        outDir: join(workspace, "out"),
        snapshotPath: join(workspace, "snap.json"),
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
    expect(localPrompt).toContain("rejected");
    expect(localPrompt.toLowerCase()).toContain("wrong");
    expect(localPrompt.toLowerCase()).toContain("later");
  });
});

describe("point 2: reviewAnswers in machine work.result", () => {
  test("proposalResult maps all five review dispositions with only threadId and answer, omits on non-review work, caps at 200 and ignores malformed entries", () => {
    const claim = {
      workId: "pull:github.com:12345:41",
      attempt: 1,
      leaseId: LEASE,
      evidenceRevision: 1,
      authorityGeneration: 1,
      repo: "sample/widgets",
      baseSha: "a".repeat(40),
      round: { prNumber: 41, branch: "jig/issue-7" },
    };
    const prepared = {
      id: "a".repeat(24),
      preparedAtMs: 1_700_000_000_000,
    } as Parameters<typeof proposalResult>[1];
    const reviewProposalPayload = {
      workId: claim.workId,
      attempt: 1,
      evidenceRevision: 1,
      artifacts: [],
      usage: MEASURED.usage,
      threadOutcomes: [
        {
          threadId: "t-fixed",
          threadRevision: 1,
          disposition: "fixed",
          extra: "no",
        },
        { threadId: "t-replied", threadRevision: 1, disposition: "replied" },
        { threadId: "t-deferred", threadRevision: 1, disposition: "deferred" },
        { threadId: "t-human", threadRevision: 1, disposition: "needs-human" },
        { threadId: "t-rejected", threadRevision: 1, disposition: "rejected" },
        {
          threadId: "bad id with space",
          threadRevision: 1,
          disposition: "fixed",
        },
        {
          threadId: "t-unknown",
          threadRevision: 1,
          disposition: "unknown-word",
        },
      ],
      summary: "Answered all threads.",
    } as unknown as Proposal;

    const result = proposalResult(
      { claim, proposal: reviewProposalPayload, measured: MEASURED },
      prepared,
      false,
      undefined,
    ) as Payload & { reviewAnswers?: unknown };

    expect(result.reviewAnswers).toEqual([
      { threadId: "t-fixed", answer: "fixed" },
      { threadId: "t-replied", answer: "answered" },
      { threadId: "t-deferred", answer: "deferred" },
      { threadId: "t-human", answer: "person" },
      { threadId: "t-rejected", answer: "rejected" },
    ]);
    for (const item of result.reviewAnswers as Record<string, unknown>[]) {
      expect(Object.keys(item).sort()).toEqual(["answer", "threadId"]);
    }

    // Cap at 200 items without failing.
    const many = Array.from({ length: 215 }, (_, i) => ({
      threadId: `t-${i}`,
      threadRevision: 1,
      disposition: "replied",
    }));
    const capped = proposalResult(
      {
        claim,
        proposal: {
          ...reviewProposalPayload,
          threadOutcomes: many,
        } as unknown as Proposal,
        measured: MEASURED,
      },
      prepared,
      false,
      undefined,
    ) as Payload & { reviewAnswers?: unknown[] };
    expect(capped.reviewAnswers).toHaveLength(200);

    // Non-review round (CI/conflict) and pickup omit reviewAnswers.
    const ciProposal = {
      workId: claim.workId,
      attempt: 1,
      evidenceRevision: 1,
      expectedHeadSha: claim.baseSha,
      localChecksPassed: true,
      artifacts: [],
      usage: MEASURED.usage,
      summary: "CI fixed.",
    } as unknown as Proposal;
    const ciResult = proposalResult(
      { claim, proposal: ciProposal, measured: MEASURED },
      prepared,
      false,
      undefined,
    );
    expect(ciResult).not.toHaveProperty("reviewAnswers");

    const { round: _round, ...pickupClaim } = claim;
    const pickupResult = proposalResult(
      {
        claim: pickupClaim,
        proposal: reviewProposalPayload,
        measured: MEASURED,
      },
      prepared,
      false,
      undefined,
    );
    expect(pickupResult).not.toHaveProperty("reviewAnswers");
  });
});

describe("point 3: old beside new (all four pairs + stored on disk before update)", () => {
  test("pair 1 (new machine + old Hub): retries invalid-request without reviewAnswers under same key, also alongside unrelatedChecks, newer counts and place", async () => {
    const sent: Payload[] = [];
    const sendWith = (accepts: (payload: Payload) => boolean) =>
      hubResults(
        {
          signed: async (_path: string, { payload }: { payload: Payload }) => {
            sent.push(payload);
            if (!accepts(payload))
              throw new HubRefusal("invalid-request", "Unknown property");
            return {};
          },
        } as unknown as HubClient,
        () => ({}) as HostSigner,
      );

    const report = {
      ...measuredResult(
        {
          workId: WORK,
          attempt: 1,
          leaseId: LEASE,
          evidenceRevision: 1,
        } as Grant,
        MEASURED,
      ),
      resultKind: "proposal" as const,
      outcome: "proposed" as const,
      idempotencyKey: "proposal:test-review-1",
      reviewAnswers: [{ threadId: "t-1", answer: "rejected" as const }],
      unrelatedChecks: ["lint"],
      executionMeta: {
        procedure: "resolve-review-comments",
        place: "process",
        model: "m",
        exitCode: 0,
        durationMs: 1_000,
      },
    } as unknown as Payload;

    // Hub one release back rejects only reviewAnswers.
    await sendWith((p) => !("reviewAnswers" in p))(report);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.idempotencyKey).toBe(report.idempotencyKey);
    expect(sent[1]).not.toHaveProperty("reviewAnswers");
    expect(sent[1]).toHaveProperty("unrelatedChecks");
    expect(sent[1]?.usage?.modelCalls).toBe(3);
    expect(sent[1]?.executionMeta?.place).toBe("process");

    // Hub before unrelatedChecks, newer counts, and executionMeta.place.
    sent.length = 0;
    await sendWith(
      (p) =>
        !("reviewAnswers" in p) &&
        !("unrelatedChecks" in p) &&
        p.usage?.modelCalls === undefined &&
        p.usage?.longCacheWriteTokens === undefined &&
        p.executionMeta === undefined,
    )(report);
    expect(sent).toHaveLength(5);
    expect(new Set(sent.map((p) => p.idempotencyKey))).toEqual(
      new Set([report.idempotencyKey]),
    );
    expect(sent[1]).not.toHaveProperty("reviewAnswers");
    expect(sent[2]).not.toHaveProperty("unrelatedChecks");
    expect(sent[3]?.usage?.modelCalls).toBeUndefined();
    expect(sent[3]?.usage?.longCacheWriteTokens).toBeUndefined();
    expect(sent[3]?.executionMeta).toBeDefined();
    expect(sent[4]?.executionMeta).toBeUndefined();
  });

  test("pair 2 (old machine + new Hub) and new machine + new Hub both record proposals cleanly", async () => {
    using scratch = enrollmentScratch();
    await using hub = await openHub(scratch, "hub", { repositories });
    const { client, signer } = await claimedWork(hub, scratch);
    const toHub = hubResults(client, signer);
    const nowMs = scratch.clock.now();

    // Old machine: omits reviewAnswers.
    await toHub({
      idempotencyKey: "proposal:old-machine",
      workId: WORK,
      attempt: 1,
      leaseId: LEASE,
      resultKind: "proposal",
      outcome: "proposed",
      evidenceRevision: 1,
      summary: "Old machine review proposal.",
      completedAtMs: nowMs,
    });

    // New machine: includes reviewAnswers.
    await toHub({
      idempotencyKey: "proposal:new-machine",
      workId: WORK,
      attempt: 1,
      leaseId: LEASE,
      resultKind: "proposal",
      outcome: "proposed",
      evidenceRevision: 1,
      reviewAnswers: [
        { threadId: "PRRT_1", answer: "fixed" },
        { threadId: "PRRT_2", answer: "rejected" },
      ],
      summary: "New machine review proposal.",
      completedAtMs: nowMs,
    } as Payload);
  });

  test("pair 3 (new harness + older dispatcher): hands in replied when dispatcher does not advertise rejected, and rejected when it does", () => {
    const order = sampleReviewOrder([{ threadId: "t1", threadRevision: 1 }]);
    const targets = {
      threads: [{ threadId: "t1", threadRevision: 1 }],
      findings: [],
    };
    const proposal = {
      schema: "jig-worker-result/v1" as const,
      summary: "Rejected wrong comment.",
      artifacts: [
        {
          artifactId: "r",
          kind: "review-reply" as const,
          relativePath: "replies.json",
        },
      ],
      threadOutcomes: [
        { threadId: "t1", threadRevision: 1, disposition: "rejected" as const },
      ],
      summaryOutcomes: [],
    };
    const made = {
      refs: [
        {
          artifactId: "r",
          kind: "review-reply" as const,
          relativePath: "replies.json",
          digest: digestOf("{}"),
          sizeBytes: 2,
        },
      ],
      contents: [
        {
          kind: "review-reply" as const,
          value: {
            replies: [
              { threadId: "t1", threadRevision: 1, body: "Not a bug." },
            ],
          },
        },
      ],
    };

    const previous = process.env.JIG_REVIEW_REJECTED;
    try {
      delete process.env.JIG_REVIEW_REJECTED;
      const forOlder = proposalPayload(
        order as unknown as Parameters<typeof proposalPayload>[0],
        targets,
        proposal as unknown as Parameters<typeof proposalPayload>[2],
        made as unknown as Parameters<typeof proposalPayload>[3],
        MEASURED.usage,
      );
      expect(forOlder.ok).toBe(true);
      if (!forOlder.ok) throw new Error(forOlder.reason);
      expect(forOlder.value.threadOutcomes).toEqual([
        { threadId: "t1", threadRevision: 1, disposition: "replied" },
      ]);

      process.env.JIG_REVIEW_REJECTED = "1";
      const forNewer = proposalPayload(
        order as unknown as Parameters<typeof proposalPayload>[0],
        targets,
        proposal as unknown as Parameters<typeof proposalPayload>[2],
        made as unknown as Parameters<typeof proposalPayload>[3],
        MEASURED.usage,
      );
      expect(forNewer.ok).toBe(true);
      if (!forNewer.ok) throw new Error(forNewer.reason);
      expect(forNewer.value.threadOutcomes).toEqual([
        { threadId: "t1", threadRevision: 1, disposition: "rejected" },
      ]);
    } finally {
      if (previous === undefined) delete process.env.JIG_REVIEW_REJECTED;
      else process.env.JIG_REVIEW_REJECTED = previous;
    }
  });

  test("pair 4 (older harness + new dispatcher) and new dispatcher advertises rejected via startHarness", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-harness-pair-"));
    try {
      const digest = digestOf("stub");
      const program = join(dir, "stub-harness");
      // Older harness ignores JIG_REVIEW_REJECTED and returns today's disposition ("replied");
      // also records whether the new dispatcher advertised JIG_REVIEW_REJECTED=1.
      const seenEnv = join(dir, "seen-env.txt");
      writeFileSync(
        program,
        `#!${process.execPath}
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(seenEnv)}, process.env.JIG_REVIEW_REJECTED ?? "");
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  const lines = buf.split("\\n");
  buf = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.kind === "harness.handshake") {
      console.log(JSON.stringify({
        kind: "harness.handshake",
        v: 1,
        id: "hs-1",
        replyTo: msg.id,
        payload: {
          harnessDigest: ${JSON.stringify(digest)},
          protocolVersion: 1,
          supportedWorkflows: ["review.respond"],
          ready: true,
        },
      }));
    } else if (msg.kind === "review.respond") {
      console.log(JSON.stringify({
        kind: "review.proposed",
        v: 1,
        id: "rp-1",
        replyTo: msg.id,
        payload: {
          workId: msg.payload.workId,
          attempt: msg.payload.attempt,
          evidenceRevision: msg.payload.snapshot.evidenceRevision,
          threadOutcomes: msg.payload.threads.map((t) => ({
            ...t,
            disposition: "replied",
          })),
          artifacts: [{
            artifactId: "r",
            kind: "review-reply",
            relativePath: "replies.json",
            digest: ${JSON.stringify(digest)},
            sizeBytes: 2,
          }],
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            tokenBreakdown: [{
              provider: "openai",
              model: "m",
              inputTokens: 10,
              outputTokens: 5,
              startedAtMs: 1,
              endedAtMs: 2,
            }],
          },
          summary: "Old harness replied.",
        },
      }));
    }
  }
}
`,
      );
      chmodSync(program, 0o755);
      const release: HarnessRelease = {
        program,
        manifestDigest: digest,
        packageDigest: digest,
      };
      const session = await startHarness(release, dir);
      try {
        expect(await session.handshake("review.respond")).toBeUndefined();
        const order = sampleReviewOrder([
          { threadId: "t1", threadRevision: 1 },
        ]);
        const answer = await session.run(
          { kind: order.kind, payload: order.payload } as unknown as Order,
          async () => order.payload.snapshot,
        );
        expect(answer.kind).toBe("proposed");
        if (answer.kind !== "proposed") throw new Error("expected proposed");
        expect(
          "threadOutcomes" in answer.proposal && answer.proposal.threadOutcomes,
        ).toEqual([
          { threadId: "t1", threadRevision: 1, disposition: "replied" },
        ]);
      } finally {
        await session.end();
      }
      expect(readFileSync(seenEnv, "utf8")).toBe("1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a review proposal stored on disk before the update is resumed and sent with reviewAnswers after it", async () => {
    await using host = publisherScratch();
    const request = roundRequest(host, {
      ...openPull(host, protecting("")),
      patch: patchFor(host, "README.md", "stored before update\n"),
      reply: true,
    });
    // Simulate a pre-update process that kept the proposal on disk and died before reporting.
    await expect(
      host
        .start({
          report: async () => {
            throw new Error("process stopped before update");
          },
        })
        .publish(request),
    ).rejects.toThrow("process stopped before update");

    const next = host.start();
    const { proposal: _p, files: _f, ...claimOnly } = request;
    expect(next.canResume(claimOnly, [])).toBe(true);
    expect(
      await next.resume(
        claimOnly,
        () => [],
        async () => undefined,
      ),
    ).toMatchObject(published);

    const proposalReport = host.reports.find(
      (r) => r.resultKind === "proposal",
    ) as (Payload & { reviewAnswers?: unknown }) | undefined;
    expect(proposalReport?.reviewAnswers).toEqual([
      { threadId: "thread-1", answer: "fixed" },
    ]);

    // Also when the pre-update dispatcher had already sent the proposal without
    // reviewAnswers and the Hub answers key-reused to the updated payload.
    const toHub = hubResults(
      {
        signed: async () => {
          throw new HubRefusal(
            "key-reused",
            "Payload differs for idempotencyKey",
          );
        },
      } as unknown as HubClient,
      () => ({}) as HostSigner,
    );
    await expect(toHub(proposalReport as Payload)).resolves.toBeUndefined();
  });
});
