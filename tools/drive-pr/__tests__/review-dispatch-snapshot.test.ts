/**
 * A dispatch honors a stop during either transcript scan. It refreshes the
 * resumed session's append position after the initial mailbox checkpoint so
 * evidence appended during that check stays outside the pass's byte boundary.
 */

import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import {
  MAILBOX_STOPPED_EXIT,
  QUOTA_PARKED_EXIT,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";

const FIXTURES = resolve(
  import.meta.dir,
  "../../../plugin/shared/__tests__/fixtures/provider-answers",
);
const LIB = resolve(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr/lib",
);
const REVIEW_PASS = resolve(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr/lib/driver/review-pass.ts",
);
const SESSION = "0b6d8f2e-1c3a-4e5f-9a7b-2d4c6e8f0a1b";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function refusalTemplate(): Record<string, unknown> {
  const lines = readFileSync(
    join(FIXTURES, "claude-code-transcript-sign-in.jsonl"),
    "utf8",
  )
    .trim()
    .split("\n");
  return JSON.parse(lines.at(-1) as string) as Record<string, unknown>;
}

function runScenario(opts: {
  checkpointRecord: "refusal" | "work";
  passWritesRefusal: boolean;
}): number {
  const root = mkdtempSync(join(tmpdir(), "drive-pr-dispatch-snap-"));
  roots.push(root);
  const tree = join(root, "tree");
  const stateDir = join(root, "state");
  const projectsDir = join(root, "claude-projects");
  const projectDir = join(projectsDir, "work-tree");
  const codexDir = join(root, "codex-sessions");
  const bin = join(root, "bin");
  for (const dir of [tree, stateDir, projectDir, codexDir, bin])
    mkdirSync(dir, { recursive: true });

  const init = Bun.spawnSync(["git", "init", "-q", "-b", "main"], {
    cwd: tree,
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(init, 0);
  const remote = join(root, "origin.git");
  const bare = Bun.spawnSync(["git", "init", "--bare", "-q", remote], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(bare, 0);
  const addRemote = Bun.spawnSync(["git", "remote", "add", "origin", remote], {
    cwd: tree,
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(addRemote, 0);

  const transcript = join(projectDir, `${SESSION}.jsonl`);
  const priorTurn = JSON.stringify({
    type: "assistant",
    cwd: tree,
    sessionId: SESSION,
    timestamp: "2026-11-29T08:59:59.000Z",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Prior session turn." }],
    },
  });
  writeFileSync(transcript, `${priorTurn}\n`);

  const refusal = {
    ...refusalTemplate(),
    cwd: tree,
    sessionId: SESSION,
  };
  const work = {
    type: "assistant",
    cwd: tree,
    sessionId: SESSION,
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Intervening model turn." }],
    },
  };

  const claudeStub = join(bin, "claude");
  const stubBody = opts.passWritesRefusal
    ? [
        "#!/usr/bin/env bun",
        "import { appendFileSync } from 'node:fs';",
        `const rec = { ...${JSON.stringify(refusal)}, timestamp: new Date().toISOString() };`,
        `appendFileSync(${JSON.stringify(transcript)}, JSON.stringify(rec) + '\\n');`,
        "process.exit(1);",
      ].join("\n")
    : ["#!/usr/bin/env bun", "process.exit(1);"].join("\n");
  writeFakeProgram(claudeStub, stubBody);
  chmodSync(claudeStub, 0o755);

  const checkpointLine = opts.checkpointRecord === "refusal" ? refusal : work;
  const script = `
    import { appendFileSync } from "node:fs";
    import { runReviewPassPhase } from ${JSON.stringify(REVIEW_PASS)};
    const startedAt = Date.now();
    let injected = false;
    const context = {
      backlogVerificationHeads: new Set(),
      passes: 0,
      prevFingerprint: null,
      noopRounds: 0,
      readyMarkFailures: 0,
      conflictRepairs: 0,
      pr: "42",
      keepDraft: true,
      markedReadyThisRun: false,
      reGatedForStableMarkReadyOutcome: false,
      readyLeftToOtherDriver: false,
      readyFlippedToDraftBeforeRecord: false,
      finalCiWait: { head: "", since: null, waits: 0 },
      readyReviewers: { lastRead: null, unreadableSaid: false, wait: null, reGatedHead: null },
      witnessWaits: 0,
      releaseProofWaits: 0,
      releaseProofKey: "",
      releaseProofWaitLimit: 0,
      ciRepairs: 0,
      ciRepairBudget: 0,
      ciInfra: { head: "", reruns: 0, moves: 0 },
      dryRun: false,
      agent: [${JSON.stringify(claudeStub)}, "--resume", ${JSON.stringify(SESSION)}],
      routingStage: undefined,
      passModelOverride: false,
      passCommandNamesModel: false,
      passIdentity: null,
      held: [],
      witnessWaitHead: "",
      deadlineRetryBudget: 0,
      passNotice: "",
      carriedNotice: "",
      inheritedHead: "",
      inheritsOperation: false,
      uncommittedBeforePass: false,
      uncommittedMeasured: false,
      mailboxCheckpoint: async (o) => {
        if (o?.beforePass && !injected) {
          injected = true;
          const deadline = Date.now() + 1000;
          while (Date.now() <= startedAt + 5 && Date.now() < deadline) {
            await Bun.sleep(1);
          }
          const rec = { ...${JSON.stringify(checkpointLine)}, timestamp: new Date().toISOString() };
          appendFileSync(${JSON.stringify(transcript)}, JSON.stringify(rec) + "\\n");
        }
        return "clear";
      },
      roundBoundaryTakeoverCheck: async () => null,
    };
    const outcome = await runReviewPassPhase(context, "0123456789abcdef0123456789abcdef01234567", 1);
    console.log("OUTCOME=" + JSON.stringify(outcome));
  `;

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value !== undefined &&
      !key.startsWith("DRIVE_PR_") &&
      key !== "JIG_PROVIDER_IDENTITY"
    ) {
      env[key] = value;
    }
  }
  const result = Bun.spawnSync([process.execPath, "--eval", script], {
    cwd: tree,
    env: {
      ...env,
      HOME: root,
      DRIVE_PR_STATE_DIR: stateDir,
      DRIVE_PR_CLAUDE_PROJECTS_DIR: projectsDir,
      DRIVE_PR_CODEX_SESSIONS_DIR: codexDir,
      DRIVE_PR_WORKTREE: tree,
      DRIVE_PR_PASS_TIMEOUT: "30",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, 0);
  const match = /^OUTCOME=(.+)$/m.exec(result.stdout.toString());
  if (!match) {
    throw new Error(
      `Missing OUTCOME line.\nstdout: ${result.stdout.toString()}\nstderr: ${result.stderr.toString()}`,
    );
  }
  return JSON.parse(match[1] as string) as number;
}

test("a prior refusal appended during the spawn mailbox checkpoint does not park a resumed pass", () => {
  expect(
    runScenario({ checkpointRecord: "refusal", passWritesRefusal: false }),
  ).toBe(1);
});

test("an intervening model turn appended during the spawn mailbox checkpoint does not suppress a resumed pass's startup refusal", () => {
  expect(
    runScenario({ checkpointRecord: "work", passWritesRefusal: true }),
  ).toBe(QUOTA_PARKED_EXIT);
});

/**
 * Dispatch a pass while a stop lands during transcript I/O, and say what
 * the dispatch returned and whether the agent ran.
 */
function dispatchWithStopDuring(
  phase: "walk" | "refresh",
  dispatch: string,
): {
  outcome: unknown;
  ran: boolean;
} {
  const root = mkdtempSync(join(tmpdir(), "drive-pr-dispatch-stop-"));
  roots.push(root);
  // The attempt charge resolves the clone it runs in.
  const init = Bun.spawnSync(["git", "init", "-q", "-b", "main"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(init, 0);
  const marker = join(root, "ran");
  const agent = [
    process.execPath,
    "-e",
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`,
  ];
  const script = `
    import { mock } from "bun:test";
    const lib = ${JSON.stringify(LIB)};
    const quota = { ...(await import(lib + "/quota/index.ts")) };
    const phase = ${JSON.stringify(phase)};
    let stopped = false;
    mock.module(lib + "/quota/index.ts", () => ({
      ...quota,
      snapshotQuotaSessions: () => {
        const snapshot = quota.snapshotQuotaSessions();
        if (phase === "walk") stopped = true;
        return snapshot;
      },
      resampleQuotaSession: (snapshot, prepared) => {
        const sampled = quota.resampleQuotaSession(snapshot, prepared);
        if (phase === "refresh") stopped = true;
        return { ...sampled };
      },
    }));
    const agent = ${JSON.stringify(agent)};
    const checkpoint = async () =>
      stopped ? ${MAILBOX_STOPPED_EXIT} : "clear";
    ${dispatch}
    console.log("OUTCOME=" + JSON.stringify(outcome));
  `;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("DRIVE_PR_")),
  );
  const result = Bun.spawnSync([process.execPath, "--eval", script], {
    cwd: root,
    env: {
      ...env,
      HOME: root,
      DRIVE_PR_STATE_DIR: join(root, "state"),
      DRIVE_PR_CLAUDE_PROJECTS_DIR: join(root, "claude-projects"),
      DRIVE_PR_CODEX_SESSIONS_DIR: join(root, "codex-sessions"),
      DRIVE_PR_PASS_TIMEOUT: "30",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, 0);
  const match = /^OUTCOME=(.+)$/m.exec(result.stdout.toString());
  return {
    outcome: JSON.parse(match?.[1] ?? "null"),
    ran: existsSync(marker),
  };
}

const stopPhases = ["walk", "refresh"] as const;

test.each(stopPhases)(
  "a stop landing during the session %s prevents the review pass",
  (phase) => {
    expect(
      dispatchWithStopDuring(
        phase,
        `
      const { dispatchReviewPass } = await import(lib + "/driver/review-dispatch.ts");
      const context = { pr: "42", agent, held: [], passes: 0, mailboxCheckpoint: checkpoint };
      const outcome = await dispatchReviewPass(context, "0".repeat(40), 1, null, process.env);
    `,
      ),
    ).toEqual({ outcome: MAILBOX_STOPPED_EXIT, ran: false });
  },
);

test.each(stopPhases)(
  "a stop landing during the session %s prevents the repair pass",
  (phase) => {
    expect(
      dispatchWithStopDuring(
        phase,
        `
      const { runRepairPass } = await import(lib + "/driver/repair.ts");
      const outcome = await runRepairPass(agent, [], "ci-repair", "gates", checkpoint);
    `,
      ),
    ).toEqual({
      outcome: {
        dispatched: false,
        resumed: false,
        code: MAILBOX_STOPPED_EXIT,
      },
      ran: false,
    });
  },
);
