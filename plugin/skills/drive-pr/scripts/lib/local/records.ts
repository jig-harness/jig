/**
 * The local records the level-1 loop keeps, through the kept record access in
 * `../state/`: the session lease, taken and renewed by the kept admission
 * (`claimLease`) exactly as a driver session's is; the mailbox (a person's
 * stop and pause, read at each round boundary, and the push hold, read
 * before each push; a mailbox that does not read ends the run and holds the
 * push); and the drive ledger the forge port writes.
 */
import { ExitError } from "../../../../../shared/cli.ts";
import { driveDb } from "../state/db.ts";
import {
  claimLease,
  clearLease,
  DRIVE_HELD_ELSEWHERE_EXIT,
  SESSION_LEASE_HELD_EXIT,
} from "../state/lease.ts";
import {
  ackDirective,
  nextDriverGeneration,
  stopFor,
} from "../state/mailbox-stop.ts";
import { foldGateState, isPushHeld } from "../state/mailbox.ts";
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

/** The mailbox at a round boundary: what a person's directives ask of the run. */
export type MailboxGate =
  | { kind: "clear" }
  | { kind: "stop"; id: string }
  | { kind: "pause"; by: string }
  | { kind: "unreadable"; why: string };

/** A refused admission: the exit it ends with (`SESSION_LEASE_HELD` in this tree, `DRIVE_HELD_BY_OTHER_WORKTREE` from another) and why. */
export interface Refused {
  ok: false;
  exit: number;
  why: string;
}

export interface LocalRecords {
  readonly ctx: RecordsContext;
  /** This run's driver generation, drawn by `claim`; 0 before. */
  generation: number;
  /** Take the lease through the kept admission (`claimLease`), as a driver session is admitted. */
  claim(): Promise<{ ok: true } | Refused>;
  /** Renew the lease at a round boundary; a refusal when another session took it over. */
  renew(): Promise<{ ok: true } | Refused>;
  release(): Promise<void>;
  /** What the mailbox asks of this run at a round boundary. */
  gate(): MailboxGate;
  /** Whether a push is held right now; an unreadable mailbox holds it. */
  pushHeld(): { blocked: boolean; reason: string };
  ackStop(id: string): Promise<void>;
}

/** The kept admission, its refusals (thrown as exits) read as a refusal. */
async function admit(
  stateDir: string,
  pr: string,
): Promise<{ ok: true; held: boolean } | Refused> {
  try {
    const admission = await claimLease(stateDir, pr, LOCAL_COMMAND);
    if (admission.lease !== null) return { ok: true, held: true };
    return {
      ok: false,
      exit: SESSION_LEASE_HELD_EXIT,
      why: "another live session of this working tree holds the pull request",
    };
  } catch (error) {
    if (!(error instanceof ExitError)) throw error;
    return {
      ok: false,
      exit:
        error.code === DRIVE_HELD_ELSEWHERE_EXIT
          ? DRIVE_HELD_ELSEWHERE_EXIT
          : SESSION_LEASE_HELD_EXIT,
      why:
        error.code === DRIVE_HELD_ELSEWHERE_EXIT
          ? "another working tree drives this pull request"
          : "another live session of this working tree holds the pull request",
    };
  }
}

function gateOf(ctx: RecordsContext, generation: number): MailboxGate {
  const pr = String(ctx.pr);
  const gate = foldGateState(ctx.mailboxDir, pr);
  if (!gate.ok) return { kind: "unreadable", why: gate.why };
  const stop =
    stopFor(gate.state, generation, true) ??
    stopFor(gate.state, generation, false);
  if (stop !== null) return { kind: "stop", id: stop };
  const pause = gate.state.pause;
  return pause.active
    ? { kind: "pause", by: pause.by ?? "" }
    : { kind: "clear" };
}

/** The records of one run of the loop in `ctx`. */
export function localRecords(ctx: RecordsContext): LocalRecords {
  const pr = String(ctx.pr);
  let held = false;
  const records: LocalRecords = {
    ctx,
    generation: 0,
    async claim() {
      const admitted = await admit(ctx.stateDir, pr);
      if (!admitted.ok) return admitted;
      held = true;
      records.generation = nextDriverGeneration(driveDb(ctx.stateDir), pr);
      return { ok: true };
    },
    async renew() {
      const renewed = await admit(ctx.stateDir, pr);
      return renewed.ok ? { ok: true } : renewed;
    },
    async release() {
      if (held) await clearLease(ctx.stateDir, pr);
      held = false;
    },
    gate: () => gateOf(ctx, records.generation),
    pushHeld: () => isPushHeld(ctx.mailboxDir, pr),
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
