// The round tasks' one entry point, called with the protocol's request shape
// as a dispatcher would: malformed and other-version frames, a stale head,
// and the same reply the level-1 loop gets for the same order.
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runLocalLoop } from "../../../packages/harness/src/skills/drive-pr/lib/local/loop.ts";
import { localRecords } from "../../../packages/harness/src/skills/drive-pr/lib/local/records.ts";
import { runRoundTask } from "../../../packages/harness/src/skills/drive-pr/lib/round-tasks/run.ts";
import { sha256Digest } from "../../../packages/harness/src/skills/drive-pr/lib/round-tasks/workspace.ts";
import {
  committingAgent,
  conflictingRepo,
  type FixtureRepo,
  LOOP_OPTIONS,
  recordedForge,
  scratch,
  steppedClock,
} from "./drive-local-fixtures.ts";

const START_MS = 1_800_000_000_000;

/** A `ci.repair` order built by hand, as a level-2 dispatcher builds it. */
function ciOrder(root: string, repo: FixtureRepo, headSha = repo.head) {
  const snapshotRef = join(root, "dispatcher-snapshot.json");
  const bytes = JSON.stringify({ note: "dispatcher-staged evidence" });
  writeFileSync(snapshotRef, bytes);
  return {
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
      headSha,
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
        deadlineAtMs: START_MS + LOOP_OPTIONS.roundTimeoutMs,
      },
      publicationMode: "proposal-only",
    },
  };
}

function deps(root: string, ran: string[] = []) {
  return {
    agent: committingAgent(ran),
    outputRoot: join(root, "out"),
    nowMs: () => START_MS,
  };
}

describe("round-task entry point", () => {
  test("a malformed frame is invalid-request, exit 2, with no reply", async () => {
    const root = scratch("round-tasks-invalid-");
    const repo = conflictingRepo(root);
    const order = ciOrder(root, repo);
    const bad = { ...order, payload: { ...order.payload, headSha: "HEAD" } };
    const result = await runRoundTask(bad, deps(root));
    expect(result.exit).toBe(2);
    expect(result.reply).toBeNull();
    expect(result.error).toContain("headSha");
    const escaping = {
      ...order,
      payload: {
        ...order.payload,
        execution: { ...order.payload.execution, outputDir: "../elsewhere" },
      },
    };
    expect((await runRoundTask(escaping, deps(root))).exit).toBe(2);
  });

  test("another frame version is version-incompatible, exit 4", async () => {
    const root = scratch("round-tasks-version-");
    const repo = conflictingRepo(root);
    const result = await runRoundTask(
      { ...ciOrder(root, repo), v: 2 },
      deps(root),
    );
    expect(result.exit).toBe(4);
    expect(result.reply).toBeNull();
  });

  test("a workspace off the order's head refuses stale-revision and runs nothing", async () => {
    const root = scratch("round-tasks-stale-");
    const repo = conflictingRepo(root);
    const ran: string[] = [];
    const result = await runRoundTask(
      ciOrder(root, repo, repo.base),
      deps(root, ran),
    );
    expect(result.exit).toBe(1);
    expect(result.reply?.kind).toBe("worker.refused");
    if (result.reply?.kind !== "worker.refused") return;
    expect(result.reply.payload.code).toBe("stale-revision");
    expect(ran).toEqual([]);
  });

  test("a dispatcher-built frame and the level-1 loop get the same reply", async () => {
    // Two identical repositories: one for the direct call, one for the loop.
    const directRoot = scratch("round-tasks-direct-");
    const direct = await runRoundTask(
      ciOrder(directRoot, conflictingRepo(directRoot)),
      deps(directRoot),
    );
    expect(direct.exit).toBe(0);

    const loopRoot = scratch("round-tasks-loop-");
    const repo = conflictingRepo(loopRoot);
    const failing = {
      checkName: "unit tests",
      provider: "github-actions" as const,
      runId: "9001",
      runAttempt: 1,
    };
    const clock = steppedClock(START_MS);
    const outcome = await runLocalLoop(
      {
        ...LOOP_OPTIONS,
        workspace: repo.dir,
        outputRoot: join(loopRoot, "out"),
      },
      {
        forge: recordedForge(repo, [{ failedChecks: [failing] }, {}, {}]),
        records: localRecords({
          stateDir: join(loopRoot, "state", "clone"),
          pr: LOOP_OPTIONS.pr,
          actor: "fixture-tree",
          worktree: repo.dir,
          mailboxDir: join(loopRoot, "mailbox"),
        }),
        task: { agent: committingAgent([]), nowMs: clock.nowMs },
        clock,
        log: () => undefined,
      },
    );
    expect(outcome.state).toBe("CONVERGED");
    expect(outcome.rounds).toHaveLength(1);
    expect(outcome.rounds[0]?.reply).toEqual(direct.reply);
  });
});
