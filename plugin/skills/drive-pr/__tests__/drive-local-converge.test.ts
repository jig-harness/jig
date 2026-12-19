// The level-1 loop drives a pull request with a base conflict, a failing
// check and an open review thread to convergence against a recorded forge,
// one round task per problem, in precedence order.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runLocalLoop } from "../scripts/lib/local/loop.ts";
import { localRecords } from "../scripts/lib/local/records.ts";
import { parseLedger } from "../scripts/lib/state/ledger.ts";
import {
  committingAgent,
  conflictingRepo,
  gitIn,
  LOOP_OPTIONS,
  recordedForge,
  scratch,
  steppedClock,
} from "./drive-local-fixtures.ts";

const failing = {
  checkName: "unit tests",
  provider: "github-actions" as const,
  runId: "9001",
  runAttempt: 1,
};
const thread = {
  threadId: "PRRT_thread1",
  threadRevision: 1,
  path: "a.txt",
  line: 1,
  comments: [{ author: "reviewer", body: "Please explain.", createdAtMs: 1 }],
};

describe("drive-local convergence", () => {
  test("conflict, then CI, then review, then converged", async () => {
    const root = scratch("drive-local-converge-");
    const repo = conflictingRepo(root);
    const forge = recordedForge(repo, [
      // Round 1 sees all three problems; the conflict goes first.
      { mergeable: "CONFLICTING", failedChecks: [failing], threads: [thread] },
      {}, // Before pushing the conflict repair.
      // Round 2: merged with the base, the check still fails.
      { failedChecks: [failing], threads: [thread] },
      {}, // Before pushing the CI repair.
      // Round 3: the check reruns, then passes; the thread is still open.
      { pendingChecks: ["unit tests"], threads: [thread] },
      { threads: [thread] },
      {}, // Before pushing the review fix.
      { threads: [thread] }, // Before the reply.
      {
        threads: [
          {
            ...thread,
            threadRevision: 2,
            comments: [
              ...thread.comments,
              {
                author: "driver",
                body: "Done in the latest commit.",
                createdAtMs: 2,
              },
            ],
          },
        ],
      }, // Before resolution.
      // Nothing is left.
      {},
    ]);
    const ran: string[] = [];
    const clock = steppedClock();
    const records = localRecords({
      stateDir: join(root, "state", "clone"),
      pr: LOOP_OPTIONS.pr,
      actor: "fixture-tree",
      worktree: repo.dir,
      mailboxDir: join(root, "mailbox"),
    });
    const outcome = await runLocalLoop(
      { ...LOOP_OPTIONS, workspace: repo.dir, outputRoot: join(root, "out") },
      {
        forge,
        records,
        task: { agent: committingAgent(ran), nowMs: clock.nowMs },
        clock,
        log: () => undefined,
      },
    );

    expect(outcome.state).toBe("CONVERGED");
    expect(outcome.exit).toBe(0);
    expect(ran).toEqual(["conflict.resolve", "ci.repair", "review.respond"]);
    expect(outcome.rounds.map((r) => r.reply?.kind)).toEqual([
      "conflict.proposed",
      "ci.proposed",
      "review.proposed",
    ]);
    expect(forge.remaining()).toBe(0);
    expect(forge.calls.filter((c) => c !== "read")).toEqual([
      "push feature",
      "push feature",
      "push feature",
      "reply PRRT_thread1",
      "resolve PRRT_thread1",
    ]);
    // The base is merged into the pushed head.
    gitIn(repo.dir, "merge-base", "--is-ancestor", repo.base, "HEAD");
    // One ledger per round, and the closing one, each a ledger every driver reads.
    expect(forge.ledgers).toHaveLength(4);
    const last = parseLedger(forge.ledgers.at(-1) ?? "");
    expect(last?.kind).toBe("ledger");
    if (last?.kind !== "ledger") return;
    expect(last.ledger.round).toBe(3);
    expect(last.ledger.driver.state).toBe("stopped");
    expect(last.ledger.driver.exit).toBe(0);
    expect(last.ledger.generation).toBe(4);
  });
});
