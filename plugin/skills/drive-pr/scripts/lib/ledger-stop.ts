import { reserveDeadDriver } from "./driver-recovery.ts";
import { retainDriverWitness } from "./ledger-stop-retention.ts";
import {
  recoverObservedDriver,
  removeDriverObservation,
} from "./driver-observation.ts";
/**
 * Mark a stopped driver's ledger from outside it: --stop after captured
 * work exits, --doctor from a released witness, or crash recovery from
 * acquisition-bound observations of the cooperative pass's identities and
 * groups. Witnesses persist before forge writes, so failed writes retry.
 * A bare stale lock proves nothing about a detached pass. Missing, pending
 * or uncertain observations leave the ledger running for inspection.
 *
 * Guarded so it never overwrites a successor: the ledger is marked only
 * while it still names that acquisition (its working tree, its clone and,
 * where recorded, its run), with no claim in force from another
 * clone past its recorded position (`ledgerOfStoppedDriver`). An operator
 * stop or a pending CI exit can finish a stop already published. Any other
 * ledger is left as it is, and stderr says so. The write itself goes
 * through `drive-state.ts handoff` under a driver variable naming the
 * stopped driver, the path every ledger write takes.
 */
import { personStopFor } from "./state/person-stop.ts";
import { swallow } from "../../../../shared/errors.ts";
import type { ClaimDiag } from "./claim.ts";
import { inspectLock, prLockName } from "./driver/locks.ts";
import { DRIVE_EXIT } from "./status/terminal-states.ts";
import { driveState } from "./driver/paths.ts";
import { labelDrive } from "./driver/state-labels.ts";
import { stopKey } from "../../../../shared/pr-labels/blocked.ts";
import {
  helperTimeoutSeconds,
  pidAlive,
  run,
  tsArgv,
} from "../../../../shared/drive/proc.ts";
import { worktreePathKey } from "./state/actor.ts";
import { driveDb, inTransaction } from "./state/db.ts";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  leaseRef,
  treeLeaseRef,
  readLease,
  readTreeLease,
  removeLease,
  removeTreeLease,
} from "./state/lease.ts";
import { ledgerOfStoppedDriver, retainedReason } from "./state/ledger.ts";
import { readLedgerSnapshot, resolveLogin } from "./state/ledger-forge.ts";
import {
  HANDOFF_TELLS_REFUSED,
  LEDGER_REFUSED_EXIT,
  LEDGER_DRIVER_ENV,
  type LedgerDriverEnv,
  cloneId,
} from "./state/ledger-mirror.ts";

/** The plugin's trusted Bun configuration: recovery runs in a consumer checkout that must not choose its own startup. */
const TRUSTED_BUNFIG = fileURLToPath(
  new URL("../../../../runtime/bunfig.toml", import.meta.url),
);

function trustedTsArgv(script: string, args: string[]): string[] {
  const argv = tsArgv(script, args);
  return [
    ...argv.slice(0, 1),
    "--no-env-file",
    `--config=${TRUSTED_BUNFIG}`,
    ...argv.slice(1),
  ];
}

/**
 * A running driver's acquisition, kept beside the state outside its locks:
 * a stop by signal releases the lock, and with it the evidence a recovery
 * reads, so this record is what `--stop` and `--doctor` recover from then.
 * Written once the driver owns the ledger, marked `released` as the driver
 * releases its locks, and retained while its CI hold still needs that witness.
 * Otherwise removed once its stopped ledger is written or the
 * drive is taken over.
 */
export interface DriverRecord {
  worktree: string;
  started: string;
  pid: number;
  host: string;
  /** Its pass tree was witnessed gone: by the driver, or by `--stop`. */
  released?: true;
  personStop?: { at: string; reason: string };
  /** It ended keeping its locks, since a pass may still act, and its ledger was not told so: the reason kept for the next recovery to publish. */
  retained?: string;
}

/** Write an acquisition, keeping a same-acquisition stop recorded during startup. */
export function writeDriverRecord(
  stateDir: string,
  pr: string,
  record: DriverRecord,
): void {
  const drive = driveDb(stateDir);
  drive.db.run(
    `INSERT INTO driver_records (clone, pr, worktree, started, pid, host, released, person_stop, retained)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (clone, pr) DO UPDATE SET
       worktree = excluded.worktree, started = excluded.started,
       pid = excluded.pid, host = excluded.host, released = excluded.released,
       pending_exit = CASE WHEN driver_records.started = excluded.started
         THEN driver_records.pending_exit ELSE NULL END,
       retained = CASE WHEN driver_records.started = excluded.started
         THEN COALESCE(excluded.retained, driver_records.retained) ELSE NULL END,
       person_stop = CASE WHEN driver_records.started = excluded.started
         THEN COALESCE(excluded.person_stop, driver_records.person_stop)
         ELSE excluded.person_stop END`,
    [
      drive.clone,
      pr,
      record.worktree,
      record.started,
      record.pid,
      record.host,
      record.released === true ? 1 : 0,
      record.personStop === undefined
        ? null
        : JSON.stringify(record.personStop),
      record.retained ?? null,
    ],
  );
}

/** Save a final exit for recovery, only on the acquisition that computed it. */
export function recordPendingExit(
  stateDir: string,
  pr: string,
  started: string,
  exit: number,
): boolean {
  const { db, clone } = driveDb(stateDir);
  return (
    db.run(
      "UPDATE driver_records SET pending_exit = ? WHERE clone = ? AND pr = ? AND started = ?",
      [exit, clone, pr, started],
    ).changes === 1
  );
}

/** Keep a retained decision for the next recovery to publish, on the acquisition that kept its locks. */
export function recordRetained(
  stateDir: string,
  pr: string,
  started: string,
  why: string,
): boolean {
  const { db, clone } = driveDb(stateDir);
  return (
    db.run(
      "UPDATE driver_records SET retained = ? WHERE clone = ? AND pr = ? AND started = ?",
      [why, clone, pr, started],
    ).changes === 1
  );
}

/** Keep the retained decision for the next recovery to publish, returning whether this acquisition's record took it; reports when the record is gone. */
export function rememberRetained(
  stateDir: string,
  pr: string,
  started: string,
  why: string,
): boolean {
  if (started === "") return false;
  if (recordRetained(stateDir, pr, started, why)) return true;
  console.error(
    `ledger: PR #${pr}'s retained decision could not be saved because this acquisition's driver record is absent.`,
  );
  return false;
}

/** Drop a retained decision a published ledger has made moot. */
export function forgetRetained(
  stateDir: string,
  pr: string,
  started: string,
): void {
  if (started === "") return;
  const drive = driveDb(stateDir);
  drive.db.run(
    "UPDATE driver_records SET retained = NULL WHERE clone = ? AND pr = ? AND started = ?",
    [drive.clone, pr, started],
  );
}

/** Keep a stop for recovery, reporting when this acquisition's record is gone. */
export function rememberPendingExit(
  stateDir: string,
  pr: string,
  started: string,
  code: number,
): void {
  if (started !== "" && !recordPendingExit(stateDir, pr, started, code))
    console.error(
      `ledger: PR #${pr}'s final exit could not be saved because this acquisition's driver record is absent.`,
    );
}

/** Drop a pending exit a stop's own last write has now published. */
export function forgetPendingExit(
  stateDir: string,
  pr: string,
  started: string,
): void {
  if (started === "") return;
  const drive = driveDb(stateDir);
  drive.db.run(
    "UPDATE driver_records SET pending_exit = NULL WHERE clone = ? AND pr = ? AND started = ?",
    [drive.clone, pr, started],
  );
}

/** Remove this acquisition; normal cleanup retains operator intent that its payload may have missed. */
export function removeDriverRecord(
  stateDir: string,
  pr: string,
  started: string,
  keepPendingStop = false,
): void {
  if (retainDriverWitness(stateDir, pr)) return;
  removeDriverObservation(stateDir, pr, started);
  const drive = driveDb(stateDir);
  drive.db.run(
    "DELETE FROM driver_records WHERE clone = ? AND pr = ? AND started = ? AND (? = 0 OR person_stop IS NULL)",
    [drive.clone, pr, started, keepPendingStop ? 1 : 0],
  );
}

/**
 * Settle a recovered acquisition: drop its record only while the person stop it
 * published is still the one on the record. A stop marked after the payload was
 * built is not on the ledger, so the record stays and the recovery is unsettled.
 */
export function removeSettledRecord(
  stateDir: string,
  pr: string,
  record: DriverRecord,
): Settlement {
  if (retainDriverWitness(stateDir, pr)) return "settled";
  removeDriverObservation(stateDir, pr, record.started);
  const drive = driveDb(stateDir);
  const published =
    record.personStop === undefined ? null : JSON.stringify(record.personStop);
  drive.db.run(
    "DELETE FROM driver_records WHERE clone = ? AND pr = ? AND started = ? AND person_stop IS ?",
    [drive.clone, pr, record.started, published],
  );
  const left = readDriverRecord(stateDir, pr);
  return left !== null && left.started === record.started
    ? "unsettled"
    : "settled";
}

/**
 * Mark the driver record of `pr` released, while it is still the one started
 * at `started`: the driver gave its locks back, so `--stop` and `--doctor`
 * may mark its ledger stopped.
 */
export function markDriverRecordReleased(
  stateDir: string,
  pr: string,
  started: string,
): void {
  try {
    const drive = driveDb(stateDir);
    drive.db.run(
      "UPDATE driver_records SET released = 1 WHERE clone = ? AND pr = ? AND started = ?",
      [drive.clone, pr, started],
    );
    removeDriverObservation(stateDir, pr, started);
  } catch (err) {
    swallow(err, "the driver record could not be marked released");
  }
}

interface DriverRecordRow {
  pr: string;
  worktree: string;
  started: string;
  pid: number;
  host: string;
  released: number;
  person_stop: string | null;
  retained: string | null;
}

function recordOf(row: DriverRecordRow): DriverRecord {
  return {
    worktree: row.worktree,
    started: row.started,
    pid: row.pid,
    host: row.host,
    ...(row.released === 1 ? { released: true as const } : {}),
    ...(row.person_stop === null
      ? {}
      : { personStop: JSON.parse(row.person_stop) }),
    ...(row.retained === null ? {} : { retained: row.retained }),
  };
}

export function readDriverRecord(
  stateDir: string,
  pr: string,
): DriverRecord | null {
  const drive = driveDb(stateDir);
  const row = drive.db
    .query("SELECT * FROM driver_records WHERE clone = ? AND pr = ?")
    .get(drive.clone, pr) as DriverRecordRow | null;
  return row === null ? null : recordOf(row);
}

/** `settled`: the ledger is marked stopped (the record may stay as a retained CI-hold witness); `unsettled`: a write is still owed. */
export type Settlement = "settled" | "unsettled";

/**
 * How a doctor run asks who the forge client is. A single recovery (a
 * person's `--stop`) asks the client and goes on without a login when it
 * cannot say. A doctor run asks once for everything it does (the recovery
 * of every record and the diagnosis of every CI hold), and a client that
 * cannot say is one it does not read comments through either: the work waits
 * for a later run, which asks again, instead of each record or hold sending
 * the same failing calls.
 */
export interface LoginAsk {
  login: () => Promise<string | null>;
  /** Whether a recovery that gets no login stops before it reads. */
  required: boolean;
}

/** A run's one ask, which also says whether the client declined to name a login. */
export interface RunLoginAsk extends LoginAsk {
  /** Whether the question was asked and the client named no login. */
  refused: () => boolean;
}

const SINGLE_RECOVERY_ASK: LoginAsk = {
  login: resolveLogin,
  required: false,
};

/** `--doctor`'s exit when the forge client named no login. */
const NO_LOGIN_EXIT = 4;

/** The run's one failing call has been sent: say so once, print nothing on standard output and name the reason as the exit. */
export function refuseNoLogin(): number {
  console.error(
    "doctor: the forge client names no login (no credential, or it cannot answer), so no comment was read and no leftover record or CI hold was settled or diagnosed against its ledger: that question was the run's only forge call. Give the client a login and run it again.",
  );
  return NO_LOGIN_EXIT;
}

/** A run's ask: one question, its answer (a refusal included) for every record and hold. */
export function askedOnce(): RunLoginAsk {
  let asked: Promise<string | null> | undefined;
  let refused = false;
  return {
    login: () =>
      (asked ??= resolveLogin().then((login) => {
        refused = login === null;
        return login;
      })),
    required: true,
    refused: () => refused,
  };
}

/**
 * Publish the retained decision a driver kept on this host when its own write
 * did not land, while the ledger still names that driver running: `done` when
 * it landed or nothing is left to write, `retry` when the forge did not
 * answer.
 */
async function publishRetained(
  stateDir: string,
  pr: string,
  record: DriverRecord,
  ask: LoginAsk,
): Promise<"done" | "retry"> {
  if (record.retained === undefined) return "done";
  const who = {
    actor: `wt-${worktreePathKey(record.worktree)}`,
    clone: cloneId(stateDir),
    started: record.started,
  };
  const login = await ask.login();
  if (login === null && ask.required) return "retry";
  const snapshot = await readLedgerSnapshot(pr, login);
  if (typeof snapshot === "string") {
    console.error(`ledger: PR #${pr}'s ledger did not read: ${snapshot}.`);
    return "retry";
  }
  const found = stoppedDriver(snapshot, who, false, true);
  if (stoppedLedgerIsClaimed(pr, snapshot, found)) return "done";
  if (found.ledger.driver.state !== "running") return "done";
  if (retainedReason(found.ledger.driver) !== null) return "done";
  const recoverySession = randomUUID();
  const env = recoveryEnvironment(stateDir, record.worktree, recoverySession);
  const driver: LedgerDriverEnv = {
    ...who,
    login,
    floor: found.ledger.driver.position ?? null,
    claim: found.own,
    started: record.started,
    retained: record.retained,
  };
  try {
    const result = await publishRetainedLedger(pr, env, driver);
    if (result !== 0 && result !== LEDGER_REFUSED_EXIT) {
      console.error(
        `ledger: PR #${pr}'s retained decision was not published (drive-state.ts handoff exited ${result}).`,
      );
      return "retry";
    }
    return "done";
  } finally {
    releaseRecoveryLeases(stateDir, pr, who, recoverySession);
  }
}

/**
 * The recovery from a driver record: when its pass tree was witnessed gone
 * and its driver is gone, mark its ledger stopped, guarded, and drop the
 * record once nothing is left to do. A lock the driver left behind is no
 * obstacle once the record carries the witness.
 */
export async function recoverFromDriverRecord(
  stateDir: string,
  pr: string,
  lock: { diag: { started: string } | null },
  acquired?: string,
  ask: LoginAsk = SINGLE_RECOVERY_ASK,
): Promise<Settlement> {
  const record = readDriverRecord(stateDir, pr);
  if (record === null) return "settled";
  // A successor replaced the acquisition the caller marked: settling it would leave the marked acquisition's stop unpublished.
  if (acquired !== undefined && record.started !== acquired) return "unsettled";
  if (record.released !== true) {
    let outcome: Settlement = "unsettled";
    if (
      await recoverObservedDriver(stateDir, pr, record, async () => {
        markDriverRecordReleased(stateDir, pr, record.started);
        if (
          (await markLedgerStopped(stateDir, pr, record, null, ask)) === "done"
        ) {
          outcome = removeSettledRecord(stateDir, pr, record);
        }
      })
    )
      return outcome;
    if (lock.diag?.started === record.started) {
      if (
        record.retained !== undefined &&
        (await publishRetained(stateDir, pr, record, ask)) === "done"
      )
        forgetRetained(stateDir, pr, record.started);
      return "unsettled";
    }
    console.error(
      `ledger: PR #${pr}'s ledger is left running: its driver (started ${record.started}) did not release its locks, so a pass it could not witness gone may still act.`,
    );
    return "unsettled";
  }
  if (pidAlive(record.pid, record.host)) return "unsettled";
  let outcome: Settlement = "unsettled";
  await reserveDeadDriver(stateDir, pr, record, async () => {
    if ((await markLedgerStopped(stateDir, pr, record, null, ask)) === "done") {
      outcome = removeSettledRecord(stateDir, pr, record);
    }
  });
  return outcome;
}

/** `--doctor`'s sweep of the driver records no lock row covers. */
async function recoverDriverRecords(
  stateDir: string,
  skip: (pr: string) => boolean,
  ask: LoginAsk,
): Promise<void> {
  const drive = driveDb(stateDir);
  const prs = (
    drive.db
      .query("SELECT pr FROM driver_records WHERE clone = ? ORDER BY pr")
      .all(drive.clone) as { pr: string }[]
  ).map((r) => r.pr);
  for (const pr of prs) {
    if (skip(pr)) continue;
    const claim = inspectLock(stateDir, prLockName(pr));
    await recoverFromDriverRecord(
      stateDir,
      pr,
      { diag: claim?.diag ?? null },
      undefined,
      ask,
    );
  }
}

/** The stopped driver's tree and acquisition, as a lock or a record names them. */
type StoppedDiag = Pick<ClaimDiag, "worktree" | "started">;
type StoppedLedger = Exclude<
  ReturnType<typeof ledgerOfStoppedDriver>,
  { why: string }
>;

type StoppedLedgerRead = {
  found: ReturnType<typeof ledgerOfStoppedDriver> | null;
  failed: boolean;
};

function stoppedDriver(
  snapshot: Exclude<Awaited<ReturnType<typeof readLedgerSnapshot>>, string>,
  who: { actor: string; clone: string; started: string },
  byPerson: boolean,
  pending: boolean,
) {
  return ledgerOfStoppedDriver(snapshot, who, byPerson || pending);
}

function stoppedDriverEnv(
  who: { actor: string; clone: string; started: string },
  login: string | null,
  found: StoppedLedger,
  exit: number | null,
  pending: boolean,
): LedgerDriverEnv {
  const driver: LedgerDriverEnv = {
    ...who,
    login,
    floor: found.ledger.driver.position ?? null,
    claim: found.own,
    stopped: exit,
    recovering: true,
  };
  if (pending) driver.pending = true;
  return driver;
}

async function readStoppedLedger(
  pr: string,
  login: string | null,
  who: { actor: string; clone: string; started: string },
): Promise<StoppedLedgerRead> {
  const snapshot = await readLedgerSnapshot(pr, login);
  if (typeof snapshot !== "string")
    return { found: stoppedDriver(snapshot, who, true, false), failed: false };
  console.error(
    `ledger: PR #${pr}'s stopped label ownership did not read: ${snapshot}.`,
  );
  return { found: null, failed: true };
}

async function labelPublishedStop(
  stateDir: string,
  pr: string,
  diag: StoppedDiag,
  exit: number | null,
  pending: boolean,
  login: string | null,
  who: { actor: string; clone: string; started: string },
  found: StoppedLedger,
): Promise<"done" | "retry"> {
  const publication = pending
    ? await readStoppedLedger(pr, login, who)
    : { found, failed: false };
  if (publication.found === null) return "retry";
  if ("why" in publication.found) return "done";
  const published = publication.found;
  let ownershipReadFailed = publication.failed;
  const byPerson =
    personStopFor(stateDir, pr, diag.started).personStop !== undefined;
  if (pending && exit === DRIVE_EXIT.CONVERGED && !byPerson) return "done";
  const label = await labelDrive(
    pr,
    {
      stopped: exit,
      byPerson,
      verifiedSha: published.ledger.verifiedSha,
      stop: stopKey(published.ledger.driver.started, published.ledger.round),
      parks: published.ledger.parked,
    },
    undefined,
    pending
      ? async () => {
          const fresh = await readStoppedLedger(pr, login, who);
          ownershipReadFailed ||= fresh.failed;
          return fresh.found !== null && !("why" in fresh.found);
        }
      : undefined,
  );
  return projectionOutcome(label, pending, ownershipReadFailed);
}

function projectionOutcome(
  label: Awaited<ReturnType<typeof labelDrive>>,
  pending: boolean,
  ownershipReadFailed: boolean,
): "done" | "retry" {
  if (!pending) return "done";
  if (ownershipReadFailed) return "retry";
  if (label?.write.outcome === "refused") return "retry";
  return label === null ? "retry" : "done";
}

function recoveryEnvironment(
  stateDir: string,
  worktree: string,
  recoverySession: string,
) {
  return {
    ...process.env,
    DRIVE_PR_STATE_DIR: stateDir,
    DRIVE_PR_WORKTREE: worktree,
    DRIVE_PR_SESSION: String(process.pid),
    DRIVE_PR_SESSION_STARTED: recoverySession,
  };
}

async function publishStoppedLedger(
  pr: string,
  exit: number | null,
  env: NodeJS.ProcessEnv,
  driver: LedgerDriverEnv,
): Promise<number> {
  const event = await run(trustedTsArgv(driveState, ["record-event", pr]), {
    stdin: JSON.stringify({ kind: "stop", cause: String(exit ?? "unknown") }),
    stdout: "ignore",
    stderr: "inherit",
    timeoutSec: helperTimeoutSeconds(),
    env,
  });
  if (event.code !== 0) return event.code;
  return await publishRetainedLedger(pr, env, driver);
}

async function publishRetainedLedger(
  pr: string,
  env: NodeJS.ProcessEnv,
  driver: LedgerDriverEnv,
): Promise<number> {
  return (
    await run(trustedTsArgv(driveState, ["handoff", pr]), {
      stdout: "ignore",
      stderr: "inherit",
      timeoutSec: helperTimeoutSeconds(),
      env: {
        ...env,
        [LEDGER_DRIVER_ENV]: JSON.stringify(driver),
        [HANDOFF_TELLS_REFUSED]: "1",
      },
    })
  ).code;
}

function releaseRecoveryLeases(
  stateDir: string,
  pr: string,
  who: { actor: string },
  recoverySession: string,
): void {
  inTransaction(driveDb(stateDir).db, () => {
    const ref = leaseRef(stateDir, pr, who.actor);
    const tree = treeLeaseRef(stateDir, who.actor);
    releaseSessionLease(ref, recoverySession);
    releaseTreeSessionLease(tree, pr, recoverySession);
  });
}

function releaseSessionLease(
  ref: ReturnType<typeof leaseRef>,
  recoverySession: string,
): void {
  const lease = readLease(ref);
  if (
    lease?.holder === "session" &&
    lease.pid === process.pid &&
    lease.host === hostname() &&
    lease.sessionStarted === recoverySession
  )
    removeLease(ref);
}

function releaseTreeSessionLease(
  tree: ReturnType<typeof treeLeaseRef>,
  pr: string,
  recoverySession: string,
): void {
  const held = readTreeLease(tree);
  if (
    held?.holder === "session" &&
    held.pid === process.pid &&
    held.host === hostname() &&
    held.pr === pr &&
    held.sessionStarted === recoverySession
  )
    removeTreeLease(tree);
}

async function stoppedLedgerSnapshot(pr: string, login: string | null) {
  const snapshot = await readLedgerSnapshot(pr, login);
  if (typeof snapshot !== "string") return snapshot;
  console.error(
    `ledger: PR #${pr}'s ledger was not marked stopped: ${snapshot}.`,
  );
  return null;
}

function stoppedLedgerIsClaimed(
  pr: string,
  snapshot: Exclude<Awaited<ReturnType<typeof readLedgerSnapshot>>, string>,
  found: ReturnType<typeof ledgerOfStoppedDriver>,
): found is { why: string } {
  if (!("why" in found)) return false;
  const parsed = snapshot.canonical?.parsed;
  if (parsed?.kind === "ledger" && parsed.ledger.driver.state === "running")
    console.error(`ledger: PR #${pr}'s ledger is left as it is: ${found.why}.`);
  return true;
}

/**
 * Mark PR `pr`'s ledger stopped for the driver `diag` names, guarded as the
 * module header says; `exit` is the exit it stopped with, `null` unknown.
 * `done` when nothing is left to do (marked, or not the driver's to mark),
 * `retry` when the forge did not answer.
 */
export async function markLedgerStopped(
  stateDir: string,
  pr: string,
  diag: StoppedDiag | null,
  exit: number | null,
  ask: LoginAsk = SINGLE_RECOVERY_ASK,
): Promise<"done" | "retry"> {
  if ((process.env.DRIVE_PR_LEDGER ?? "") === "off" || diag === null)
    return "done";
  if (diag.worktree === "") return "done";
  // Best-effort: the stop itself has already happened, and its exit stands.
  try {
    const { db, clone } = driveDb(stateDir);
    const pending =
      db
        .query<{ pending_exit: number | null }, [string, string, string]>(
          "SELECT pending_exit FROM driver_records WHERE clone = ? AND pr = ? AND started = ?",
        )
        .get(clone, pr, diag.started)?.pending_exit ?? null;
    return await markGuarded(
      stateDir,
      pr,
      diag,
      exit ?? pending,
      pending !== null,
      ask,
    );
  } catch (err) {
    console.error(
      `ledger: PR #${pr}'s ledger was not marked stopped: ${err instanceof Error ? err.message : String(err)}.`,
    );
    return "retry";
  }
}

async function markGuarded(
  stateDir: string,
  pr: string,
  diag: StoppedDiag,
  exit: number | null,
  pending: boolean,
  ask: LoginAsk,
): Promise<"done" | "retry"> {
  const who = {
    actor: `wt-${worktreePathKey(diag.worktree)}`,
    clone: cloneId(stateDir),
    started: diag.started,
  };
  const login = await ask.login();
  // The run says once that the client names no login; no comment is read.
  if (login === null && ask.required) return "retry";
  const snapshot = await stoppedLedgerSnapshot(pr, login);
  if (snapshot === null) return "retry";
  const byPerson =
    personStopFor(stateDir, pr, diag.started).personStop !== undefined;
  const found = stoppedDriver(snapshot, who, byPerson, pending);
  if (stoppedLedgerIsClaimed(pr, snapshot, found)) return "done";
  const driver = stoppedDriverEnv(who, login, found, exit, pending);
  const recoverySession = randomUUID();
  // Recovery owns a short-lived identity, never the interactive caller.
  const env = recoveryEnvironment(stateDir, diag.worktree, recoverySession);
  // The stop goes into the local state first, so the report reads this run's
  // end there (an earlier run's recorded exit would otherwise speak for it),
  // and the ledger built from that state carries it. A retry appends it
  // again, which changes nothing a report reads.
  try {
    const result = await publishStoppedLedger(pr, exit, env, driver);
    if (result !== 0 && result !== LEDGER_REFUSED_EXIT) {
      console.error(
        `ledger: PR #${pr}'s ledger was not marked stopped (drive-state.ts handoff exited ${result}).`,
      );
      return "retry";
    }
    // A write the guards refused has nothing left to write, and is not ours to label.
    if (result === LEDGER_REFUSED_EXIT) return "done";
    return labelPublishedStop(
      stateDir,
      pr,
      diag,
      exit,
      pending,
      login,
      who,
      found,
    );
  } finally {
    // A successor or an unrelated session must retain its admission.
    releaseRecoveryLeases(stateDir, pr, who, recoverySession);
  }
}

/**
 * Mark the ledger of the stopped driver `diag` names stopped, and drop its
 * driver record once nothing is left to do: for a driver whose captured
 * pass tree `--stop` witnessed gone. The witness is persisted on the record
 * first, so a write the forge refuses is retried by the next recovery.
 */
export async function settleStoppedDriver(
  stateDir: string,
  pr: string,
  diag: StoppedDiag | null,
): Promise<void> {
  if (diag === null) return;
  markDriverRecordReleased(stateDir, pr, diag.started);
  if ((await markLedgerStopped(stateDir, pr, diag, null)) === "done")
    removeDriverRecord(stateDir, pr, diag.started);
}

/**
 * `--stop`'s settlement of a driver that is gone: `witnessed`, its captured
 * pass tree was seen to exit, so its ledger is marked stopped; otherwise it
 * was already gone when `--stop` looked, nothing witnessed its pass, and only
 * a record the driver marked released settles it.
 */
export async function settleStop(
  stateDir: string,
  pr: string,
  lock: { diag: StoppedDiag | null },
  witnessed: boolean,
): Promise<void> {
  if (witnessed) await settleStoppedDriver(stateDir, pr, lock.diag);
  else await recoverIdleStop(stateDir, pr, lock);
}

/**
 * `--stop`'s recovery when no live driver holds PR `pr`'s lock: the driver
 * record a released driver left. A stale lock's own driver is no such
 * driver unless `--stop` witnessed its pass tree gone: it kept its locks.
 */
export async function recoverIdleStop(
  stateDir: string,
  pr: string,
  row: { diag: { started: string } | null },
  acquired?: string,
): Promise<Settlement> {
  return recoverFromDriverRecord(stateDir, pr, row, acquired);
}

/** `--doctor`'s recovery: every driver record a released driver left. */
export async function recoverStoppedLedgers(
  stateDir: string,
  ask: LoginAsk = askedOnce(),
  skip: (pr: string) => boolean = () => false,
): Promise<void> {
  await recoverDriverRecords(stateDir, skip, ask);
}
