/**
 * The local records the level-1 loop keeps, through the kept record access in
 * `../state/`: the session lease (one live holder per pull request), the
 * mailbox (a person's stop, read at each round boundary and acknowledged),
 * and the drive ledger the forge port writes.
 */
import { hostname } from "node:os";
import { driveDb } from "../state/db.ts";
import {
  type Lease,
  leaseRef,
  readLease,
  removeLease,
  writeLease,
  liveLeasesFor,
} from "../state/lease.ts";
import { leaseForClaim } from "../state/lease-records.ts";
import {
  ackDirective,
  nextDriverGeneration,
  stopFor,
} from "../state/mailbox-stop.ts";
import { foldGateState } from "../state/mailbox.ts";
import {
  type Ledger,
  type LedgerDriver,
  ledgerFromState,
} from "../state/ledger.ts";
import { freshState } from "../state/schema.ts";
import { currentIso } from "../../../../../shared/time.ts";

export const LOCAL_COMMAND = "drive-local.ts";

/** Where the loop keeps its records: the clone's state directory, this working tree's actor id and path, and the mailbox directory. */
export interface RecordsContext {
  stateDir: string;
  pr: number;
  actor: string;
  worktree: string;
  mailboxDir: string;
}

export interface LocalRecords {
  readonly ctx: RecordsContext;
  /** This run's driver generation, drawn by `claim`; 0 before. */
  generation: number;
  /** Take the lease; the foreign live holder's label when another working tree holds it. */
  claim(): { ok: true; lease: Lease } | { ok: false; holder: string };
  /** Renew the lease at a round boundary. */
  renew(): void;
  release(): void;
  /** The stop directive in force for this run, `null` when none. */
  stopRequested(): string | null;
  ackStop(id: string): Promise<void>;
}

/** The records of one run of the loop in `ctx`. */
export function localRecords(ctx: RecordsContext): LocalRecords {
  const pr = String(ctx.pr);
  const ref = leaseRef(ctx.stateDir, pr, ctx.actor);
  const session = {
    pid: process.pid,
    host: hostname(),
    source: "DRIVE_PR_SESSION" as const,
    sessionStarted: "",
  };
  const write = (preserve: boolean): Lease => {
    const lease = leaseForClaim(
      "session",
      session,
      ctx.actor,
      ctx.worktree,
      LOCAL_COMMAND,
      readLease(ref),
      preserve,
      ctx.stateDir,
    );
    writeLease(ref, lease);
    return lease;
  };
  const records: LocalRecords = {
    ctx,
    generation: 0,
    claim() {
      const foreign = liveLeasesFor(ctx.stateDir, pr).find(
        (l) => l.actor !== ctx.actor,
      );
      if (foreign !== undefined)
        return {
          ok: false,
          holder: `${foreign.worktree} (pid ${foreign.pid})`,
        };
      records.generation = nextDriverGeneration(driveDb(ctx.stateDir), pr);
      return { ok: true, lease: write(false) };
    },
    renew() {
      write(true);
    },
    release() {
      removeLease(ref);
    },
    stopRequested() {
      const gate = foldGateState(ctx.mailboxDir, pr);
      if (!gate.ok) return null;
      return (
        stopFor(gate.state, records.generation, true) ??
        stopFor(gate.state, records.generation, false)
      );
    },
    ackStop(id) {
      return ackDirective(ctx.mailboxDir, pr, id, records.generation);
    },
  };
  return records;
}

/** What the ledger records about one run. */
export interface LedgerFacts {
  pr: number;
  generation: number;
  round: number;
  phase: string;
  headSha: string;
  actor: string;
  clone: string;
  startedAt: string;
  /** The driver's exit once it stopped; absent while it runs. */
  exit?: number;
  personStop?: { at: string; reason: string };
  narrative: string[];
}

/** The drive ledger for `facts`, in the shape every driver writes. */
export function ledgerOf(facts: LedgerFacts): Ledger {
  const state = {
    ...freshState(facts.pr),
    rounds: facts.round,
    phase: facts.phase,
    lastCountedHead: facts.headSha,
  };
  const driver: LedgerDriver = {
    actor: facts.actor,
    clone: facts.clone,
    heartbeat: currentIso(),
    state: facts.exit === undefined ? "running" : "stopped",
    started: facts.startedAt,
    ...(facts.exit === undefined ? {} : { exit: facts.exit }),
    ...(facts.personStop === undefined ? {} : { personStop: facts.personStop }),
  };
  return ledgerFromState(state, {
    generation: facts.generation,
    driver,
    narrative: facts.narrative,
    claims: [],
  });
}
