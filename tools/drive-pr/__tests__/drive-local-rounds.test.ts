// How a level-1 round meets its workspace and the person's directives: the
// base is fetched before a conflict round, a failed procedure's commits are
// dropped rather than proposed, review threads left to a person park the
// run, and a mailbox hold-push refuses the push.
import { describe, expect, test } from "bun:test";
import { expectSpawnExitNot } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runLocalLoop } from "../../../packages/harness/src/skills/drive-pr/lib/local/loop.ts";
import { claudeCommand } from "../../../packages/harness/src/skills/drive-pr/lib/round-tasks/agent.ts";
import { localRecords } from "../../../packages/harness/src/skills/drive-pr/lib/local/records.ts";
import { runRoundTask } from "../../../packages/harness/src/skills/drive-pr/lib/round-tasks/run.ts";
import { REPLIES_DRAFT } from "../../../packages/harness/src/skills/drive-pr/lib/round-tasks/review.ts";
import { sha256Digest } from "../../../packages/harness/src/skills/drive-pr/lib/round-tasks/workspace.ts";
import type { AgentRunner } from "../../../packages/harness/src/skills/drive-pr/lib/round-tasks/run.ts";
import { resolveActor } from "../../../packages/harness/src/skills/drive-pr/lib/state/actor.ts";
import { appendDirective } from "../../../packages/harness/src/skills/drive-pr/lib/state/mailbox.ts";
import {
  committingAgent,
  configureFixtureIdentity,
  conflictingRepo,
  type FixtureRepo,
  gitIn,
  LOOP_OPTIONS,
  type RecordedRead,
  recordedForge,
  scratch,
  steppedClock,
} from "./drive-local-fixtures.ts";

const thread = {
  threadId: "PRRT_thread1",
  threadRevision: 1,
  path: "a.txt",
  line: 1,
  comments: [{ author: "reviewer", body: "Why?", createdAtMs: 1 }],
};

async function loopOn(
  root: string,
  repo: FixtureRepo,
  reads: RecordedRead[],
  agent: AgentRunner,
) {
  const forge = recordedForge(repo, reads);
  const clock = steppedClock();
  const mailboxDir = join(root, "mailbox");
  const outcome = await runLocalLoop(
    { ...LOOP_OPTIONS, workspace: repo.dir, outputRoot: join(root, "out") },
    {
      forge,
      records: localRecords({
        stateDir: join(root, "state", "clone"),
        pr: LOOP_OPTIONS.pr,
        actor: await resolveActor(),
        worktree: repo.dir,
        mailboxDir,
      }),
      task: { agent, nowMs: clock.nowMs },
      clock,
      log: () => undefined,
    },
  );
  return { outcome, forge, mailboxDir };
}

/** A workspace cloned from a remote holding only the feature branch; the base commit is on the remote alone. */
function remoteOnlyBase(root: string): FixtureRepo {
  const origin = conflictingRepo(root);
  const bare = join(root, "remote.git");
  gitIn(root, "clone", "-q", "--bare", origin.dir, bare);
  const ws = join(root, "ws");
  gitIn(
    root,
    "clone",
    "-q",
    "--no-local",
    "--single-branch",
    "-b",
    "feature",
    bare,
    ws,
  );
  configureFixtureIdentity(ws);
  return { dir: ws, base: origin.base, head: origin.head };
}

describe("drive-local rounds", () => {
  test("a conflict round fetches a base the workspace does not hold, then resolves it", async () => {
    const root = scratch("drive-local-fetch-");
    const repo = remoteOnlyBase(root);
    expectSpawnExitNot(
      Bun.spawnSync(["git", "cat-file", "-e", `${repo.base}^{commit}`], {
        cwd: repo.dir,
      }),
      0,
      "the workspace holds no base commit before the round",
    );
    const ran: string[] = [];
    const { outcome } = await loopOn(
      root,
      repo,
      [{ mergeable: "CONFLICTING", baseBranch: "main" }, {}, {}],
      committingAgent(ran),
    );
    expect(outcome.state).toBe("CONVERGED");
    expect(ran).toEqual(["conflict.resolve"]);
    gitIn(repo.dir, "merge-base", "--is-ancestor", repo.base, "HEAD");
  });

  test("a base still missing after the fetch parks with the refusal's reason", async () => {
    const root = scratch("drive-local-nobase-");
    const repo = remoteOnlyBase(root);
    const { outcome } = await loopOn(
      root,
      repo,
      // The forge did not name a base branch to fetch.
      [{ mergeable: "CONFLICTING" }, { mergeable: "CONFLICTING" }],
      committingAgent([]),
    );
    expect(outcome.state).toBe("HITL_PARKED");
    expect(outcome.reason).toStartWith("stale-revision: ");
    expect(outcome.reason).toContain(repo.base);
  });

  test("a review round that leaves a thread deferred parks instead of answering it again", async () => {
    const root = scratch("drive-local-deferred-");
    const repo = conflictingRepo(root);
    const deferring: AgentRunner = async (req) => {
      const threads =
        req.order.kind === "review.respond" ? req.order.payload.threads : [];
      writeFileSync(
        join(req.outDir, REPLIES_DRAFT),
        JSON.stringify({
          replies: threads.map((t) => ({
            ...t,
            body: "A person should decide.",
            resolve: false,
          })),
        }),
      );
      return { ok: true, summary: "deferred", checksPassed: false };
    };
    const { outcome, forge } = await loopOn(
      root,
      repo,
      [
        { threads: [thread] },
        { threads: [thread] },
        { threads: [{ ...thread, threadRevision: 2 }] },
      ],
      deferring,
    );
    expect(outcome.state).toBe("HITL_PARKED");
    expect(outcome.reason).toContain("PRRT_thread1 (deferred)");
    expect(forge.calls.filter((c) => c.startsWith("reply"))).toEqual([
      "reply PRRT_thread1",
    ]);
    expect(forge.remaining()).toBe(1);
  });

  test("a mailbox hold-push refuses the round's push", async () => {
    const root = scratch("drive-local-hold-");
    const repo = conflictingRepo(root);
    const mailboxDir = join(root, "mailbox");
    await appendDirective(
      mailboxDir,
      String(LOOP_OPTIONS.pr),
      "fixture",
      "hold-push",
      {},
    );
    const { outcome, forge } = await loopOn(
      root,
      repo,
      [{ mergeable: "CONFLICTING" }, {}],
      committingAgent([]),
    );
    expect(outcome.state).toBe("INDETERMINATE");
    expect(outcome.reason).toContain("hold-push");
    expect(forge.calls.some((c) => c.startsWith("push"))).toBe(false);
  });
});

describe("round-task failed procedure", () => {
  test("a failed agent's commits are dropped and the order refused with its exit and stderr", async () => {
    const root = scratch("round-tasks-failed-");
    const repo = conflictingRepo(root);
    const snapshotRef = join(root, "snapshot.json");
    const bytes = "{}";
    writeFileSync(snapshotRef, bytes);
    const startMs = 1_800_000_000_000;
    const order = {
      kind: "ci.repair",
      v: 1,
      id: "local-example.widgets-42-r1-o1",
      payload: {
        workId: "local-example.widgets-42-r1",
        attempt: 1,
        authorityGeneration: 1,
        repo: "example/widgets",
        prNumber: 42,
        branch: "feature",
        headSha: repo.head,
        failedChecks: ["unit tests"],
        snapshot: {
          mode: "file-ref",
          snapshotDigest: sha256Digest(bytes),
          evidenceRevision: 1,
          snapshotRef,
        },
        execution: {
          workspaceRef: repo.dir,
          outputDir: "r1",
          procedure: "ci.repair",
          model: LOOP_OPTIONS.model,
          deadlineAtMs: startMs + 60_000,
        },
        publicationMode: "proposal-only",
      },
    };
    const committing = committingAgent([]);
    const leftover = join(repo.dir, "leftover.txt");
    // A nested repository survives a single-force `git clean`; a link out of
    // the workspace must go without what it points at.
    const nested = join(repo.dir, "vendor", "nested");
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "outside the workspace\n");
    const failing: AgentRunner = async (req) => {
      const done = await committing(req);
      writeFileSync(leftover, "left behind\n");
      mkdirSync(nested, { recursive: true });
      gitIn(nested, "init", "-q");
      writeFileSync(join(nested, "file.txt"), "nested\n");
      symlinkSync(outside, join(repo.dir, "outside-link"));
      return {
        ...done,
        ok: false,
        exitCode: 3,
        stderrTail: "the agent crashed",
      };
    };
    const result = await runRoundTask(order, {
      agent: failing,
      outputRoot: join(root, "out"),
      nowMs: () => startMs,
    });
    expect(result.exit).toBe(1);
    expect(result.reply?.kind).toBe("worker.refused");
    const reason =
      result.reply?.kind === "worker.refused"
        ? result.reply.payload.reason
        : "";
    expect(reason).toContain("exit 3");
    expect(reason).toContain("the agent crashed");
    expect(gitIn(repo.dir, "rev-parse", "HEAD")).toBe(repo.head);
    expect(existsSync(leftover)).toBe(false);
    expect(existsSync(join(repo.dir, "vendor"))).toBe(false);
    expect(existsSync(join(repo.dir, "outside-link"))).toBe(false);
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);

    // The next round starts on a clean workspace rather than refusing it dirty.
    const retried = await runRoundTask(order, {
      agent: failing,
      outputRoot: join(root, "out-retry"),
      nowMs: () => startMs,
    });
    expect(
      retried.reply?.kind === "worker.refused"
        ? retried.reply.payload.code
        : "",
    ).toBe("proposal-mismatch");

    // Past the deadline, the same run is refused as deadline-passed.
    const late = await runRoundTask(order, {
      agent: committing,
      outputRoot: join(root, "out-late"),
      nowMs: (() => {
        let calls = 0;
        return () => (calls++ < 2 ? startMs : startMs + 120_000);
      })(),
    });
    const code =
      late.reply?.kind === "worker.refused" ? late.reply.payload.code : "";
    expect(code).toBe("deadline-passed");
    expect(gitIn(repo.dir, "rev-parse", "HEAD")).toBe(repo.head);
  });
});

describe("round-task agent command", () => {
  test("the default command adds no permission mode; pass args go before -p", () => {
    expect(claudeCommand([])).toEqual([
      "claude",
      "-p",
      "--output-format",
      "json",
    ]);
    expect(claudeCommand(["--permission-mode", "acceptEdits"])).toEqual([
      "claude",
      "--permission-mode",
      "acceptEdits",
      "-p",
      "--output-format",
      "json",
    ]);
  });
});
