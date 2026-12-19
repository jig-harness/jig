// A person's mailbox stop ends the level-1 loop at the next round boundary,
// and the lease and ledger the loop writes are the records every driver
// reads.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runLocalLoop } from "../scripts/lib/local/loop.ts";
import { localRecords } from "../scripts/lib/local/records.ts";
import { type Lease, leaseRef, readLease } from "../scripts/lib/state/lease.ts";
import { parseLedger } from "../scripts/lib/state/ledger.ts";
import { appendDirective } from "../scripts/lib/state/mailbox.ts";
import { directiveAcked } from "../scripts/lib/state/mailbox-stop.ts";
import {
  committingAgent,
  conflictingRepo,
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

describe("drive-local stop and records", () => {
  test("a stop sent during a round ends the loop at the boundary, acknowledged", async () => {
    const root = scratch("drive-local-stop-");
    const repo = conflictingRepo(root);
    const pr = String(LOOP_OPTIONS.pr);
    const ctx = {
      stateDir: join(root, "state", "clone"),
      pr: LOOP_OPTIONS.pr,
      actor: "fixture-tree",
      worktree: repo.dir,
      mailboxDir: join(root, "mailbox"),
    };
    const records = localRecords(ctx);
    // Two rounds of work are recorded; the stop must leave the second unread.
    const forge = recordedForge(repo, [
      { mergeable: "CONFLICTING", failedChecks: [failing] },
      { failedChecks: [failing] },
    ]);
    const ran: string[] = [];
    let stopId = "";
    let held: Lease | null = null;
    const agent = committingAgent(ran, () => {
      held = readLease(leaseRef(ctx.stateDir, pr, ctx.actor));
    });
    const clock = steppedClock();
    const outcome = await runLocalLoop(
      { ...LOOP_OPTIONS, workspace: repo.dir, outputRoot: join(root, "out") },
      {
        forge,
        records,
        task: {
          nowMs: clock.nowMs,
          agent: async (req) => {
            // What `drives.ts --stop` writes, addressed to this driver.
            const sent = await appendDirective(
              ctx.mailboxDir,
              pr,
              "drives.ts --stop",
              "stop",
              { generation: records.generation, now: true },
            );
            stopId = sent.id;
            return agent(req);
          },
        },
        clock,
        log: () => undefined,
      },
    );

    expect(outcome.state).toBe("MAILBOX_STOPPED");
    expect(outcome.exit).toBe(18);
    expect(ran).toEqual(["conflict.resolve"]);
    expect(forge.remaining()).toBe(1);
    expect(directiveAcked(ctx.mailboxDir, pr, stopId)).toBe(true);

    // The lease held during the round is a session lease of this process.
    const lease = held as Lease | null;
    expect(lease?.holder).toBe("session");
    expect(lease?.pid).toBe(process.pid);
    expect(lease?.actor).toBe(ctx.actor);
    expect(lease?.command).toBe("drive-local.ts");
    expect(lease?.generation).toBeGreaterThanOrEqual(1);
    // It is released when the loop ends.
    expect(readLease(leaseRef(ctx.stateDir, pr, ctx.actor))).toBeNull();

    // The ledgers parse as every driver's ledger does, the last one stopped by the person.
    const parsed = forge.ledgers.map(parseLedger);
    expect(parsed.map((p) => p?.kind)).toEqual(["ledger", "ledger"]);
    const last = parsed.at(-1);
    if (last?.kind !== "ledger") return;
    expect(last.ledger.pr).toBe(LOOP_OPTIONS.pr);
    expect(last.ledger.round).toBe(1);
    expect(last.ledger.driver.state).toBe("stopped");
    expect(last.ledger.driver.exit).toBe(18);
    expect(last.ledger.driver.personStop?.reason).toContain(stopId);
  });

  test("a live lease of another working tree refuses the run", async () => {
    const root = scratch("drive-local-held-");
    const repo = conflictingRepo(root);
    const stateDir = join(root, "state", "clone");
    const base = {
      stateDir,
      pr: LOOP_OPTIONS.pr,
      worktree: repo.dir,
      mailboxDir: join(root, "mailbox"),
    };
    const other = localRecords({ ...base, actor: "other-tree" });
    expect(other.claim().ok).toBe(true);
    const clock = steppedClock();
    const forge = recordedForge(repo, [{}]);
    const outcome = await runLocalLoop(
      { ...LOOP_OPTIONS, workspace: repo.dir, outputRoot: join(root, "out") },
      {
        forge,
        records: localRecords({ ...base, actor: "fixture-tree" }),
        task: { agent: committingAgent([]), nowMs: clock.nowMs },
        clock,
        log: () => undefined,
      },
    );
    expect(outcome.state).toBe("DRIVE_HELD_BY_OTHER_WORKTREE");
    expect(outcome.exit).toBe(13);
    expect(forge.remaining()).toBe(1);
  });
});
