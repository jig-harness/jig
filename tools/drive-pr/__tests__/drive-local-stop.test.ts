// A person's mailbox stop ends the level-1 loop at the next round boundary,
// and the lease and ledger the loop writes are the records every driver
// reads.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { JigError } from "../../../plugin/shared/outcome.ts";
import { hostname } from "node:os";
import { join } from "node:path";
import { runLocalLoop } from "../../../packages/harness/src/skills/drive-pr/lib/local/loop.ts";
import { localRecords } from "../../../packages/harness/src/skills/drive-pr/lib/local/records.ts";
import { resolveActor } from "../../../packages/harness/src/skills/drive-pr/lib/state/actor.ts";
import { cloneId } from "../../../packages/harness/src/skills/drive-pr/lib/state/clone-id.ts";
import {
  type Lease,
  leaseRef,
  readTreeLease,
  treeLeaseRef,
  readLease,
  writeLease,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/lease.ts";
import { leaseForClaim } from "../../../packages/harness/src/skills/drive-pr/lib/state/lease-records.ts";
import { parseLedger } from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import { appendDirective } from "../../../packages/harness/src/skills/drive-pr/lib/state/mailbox.ts";
import { directiveAcked } from "../../../packages/harness/src/skills/drive-pr/lib/state/mailbox-stop.ts";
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

describe("drive-local stop and records", () => {
  test("a stop sent during a round ends the loop at the boundary, acknowledged", async () => {
    const root = scratch("drive-local-stop-");
    const repo = conflictingRepo(root);
    const pr = String(LOOP_OPTIONS.pr);
    const ctx = {
      stateDir: join(root, "state", "clone"),
      pr: LOOP_OPTIONS.pr,
      actor: await resolveActor(),
      worktree: repo.dir,
      mailboxDir: join(root, "mailbox"),
    };
    const records = localRecords(ctx);
    // Two rounds of work are recorded; the stop must leave the second unread.
    const forge = recordedForge(repo, [
      { mergeable: "CONFLICTING", failedChecks: [failing] },
      {}, // Before pushing the conflict repair.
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

    // The lease held during the round is the kept admission's lease of this tree.
    const lease = held as Lease | null;
    expect(["session", "worktree"]).toContain(lease?.holder ?? "");
    expect(lease?.actor).toBe(ctx.actor);
    expect(lease?.command).toBe("drive-local.ts");
    expect(lease?.generation).toBeGreaterThanOrEqual(1);
    // It is released when the loop ends.
    expect(readLease(leaseRef(ctx.stateDir, pr, ctx.actor))).toBeNull();

    // The ledgers parse as every driver's ledger does, the last one stopped by the person.
    const parsed = forge.ledgers.map(parseLedger);
    expect(parsed.map((p) => p?.kind)).toEqual([
      "ledger",
      "ledger",
      "ledger",
      "ledger",
      "ledger",
    ]);
    const last = parsed.at(-1);
    if (last?.kind !== "ledger") return;
    expect(last.ledger.pr).toBe(LOOP_OPTIONS.pr);
    expect(last.ledger.round).toBe(1);
    expect(last.ledger.driver.state).toBe("stopped");
    expect(last.ledger.driver.exit).toBe(18);
    // The clone is the clone id every driver writes, never a local path.
    expect(last.ledger.driver.clone).toBe(cloneId(ctx.stateDir));
    expect(last.ledger.driver.clone).not.toContain(root);
    expect(last.ledger.driver.personStop?.reason).toContain(stopId);
  });

  test.each([false, true])(
    "a canceled round preserves its work, with uncertain process exit %s",
    async (uncertain) => {
      const root = scratch("drive-local-cancel-");
      const repo = conflictingRepo(root);
      const actor = await resolveActor();
      const stateDir = join(root, "state", "clone");
      const records = localRecords({
        stateDir,
        actor,
        pr: LOOP_OPTIONS.pr,
        worktree: repo.dir,
        mailboxDir: join(root, "mailbox"),
      });
      const forge = recordedForge(repo, [{ failedChecks: [failing] }]);
      const clock = steppedClock();
      const cancel = new AbortController();
      let roundExitUnconfirmed = false;
      const file = join(repo.dir, "a.txt");
      const deps = {
        clock,
        forge,
        records,
        signal: cancel.signal,
        roundExitUnconfirmed: () => roundExitUnconfirmed,
        log: () => undefined,
        task: {
          nowMs: clock.nowMs,
          async agent() {
            writeFileSync(file, "committed repair\n");
            gitIn(repo.dir, "commit", "-qam", "repair");
            writeFileSync(file, "pending repair\n");
            cancel.abort("SIGTERM");
            roundExitUnconfirmed = uncertain;
            if (uncertain)
              throw new JigError("process-liveness", "tree is still live");
            return { ok: false, summary: "canceled", checksPassed: false };
          },
        },
      };
      const outcome = await runLocalLoop(
        { ...LOOP_OPTIONS, workspace: repo.dir, outputRoot: join(root, "out") },
        deps,
      );

      expect(outcome.state).toBe(uncertain ? "INDETERMINATE" : "TERMINATED");
      expect(gitIn(repo.dir, "log", "-1", "--format=%s")).toBe("repair");
      expect(readFileSync(file, "utf8")).toBe("pending repair\n");
      expect(forge.calls.some((call) => call.startsWith("push "))).toBe(false);
      const final = parseLedger(forge.ledgers.at(-1) ?? "");
      expect(final).toMatchObject({
        kind: "ledger",
        ledger: { driver: { state: uncertain ? "running" : "stopped" } },
      });
      expect(
        readLease(leaseRef(stateDir, String(LOOP_OPTIONS.pr), actor)) !== null,
      ).toBe(uncertain);
      if (uncertain) {
        expect(readTreeLease(treeLeaseRef(stateDir, actor))).not.toBeNull();
        await records.release();
      }
    },
  );

  test("a live lease of another working tree refuses the run", async () => {
    const root = scratch("drive-local-held-");
    const repo = conflictingRepo(root);
    const stateDir = join(root, "state", "clone");
    const pr = String(LOOP_OPTIONS.pr);
    // Another tree's driver, alive (this test's own pid), holds the pull request.
    holdLease(stateDir, pr, "wt-0000000000000000", process.pid, repo.dir);
    const outcome = await heldRun(root, repo, stateDir);
    expect(outcome.state).toBe("DRIVE_HELD_BY_OTHER_WORKTREE");
    expect(outcome.exit).toBe(13);
  });

  test("another live session of this working tree refuses the run and keeps its lease", async () => {
    const root = scratch("drive-local-session-");
    const repo = conflictingRepo(root);
    const stateDir = join(root, "state", "clone");
    const pr = String(LOOP_OPTIONS.pr);
    const actor = await resolveActor();
    const other = Bun.spawn(["sleep", "60"]);
    try {
      holdLease(stateDir, pr, actor, other.pid, repo.dir);
      const outcome = await heldRun(root, repo, stateDir);
      expect(outcome.state).toBe("SESSION_LEASE_HELD");
      expect(outcome.exit).toBe(11);
      // The other session's lease stands.
      expect(readLease(leaseRef(stateDir, pr, actor))?.pid).toBe(other.pid);
    } finally {
      other.kill();
    }
  });
});

/** A live session lease of `actor` on `pr`, held by `pid`. */
function holdLease(
  stateDir: string,
  pr: string,
  actor: string,
  pid: number,
  worktree: string,
): void {
  const session = {
    pid,
    host: hostname(),
    source: "DRIVE_PR_SESSION" as const,
    sessionStarted: "",
  };
  writeLease(
    leaseRef(stateDir, pr, actor),
    leaseForClaim(
      "session",
      session,
      actor,
      worktree,
      "drive.ts",
      null,
      false,
      stateDir,
    ),
  );
}

/** One run of the loop that the admission must refuse before it reads anything. */
async function heldRun(
  root: string,
  repo: ReturnType<typeof conflictingRepo>,
  stateDir: string,
) {
  const clock = steppedClock();
  const forge = recordedForge(repo, [{}]);
  const outcome = await runLocalLoop(
    { ...LOOP_OPTIONS, workspace: repo.dir, outputRoot: join(root, "out") },
    {
      forge,
      records: localRecords({
        stateDir,
        pr: LOOP_OPTIONS.pr,
        actor: await resolveActor(),
        worktree: repo.dir,
        mailboxDir: join(root, "mailbox"),
      }),
      task: { agent: committingAgent([]), nowMs: clock.nowMs },
      clock,
      log: () => undefined,
    },
  );
  expect(forge.remaining()).toBe(1);
  return outcome;
}
