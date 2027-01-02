// How a level-1 round meets its workspace and the person's directives: the
// base is fetched before a conflict round, a failed procedure's commits are
// dropped rather than proposed, review threads left to a person park the
// run, and a mailbox hold-push refuses the push.
import { describe, expect, test } from "bun:test";
import { isWorkerRefusedReply } from "@jig/protocol/contract";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import type { ReviewThread } from "../../../packages/harness/src/skills/drive-pr/lib/local/forge.ts";
import { runLocalLoop } from "../../../packages/harness/src/skills/drive-pr/lib/local/loop.ts";
import { claudeCommand } from "../../../packages/harness/src/skills/drive-pr/lib/round-tasks/agent.ts";
import { localRecords } from "../../../packages/harness/src/skills/drive-pr/lib/local/records.ts";
import { REFUSAL_REASON_MAX } from "../../../packages/harness/src/skills/drive-pr/lib/round-tasks/reply.ts";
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

/** Read a P2 finding whose P1 text another login edited, through the actual forge adapter. */
async function editedThread(root: string, cwd: string): Promise<ReviewThread> {
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFakeProgram(
    join(bin, "gh"),
    `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] === "repo") console.log("example-org/example-repo");
else if (args[0] === "pr") console.log(JSON.stringify({
  state: "OPEN", headRefOid: "head", baseRefOid: "base", headRefName: "feature",
  mergeable: "MERGEABLE", statusCheckRollup: [],
}));
else if (args[0] === "api" && args[1] === "graphql") {
  const edit = args.some((a) => a.includes("lastEditedAt"));
  const node = {
    author: { login: "chatgpt-codex-connector[bot]", ...(edit && { __typename: "Bot" }) },
    body: "**<sub><sub>![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub> The token is never checked**",
    createdAt: "2026-01-01T00:00:00Z",
    ...(edit && { lastEditedAt: "2026-01-02T00:00:00Z", editor: { login: "driver" } }),
  };
  console.log(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: {
    pageInfo: { hasNextPage: false },
    nodes: [{ id: "PRRT_thread1", isResolved: false, comments: { totalCount: 1, nodes: [node] } }],
  } } } } }));
} else process.exit(1);
`,
  );
  const forge = new URL(
    "../../../packages/harness/src/skills/drive-pr/lib/local/gh-forge.ts",
    import.meta.url,
  );
  const proc = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import { ghForge } from ${JSON.stringify(forge.href)};
    const result = await (await ghForge()).read(12);
    if (!result.ok) throw new Error(result.reason);
    console.log(JSON.stringify(result.view.threads[0]));
  `,
    ],
    {
      cwd,
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      },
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
  return JSON.parse(stdout);
}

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

  for (const { body, rejected, edited } of [
    {
      body: "**rejected** — the caller checks the token first.",
      rejected: false,
    },
    { body: "The caller checks the token first.", rejected: true },
    {
      body: "**rejected** — the caller checks the token first.",
      rejected: false,
      edited: true,
    },
  ])
    test(`leaves a severe decline for a person before posting a reply (rejected flag ${rejected}, foreign edit ${edited ?? false})`, async () => {
      const root = scratch("drive-local-high-decline-");
      const repo = conflictingRepo(root);
      const high = edited
        ? await editedThread(root, repo.dir)
        : {
            ...thread,
            comments: [
              {
                author: "chatgpt-codex-connector[bot]",
                body: "**<sub><sub>![P1 Badge](https://img.shields.io/badge/P1-orange?style=flat)</sub></sub> The token is never checked**",
                createdAtMs: 1,
                severity: "high" as const,
                lastEditedAt: null,
                editor: null,
              },
            ],
          };
      const agent: AgentRunner = async (req) => {
        writeFileSync(
          join(req.outDir, REPLIES_DRAFT),
          JSON.stringify({
            replies: [
              {
                threadId: high.threadId,
                threadRevision: 1,
                body,
                resolve: true,
                rejected,
              },
            ],
          }),
        );
        return { ok: true, summary: "declined", checksPassed: true };
      };
      const after = {
        ...high,
        threadRevision: 2,
        comments: [
          ...high.comments,
          { author: "driver", body, createdAtMs: 2 },
        ],
      };
      const { outcome, forge } = await loopOn(
        root,
        repo,
        [
          { threads: [high] },
          { threads: [high] },
          { threads: [after] },
          {},
          {},
        ],
        agent,
      );
      expect(
        forge.calls.filter((call) => /^(reply|resolve) /.test(call)),
      ).toEqual([]);
      expect(outcome.state).toBe("HITL_PARKED");
      expect(outcome.reason).toContain("severe finding");
    });

  test("a severe decline left open is posted, one that would resolve is not, and the round's other replies go out", async () => {
    const root = scratch("drive-local-mixed-decline-");
    const repo = conflictingRepo(root);
    const finding = (
      threadId: string,
      severity: "high" | "medium",
      resolve: boolean,
    ) => ({
      found: {
        threadId,
        threadRevision: 1,
        comments: [
          { author: "reviewer", body: "Wrong?", createdAtMs: 1, severity },
        ],
      },
      resolve,
    });
    const round = [
      finding("PRRT_closes", "high", true),
      finding("PRRT_open", "high", false),
      finding("PRRT_medium", "medium", true),
    ];
    const body = "**rejected** — the caller checks the token first.";
    const agent: AgentRunner = async (req) => {
      const replies = round.map(({ found, resolve }) => ({
        threadId: found.threadId,
        threadRevision: 1,
        body,
        resolve,
        rejected: true,
      }));
      writeFileSync(
        join(req.outDir, REPLIES_DRAFT),
        JSON.stringify({ replies }),
      );
      return { ok: true, summary: "declined", checksPassed: true };
    };
    const threads = round.map(({ found }) => found);
    const answered = threads.map((t) =>
      t.threadId === "PRRT_medium"
        ? {
            ...t,
            threadRevision: 2,
            comments: [
              ...t.comments,
              { author: "driver", body, createdAtMs: 2 },
            ],
          }
        : t,
    );
    const { outcome, forge } = await loopOn(
      root,
      repo,
      [
        { threads },
        { threads },
        { threads },
        { threads },
        { threads: answered },
      ],
      agent,
    );
    expect(forge.calls.filter((c) => /^(reply|resolve) /.test(c))).toEqual([
      "reply PRRT_open",
      "reply PRRT_medium",
      "resolve PRRT_medium",
    ]);
    expect(outcome.state).toBe("HITL_PARKED");
    expect(outcome.reason).toContain("PRRT_closes (a severe finding");
    expect(outcome.reason).toContain("PRRT_open (rejected)");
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

  test("long and multi-byte refusal reasons cut the original reason first so the staying-commit note always arrives whole", async () => {
    const startMs = 1_800_000_000_000;
    const expectedNoteFor = (refusedSha: string, headSha: string) =>
      `commit ${refusedSha} stays in this checkout (git show ${refusedSha}); the next start needs a clean checkout at the pull request's head ${headSha}; first save your work here, also ignored files, as changing commits can overwrite them`;

    const runStray = async (strayId: string, makeCommit = true) => {
      const root = scratch("drive-local-refused-long-");
      try {
        const repo = conflictingRepo(root);
        const order = reviewOrderFor(root, repo, startMs);
        let refusedSha = "";
        const refused = await runRoundTask(order, {
          agent: async (req) => {
            if (makeCommit) {
              writeFileSync(join(req.workspace, "fix.txt"), "staying fix\n");
              gitIn(req.workspace, "add", "fix.txt");
              gitIn(req.workspace, "commit", "-q", "-m", "staying commit");
              refusedSha = gitIn(req.workspace, "rev-parse", "HEAD");
            }
            writeFileSync(
              join(req.outDir, REPLIES_DRAFT),
              JSON.stringify({
                replies: [
                  {
                    threadId: strayId,
                    threadRevision: 1,
                    body: "stray",
                    resolve: false,
                  },
                ],
              }),
            );
            return { ok: true, summary: "Committed.", checksPassed: true };
          },
          outputRoot: join(root, "out"),
          nowMs: () => startMs,
        });
        expect(refused.exit).toBe(1);
        expect(refused.reply?.kind).toBe("worker.refused");
        expect(isWorkerRefusedReply(refused.reply)).toBe(true);
        const reason =
          refused.reply?.kind === "worker.refused"
            ? refused.reply.payload.reason
            : "";
        return {
          reason,
          expectedNote: expectedNoteFor(refusedSha, repo.head),
          refusedSha,
        };
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };

    // Exact protocol limit (194 original + 2 separator + 316 note = 512 code points): uncut.
    const exactId = "t".repeat(134);
    const exact = await runStray(exactId);
    expect(Array.from(exact.reason).length).toBe(REFUSAL_REASON_MAX);
    expect(exact.reason).toBe(
      `a reply names thread ${exactId} at a revision the order did not assign; ${exact.expectedNote}`,
    );
    expect(exact.reason).not.toContain("…");

    // 1 code point past the exact limit: original reason is cut and marked with …, note stays whole.
    const oneOver = await runStray("t".repeat(135));
    expect(Array.from(oneOver.reason).length).toBe(REFUSAL_REASON_MAX);
    expect(oneOver.reason.endsWith(`; ${oneOver.expectedNote}`)).toBe(true);
    expect(oneOver.reason).toContain(`…; commit ${oneOver.refusedSha}`);

    // 400-character and 512-character stray thread IDs: original reason is cut, note stays whole.
    for (const strayId of ["x".repeat(400), "z".repeat(512)]) {
      const longCase = await runStray(strayId);
      expect(Array.from(longCase.reason).length).toBe(REFUSAL_REASON_MAX);
      expect(longCase.reason.startsWith("a reply names thread ")).toBe(true);
      expect(longCase.reason.endsWith(`; ${longCase.expectedNote}`)).toBe(true);
      expect(longCase.reason).toContain(`…; commit ${longCase.refusedSha}`);
      expect(longCase.reason).not.toContain("……");
    }

    // Multi-byte UTF-8 characters counted as the protocol counts (Unicode code points):
    // 4-byte astral characters at the exact 512 code-point limit (>512 UTF-16 units and UTF-8 bytes) stay uncut.
    const exactAstralId = "😀".repeat(134);
    const exactAstral = await runStray(exactAstralId);
    expect(Array.from(exactAstral.reason).length).toBe(REFUSAL_REASON_MAX);
    expect(exactAstral.reason.length).toBeGreaterThan(REFUSAL_REASON_MAX);
    expect(Buffer.byteLength(exactAstral.reason, "utf8")).toBeGreaterThan(
      REFUSAL_REASON_MAX,
    );
    expect(exactAstral.reason.isWellFormed()).toBe(true);
    expect(exactAstral.reason).toBe(
      `a reply names thread ${exactAstralId} at a revision the order did not assign; ${exactAstral.expectedNote}`,
    );
    expect(exactAstral.reason).not.toContain("…");

    // 4-byte astral and 2/3-byte BMP stray IDs over the limit stay well-formed and keep the whole note.
    for (const strayId of [
      "😀".repeat(400),
      `${"é".repeat(200)}${"漢".repeat(200)}`,
    ]) {
      const multi = await runStray(strayId);
      expect(Array.from(multi.reason).length).toBe(REFUSAL_REASON_MAX);
      expect(Buffer.byteLength(multi.reason, "utf8")).toBeGreaterThan(
        REFUSAL_REASON_MAX,
      );
      expect(multi.reason.isWellFormed()).toBe(true);
      expect(multi.reason.endsWith(`; ${multi.expectedNote}`)).toBe(true);
      expect(multi.reason).toContain(`…; commit ${multi.refusedSha}`);
    }

    // Even without a commit, refuse() cuts >512 astral code points cleanly without splitting a surrogate pair.
    const noCommitAstral = await runStray("😀".repeat(512), false);
    expect(Array.from(noCommitAstral.reason).length).toBe(REFUSAL_REASON_MAX);
    expect(noCommitAstral.reason.length).toBeGreaterThan(REFUSAL_REASON_MAX);
    expect(noCommitAstral.reason.isWellFormed()).toBe(true);
    expect(noCommitAstral.reason.endsWith("…")).toBe(true);

    // Real local loop with a 512-character stray thread ID keeps the whole note in reason, log, and ledger.
    const loopRoot = scratch("drive-local-refused-512-loop-");
    try {
      const repo = conflictingRepo(loopRoot);
      const logs: string[] = [];
      let refusedSha = "";
      const forge = recordedForge(repo, [{ threads: [thread] }]);
      const clock = steppedClock();
      const first = await runLocalLoop(
        {
          ...LOOP_OPTIONS,
          workspace: repo.dir,
          outputRoot: join(loopRoot, "out-1"),
        },
        {
          forge,
          records: localRecords({
            stateDir: join(loopRoot, "state", "clone"),
            pr: LOOP_OPTIONS.pr,
            actor: await resolveActor(),
            worktree: repo.dir,
            mailboxDir: join(loopRoot, "mailbox"),
          }),
          task: {
            agent: async (req) => {
              writeFileSync(join(req.workspace, "fix.txt"), "staying fix\n");
              gitIn(req.workspace, "add", "fix.txt");
              gitIn(req.workspace, "commit", "-q", "-m", "staying commit");
              refusedSha = gitIn(req.workspace, "rev-parse", "HEAD");
              writeFileSync(
                join(req.outDir, REPLIES_DRAFT),
                JSON.stringify({
                  replies: [
                    {
                      threadId: "z".repeat(512),
                      threadRevision: 1,
                      body: "stray",
                      resolve: false,
                    },
                  ],
                }),
              );
              return { ok: true, summary: "Committed.", checksPassed: true };
            },
            nowMs: clock.nowMs,
          },
          clock,
          log: (line) => logs.push(line),
        },
      );
      const expectedNote = expectedNoteFor(refusedSha, repo.head);
      expect(first.state).toBe("HITL_PARKED");
      expect(first.reason).toContain(`…; ${expectedNote}`);
      expect(logs.some((line) => line.includes(expectedNote))).toBe(true);
      expect(forge.ledgers.some((body) => body.includes(expectedNote))).toBe(
        true,
      );
      expect(forge.calls).toEqual(["read"]);
      expect(gitIn(repo.dir, "rev-parse", "HEAD")).toBe(refusedSha);
      expect(gitIn(repo.dir, "for-each-ref", "refs/jig")).toBe("");
    } finally {
      rmSync(loopRoot, { recursive: true, force: true });
    }
  });
});
