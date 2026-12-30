// How a level-1 round meets its workspace and the person's directives: the
// base is fetched before a conflict round, a failed procedure's commits are
// dropped rather than proposed, review threads left to a person park the
// run, and a mailbox hold-push refuses the push.
import { describe, expect, test } from "bun:test";
import { expectSpawnExitNot } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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

describe("refused proposal checkout note", () => {
  const reviewOrderFor = (
    root: string,
    repo: FixtureRepo,
    startMs = 1_800_000_000_000,
  ) => {
    const snapshotRef = join(root, "snapshot.json");
    const bytes = "{}";
    writeFileSync(snapshotRef, bytes);
    return {
      kind: "review.respond" as const,
      v: 1 as const,
      id: "local-example.widgets-42-r1-o1",
      payload: {
        workId: "local-example.widgets-42-r1",
        attempt: 1,
        authorityGeneration: 1,
        repo: "example/widgets",
        prNumber: 42,
        headSha: repo.head,
        threads: [
          { threadId: thread.threadId, threadRevision: thread.threadRevision },
        ],
        snapshot: {
          mode: "file-ref" as const,
          snapshotDigest: sha256Digest(bytes),
          evidenceRevision: 1,
          snapshotRef,
        },
        execution: {
          workspaceRef: repo.dir,
          outputDir: "r1",
          procedure: "review.respond",
          model: LOOP_OPTIONS.model,
          deadlineAtMs: startMs + 60_000,
        },
        publicationMode: "proposal-only" as const,
      },
    };
  };

  test("after a refused proposal with a commit, the checkout and files stay untouched and the refusal tells a person how to inspect it and resume", async () => {
    const root = scratch("drive-local-refused-note-");
    try {
      const repo = conflictingRepo(root);
      writeFileSync(join(repo.dir, "recreated.local"), "TRACKED ORIGINAL\n");
      gitIn(repo.dir, "add", "-f", "recreated.local");
      gitIn(repo.dir, "commit", "-q", "-m", "track recreated.local");
      repo.head = gitIn(repo.dir, "rev-parse", "HEAD");
      writeFileSync(
        join(repo.dir, ".git", "info", "exclude"),
        ".env.local\nrecreated.local\n",
      );
      writeFileSync(join(repo.dir, ".env.local"), "KEEP=1\n");

      const logs: string[] = [];
      let refusedSha = "";
      const forge = recordedForge(repo, [{ threads: [thread] }]);
      const clock = steppedClock();
      const first = await runLocalLoop(
        {
          ...LOOP_OPTIONS,
          workspace: repo.dir,
          outputRoot: join(root, "out-1"),
        },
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
              writeFileSync(join(req.workspace, "fix.txt"), "refused fix\n");
              gitIn(req.workspace, "rm", "-q", "recreated.local");
              gitIn(req.workspace, "add", "fix.txt");
              gitIn(
                req.workspace,
                "commit",
                "-q",
                "-m",
                "good commit with bad replies",
              );
              refusedSha = gitIn(req.workspace, "rev-parse", "HEAD");
              writeFileSync(
                join(req.workspace, "recreated.local"),
                "PERSON IGNORED\n",
              );
              writeFileSync(
                join(req.outDir, REPLIES_DRAFT),
                JSON.stringify({
                  replies: [
                    {
                      threadId: thread.threadId,
                      threadRevision: thread.threadRevision,
                      body: "   ",
                      resolve: false,
                      rejected: true,
                    },
                  ],
                }),
              );
              return {
                ok: true,
                summary: "Committed fix.",
                checksPassed: true,
              };
            },
            nowMs: clock.nowMs,
          },
          clock,
          log: (line) => logs.push(line),
        },
      );

      const expectedNote = `commit ${refusedSha} stays in this checkout (git show ${refusedSha}); the next start needs a clean checkout at the pull request's head ${repo.head}; first save your work here, also ignored files, as changing commits can overwrite them`;
      expect(first.state).toBe("HITL_PARKED");
      expect(first.reason).toContain(expectedNote);
      expect(first.reason).not.toMatch(/git (?:reset|checkout|switch)\b/);
      expect(logs.some((line) => line.includes(expectedNote))).toBe(true);
      expect(forge.ledgers.some((body) => body.includes(expectedNote))).toBe(
        true,
      );
      expect(forge.calls).toEqual(["read"]);

      // Nothing was reset, cleaned, or written to git refs.
      expect(gitIn(repo.dir, "rev-parse", "HEAD")).toBe(refusedSha);
      expect(gitIn(repo.dir, "for-each-ref", "refs/jig")).toBe("");
      expect(readFileSync(join(repo.dir, ".env.local"), "utf8")).toBe(
        "KEEP=1\n",
      );
      expect(readFileSync(join(repo.dir, "recreated.local"), "utf8")).toBe(
        "PERSON IGNORED\n",
      );
      // Even with a same-prefix tag pointing at repo.head, git show <full id> inspects the refused commit.
      gitIn(repo.dir, "tag", refusedSha.slice(0, 12), repo.head);
      expect(gitIn(repo.dir, "show", `${refusedSha}:fix.txt`)).toBe(
        "refused fix",
      );

      // After saving files and returning to a clean checkout at the pull request head, a new start runs.
      gitIn(repo.dir, "reset", "--hard", "-q", repo.head);
      const afterReply = {
        ...thread,
        threadRevision: 2,
        comments: [
          ...thread.comments,
          {
            author: "author",
            body: "Done in the latest commit.",
            createdAtMs: 2,
          },
        ],
      };
      const ran: string[] = [];
      const second = await loopOn(
        root,
        repo,
        [
          { threads: [thread] },
          { threads: [thread] },
          { threads: [thread] },
          { threads: [afterReply] },
          { threads: [] },
        ],
        committingAgent(ran),
      );
      expect(second.outcome.state).toBe("CONVERGED");
      expect(ran).toEqual(["review.respond"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rewritten history names the staying commit without modifying git; a refusal with no new commit adds no commit note", async () => {
    const startMs = 1_800_000_000_000;

    // Rewritten history below headSha: names the staying amended commit, creates no ref, does not reset.
    const amendRoot = scratch("drive-local-refused-amend-");
    try {
      const repo = conflictingRepo(amendRoot);
      const order = reviewOrderFor(amendRoot, repo, startMs);
      let amendedSha = "";
      const refused = await runRoundTask(order, {
        agent: async (req) => {
          gitIn(
            req.workspace,
            "commit",
            "-q",
            "--amend",
            "-m",
            "rewritten head",
          );
          amendedSha = gitIn(req.workspace, "rev-parse", "HEAD");
          return { ok: true, summary: "Done.", checksPassed: true };
        },
        outputRoot: join(amendRoot, "out"),
        nowMs: () => startMs,
      });
      expect(refused.exit).toBe(1);
      expect(refused.reply?.kind).toBe("worker.refused");
      const reason =
        refused.reply?.kind === "worker.refused"
          ? refused.reply.payload.reason
          : "";
      const expectedAmendNote = `commit ${amendedSha} stays in this checkout (git show ${amendedSha}); the next start needs a clean checkout at the pull request's head ${repo.head}; first save your work here, also ignored files, as changing commits can overwrite them`;
      expect(reason).toContain(expectedAmendNote);
      expect(reason).not.toMatch(/git (?:reset|checkout|switch)\b/);
      expect(reason.length).toBeLessThanOrEqual(512);
      expect(gitIn(repo.dir, "rev-parse", "HEAD")).toBe(amendedSha);
      expect(gitIn(repo.dir, "for-each-ref", "refs/jig")).toBe("");
    } finally {
      rmSync(amendRoot, { recursive: true, force: true });
    }

    // No new commit (HEAD === headSha): refusal does not claim a commit stayed.
    const emptyRoot = scratch("drive-local-refused-nocommit-");
    try {
      const repo = conflictingRepo(emptyRoot);
      const order = reviewOrderFor(emptyRoot, repo, startMs);
      const refused = await runRoundTask(order, {
        agent: async () => ({
          ok: true,
          summary: "Nothing.",
          checksPassed: true,
        }),
        outputRoot: join(emptyRoot, "out"),
        nowMs: () => startMs,
      });
      expect(refused.exit).toBe(1);
      expect(refused.reply?.kind).toBe("worker.refused");
      const reason =
        refused.reply?.kind === "worker.refused"
          ? refused.reply.payload.reason
          : "";
      expect(reason).toBe("the procedure proposed nothing");
      expect(gitIn(repo.dir, "rev-parse", "HEAD")).toBe(repo.head);
      expect(gitIn(repo.dir, "for-each-ref", "refs/jig")).toBe("");
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true });
    }
  });
});
