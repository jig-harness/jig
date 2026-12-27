/** Recover a level-1 loop using its exact local admission and forge position. */
import type {
  RunHandle,
  RunOptions,
  RunResult,
} from "../../../../../../../plugin/shared/drive/proc.ts";
import { isAlive } from "../../../../../../../plugin/shared/liveness.ts";
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import { JigError } from "../../../../../../../plugin/shared/outcome.ts";
import {
  type Infer,
  matches,
  s,
} from "../../../../../../../plugin/shared/shapes.ts";
import { currentIso } from "../../../../../../../plugin/shared/time.ts";
import {
  observedLocalDriverGone,
  removeDriverObservation,
  runObservedPass,
  startDriverObservation,
} from "../driver-observation.ts";
import { driveDb } from "../state/db.ts";
import {
  type Ledger,
  type LedgerDriver,
  type LedgerSnapshot,
  newerClaim,
} from "../state/ledger.ts";
import { writeLedger } from "../state/ledger-forge.ts";
import { localLoop } from "../state/local-loops.ts";
import type { ForgeWrite } from "./forge.ts";

const text = s.string();
const RECOVERY = s.object({
  actor: text,
  clone: text,
  started: s.string({ minLength: 1 }),
  nonce: s.string({ pattern: "^[1-9][0-9]*$" }),
  process: s.object({
    pid: s.integer({ minimum: 1 }),
    start: text,
    host: text,
    hostId: text,
    bootId: text,
  }),
  floor: s.integer({ minimum: 0 }),
  terminal: s.optional(
    s.object({
      phase: text,
      exit: s.integer({ minimum: 0 }),
      personStop: s.optional(s.object({ at: text, reason: text })),
    }),
  ),
});
type Recovery = Infer<typeof RECOVERY>;

function readRecovery(stateDir: string, pr: string): Recovery | null {
  const { db, clone } = driveDb(stateDir);
  const row = db
    .query<{ recovery: string | null }, [string, string]>(
      "SELECT recovery FROM local_loops WHERE clone = ? AND pr = ?",
    )
    .get(clone, pr);
  if (row?.recovery == null) return null;
  const recovery: unknown = JSON.parse(row.recovery);
  if (!matches(RECOVERY, recovery))
    throw new JigError(
      "invalid-protocol",
      "the local ledger recovery record is malformed",
    );
  return recovery;
}

function forgetRecovery(
  stateDir: string,
  pr: string,
  recovery: Recovery,
): void {
  const { db, clone } = driveDb(stateDir);
  db.run(
    "UPDATE local_loops SET recovery = NULL WHERE clone = ? AND pr = ? AND recovery = ?",
    [clone, pr, JSON.stringify(recovery)],
  );
  removeDriverObservation(stateDir, pr, recovery.started);
}

/** Settle the prior owner before taking a new forge position. */
export async function recoverLocalLedger(
  stateDir: string,
  pr: string,
  login: string | null,
): Promise<ForgeWrite> {
  const recovery = readRecovery(stateDir, pr);
  if (recovery === null) return { ok: true };
  if (!(await canRecover(stateDir, pr, recovery)))
    return {
      ok: false,
      reason:
        "the previous local drive or its round has not been witnessed gone",
    };
  const writer = await writeLedger(pr, login, (snapshot) =>
    recoveredLedger(snapshot, recovery),
  );
  if (
    writer.kind === "written" ||
    (writer.kind === "skipped" && writer.reason === ALREADY_SETTLED)
  ) {
    forgetRecovery(stateDir, pr, recovery);
    return { ok: true };
  }
  return { ok: false, reason: writer.reason };
}

async function canRecover(
  stateDir: string,
  pr: string,
  recovery: Recovery,
): Promise<boolean> {
  if (recovery.terminal !== undefined) {
    // The loop reached its ending only after awaiting the round and its
    // publication. Its pending ending is a witness even for a short round
    // whose agent exited before the process table could sample it.
    const verdict = await isAlive(recovery.process);
    return verdict.ok && verdict.value.state === "dead";
  }
  return observedLocalDriverGone(stateDir, pr, {
    ...recovery.process,
    ...recovery,
  });
}

const ALREADY_SETTLED =
  "the previous local drive no longer owns a running ledger";

function sameDriver(d: LedgerDriver, recovery: Recovery): boolean {
  return (
    d.actor === recovery.actor &&
    d.clone === recovery.clone &&
    d.started === recovery.started
  );
}

function recoveredLedger(
  snapshot: LedgerSnapshot,
  recovery: Recovery,
): Ledger | string {
  const current = snapshot.canonical?.parsed;
  if (current?.kind !== "ledger") return ALREADY_SETTLED;
  const { ledger } = current;
  if (!sameDriver(ledger.driver, recovery) || ledger.driver.state !== "running")
    return ALREADY_SETTLED;
  if (newerClaim(snapshot.claims, recovery.floor, recovery.clone) !== null)
    return "a newer takeover claim owns the drive ledger";
  return closedLedger(ledger, snapshot.maxGeneration + 1, recovery.terminal);
}

function closedLedger(
  ledger: Ledger,
  generation: number,
  terminal: Recovery["terminal"],
): Ledger {
  return {
    ...ledger,
    generation,
    phase: terminal?.phase ?? "interrupted",
    driver: {
      ...ledger.driver,
      state: "stopped",
      heartbeat: currentIso(),
      ...(terminal === undefined ? {} : { exit: terminal.exit }),
      ...(terminal?.personStop === undefined
        ? {}
        : { personStop: terminal.personStop }),
    },
    narrative: [
      ...ledger.narrative.slice(-19),
      terminal === undefined
        ? "recovered an interrupted local drive"
        : "recovered the local drive's recorded stop",
    ],
  };
}

/** Persist the evidence before the first write can create a running ledger. */
export async function recordLocalLedgerStart(
  stateDir: string,
  pr: string,
  ledger: Ledger,
  floor: number,
): Promise<ForgeWrite> {
  const local = localLoop(stateDir, pr);
  const { actor, clone: driverClone, started } = ledger.driver;
  if (
    local?.lease.pid !== process.pid ||
    started === undefined ||
    local.lease.actor !== actor
  )
    return {
      ok: false,
      reason: "the local drive does not own its recovery record",
    };
  const recovery: Recovery = {
    actor,
    clone: driverClone,
    started,
    nonce: String(local.generation),
    process: {
      pid: local.lease.pid,
      start: local.lease.start,
      host: local.lease.host,
      hostId: local.lease.hostId,
      bootId: local.lease.bootId,
    },
    floor,
  };
  await startDriverObservation(stateDir, pr, started, null, recovery.nonce);
  const { db, clone } = driveDb(stateDir);
  const put = db.run(
    "UPDATE local_loops SET recovery = ? WHERE clone = ? AND pr = ? AND driver_generation = ? AND recovery IS NULL",
    [JSON.stringify(recovery), clone, pr, local.generation],
  );
  if (put.changes === 1) return { ok: true };
  removeDriverObservation(stateDir, pr, started);
  return {
    ok: false,
    reason: "the local drive could not register its ledger acquisition",
  };
}

/** Keep an exact ending for retry if the terminal forge write is refused. */
export function recordLocalLedgerEnd(
  stateDir: string,
  pr: string,
  ledger: Ledger,
): void {
  const recovery = readRecovery(stateDir, pr);
  const { exit, personStop } = ledger.driver;
  if (
    recovery === null ||
    !sameDriver(ledger.driver, recovery) ||
    exit === undefined
  )
    return;
  const { db, clone } = driveDb(stateDir);
  db.run(
    "UPDATE local_loops SET recovery = ? WHERE clone = ? AND pr = ? AND recovery = ?",
    [
      JSON.stringify({
        ...recovery,
        terminal: { phase: ledger.phase, exit, personStop },
      }),
      clone,
      pr,
      JSON.stringify(recovery),
    ],
  );
}

export function forgetSettledLocalLedger(
  stateDir: string,
  pr: string,
  ledger: Ledger,
): void {
  const recovery = readRecovery(stateDir, pr);
  if (recovery !== null && sameDriver(ledger.driver, recovery))
    forgetRecovery(stateDir, pr, recovery);
}

/** The process can be gone while its final write is still owed. */
export function localLedgerPending(
  stateDir: string,
  pr: string,
  generation: number,
): boolean {
  return readRecovery(stateDir, pr)?.nonce === String(generation);
}

/** Observe the independently running agent and await its tree on a signal. */
export async function runLocalRoundAgent(
  argv: string[],
  options: RunOptions | undefined,
  unconfirmed: () => void,
): Promise<RunResult> {
  const { signal } = options ?? {};
  let handle: RunHandle | undefined;
  let stopped: Promise<boolean> | undefined;
  const stop = () => {
    stopped ??= handle
      ?.stop()
      .catch((error: unknown) => {
        swallow(error, "could not witness the local round ending");
        return false;
      })
      .then((gone) => {
        if (!gone) unconfirmed();
        return gone;
      });
  };
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const result = await runObservedPass(argv, {
      ...options,
      onSpawn: (child) => {
        handle = child;
        if (signal?.aborted) stop();
      },
    });
    if (result.timedOut) stop();
    if (stopped !== undefined && !(await stopped))
      throw new JigError(
        "process-liveness",
        "the local round's process tree did not confirm exit",
      );
    return result;
  } finally {
    signal?.removeEventListener("abort", stop);
    await stopped;
  }
}
