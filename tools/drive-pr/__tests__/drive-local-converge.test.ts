// The level-1 loop drives a pull request with a base conflict, a failing
// check and an open review thread to convergence against a recorded forge,
// one round task per problem, in precedence order.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runLocalLoop } from "../../../packages/harness/src/skills/drive-pr/lib/local/loop.ts";
import { localRecords } from "../../../packages/harness/src/skills/drive-pr/lib/local/records.ts";
import { parseLedger } from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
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
  for (const failure of ["read", "admission", "publication"] as const) {
    test(`stops on ledger ${failure} failure`, async () => {
      const root = scratch("drive-local-ledger-");
      const repo = conflictingRepo(root);
      const forge = recordedForge(repo, [{ mergeable: "CONFLICTING" }, {}]);
      const reason = "ledger ownership could not be established";
      const write = forge.writeLedger;
      let attempts = 0;
      if (failure === "read") {
        Object.assign(forge, {
          ledgerGeneration: async () => ({ ok: false, reason }),
        });
      } else {
        forge.writeLedger = (pr, ledger) => {
          attempts += 1;
          return failure === "admission" || attempts === 2
            ? Promise.resolve({ ok: false, reason })
            : write(pr, ledger);
        };
      }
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
      expect(outcome.state).toBe("INDETERMINATE");
      expect(outcome.reason).toContain(reason);
      expect(ran).toEqual(
        failure === "publication" ? ["conflict.resolve"] : [],
      );
      expect(forge.calls.every((call) => call === "read")).toBe(true);
      if (failure === "publication") {
        const closing = parseLedger(forge.ledgers.at(-1) ?? "");
        expect(closing).toMatchObject({
          kind: "ledger",
          ledger: { driver: { state: "stopped", exit: outcome.exit } },
        });
      }
    });
  }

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
    // Ledger writes at round boundaries and before each publication effect.
    expect(forge.ledgers).toHaveLength(12);
    const last = parseLedger(forge.ledgers.at(-1) ?? "");
    expect(last?.kind).toBe("ledger");
    if (last?.kind !== "ledger") return;
    expect(last.ledger.round).toBe(3);
    expect(last.ledger.driver.state).toBe("stopped");
    expect(last.ledger.driver.exit).toBe(0);
    expect(last.ledger.generation).toBe(12);
  });
});
