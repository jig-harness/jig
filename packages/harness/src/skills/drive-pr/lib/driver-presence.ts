/**
 * Whether a drive ledger's running driver is gone from this host, read
 * without writing anything: for a reader outside the clone that drove it,
 * which takes such a drive over at once only where this host shows its
 * driver's run ended. The run is found in this machine's drive
 * database by the ledger's clone key, pull request and acquisition time, and
 * shown ended by the evidence recovery itself accepts (`ledger-stop.ts`): a
 * released witness whose driver pid no longer runs, or the acquisition's
 * persisted observations showing the driver and every observed or
 * registered pass gone (`driver-observation.ts`). A driver whose lock claim
 * still reads alive is `present`. A run whose pull-request lock its driver
 * still holds is also `gone` once that holder is proved dead on this host
 * (`holderGone`: same host and boot, judged by its recorded identity), the
 * lock retains no pass `drive.ts`'s own admission would refuse
 * (`pendingPassFault`), and a complete listing of this user's processes
 * shows none working in the run's tree, where every pass of the drive works.
 * Any process working there, a shell or a terminal left open in the tree
 * included, keeps it `unknown`: a false hold, never a false release.
 * Anything else is `unknown`.
 *
 * The caller opens the database read-only (`READ_ONLY_ENV`), so a read never
 * migrates another clone's rows or reads its state directory in.
 */
import {
  cwdHolders,
  type ProbeRun,
} from "../../../../../../plugin/shared/process-cwd.ts";
import { localRunner } from "../../../../../../plugin/shared/orca-workspace/runner.ts";
import { observedDriverGone } from "./driver-observation.ts";
import {
  type Claim,
  claimAlive,
  holderGone,
  inspectLock,
  prLockName,
} from "./driver/locks.ts";
import {
  fallbackPendingPass,
  pendingPassFault,
  pendingPassOf,
} from "./driver/pending-pass-record.ts";
import { type DriverRecord, readDriverRecord } from "./ledger-stop.ts";
import { readLockRow } from "./state/lock.ts";
import { pidAlive } from "../../../../../../plugin/shared/drive/proc.ts";
import { driveDb, driveDbReadiness } from "./state/db.ts";
import { stateDirOfClone } from "./state/store.ts";

export interface Presence {
  /** `retained`: its driver ended keeping its locks, since a pass may still act. */
  verdict: "gone" | "present" | "retained" | "unknown";
  why: string;
}

/** The run a ledger names: its pull request, its clone's key and its acquisition time. */
export interface RecordedRun {
  pr: string;
  clone: string;
  started: string;
}

/** The run `driver-presence.ts`'s arguments name (`<PR> <clone key> <started>`); `null` when they name none. */
export function recordedRun(argv: readonly string[]): RecordedRun | null {
  const [pr = "", clone = "", started = ""] = argv;
  // The clone key names a state directory: one path component, never `.` or `..`.
  const key = /^[\w.-]+$/.test(clone) && clone !== "." && clone !== "..";
  return argv.length === 3 && /^[1-9]\d*$/.test(pr) && key && started !== ""
    ? { pr, clone, started }
    : null;
}

/** How long the listing of this user's processes' working directories may take. */
const LISTING_TIMEOUT_MS = 30_000;

/** The listing of this user's processes' working directories, run on this host. */
const localListing: ProbeRun = (argv, cwd) =>
  localRunner(argv, {
    timeoutMs: LISTING_TIMEOUT_MS,
    ...(cwd === undefined ? {} : { cwd }),
  });

/** What this host shows of the driver run `run` names, from the state directory of its clone under this machine's root unless `stateDir` names another; `listing` reads which processes work in its tree. */
export async function driverPresence(
  run: RecordedRun,
  stateDir = stateDirOfClone(run.clone),
  listing: ProbeRun = localListing,
): Promise<Presence> {
  const unread = unreadDatabase(stateDir);
  if (unread !== null) return { verdict: "unknown", why: unread };
  const record = readDriverRecord(stateDir, run.pr);
  if (record === null || record.started !== run.started)
    return {
      verdict: "unknown",
      why: `this host's drive database holds no record of the driver's run started ${run.started} in clone ${run.clone}`,
    };
  if (record.released === true) return releasedPresence(record);
  if (record.retained !== undefined)
    return {
      verdict: "retained",
      why: `its driver ended and kept its locks: ${record.retained}`,
    };
  if (await observedDriverGone(stateDir, run.pr, record))
    return {
      verdict: "gone",
      why: `its driver (pid ${record.pid}) and every pass it observed or registered are gone`,
    };
  return await heldPresence(stateDir, run, record, listing);
}

/** Why this host's drive database cannot be read without writing; `null` when it can. */
function unreadDatabase(stateDir: string): string | null {
  const ready = driveDbReadiness(stateDir);
  if (ready.state === "current") return null;
  return ready.state === "absent"
    ? "this host has no drive database, so it holds no record of the driver's run"
    : `this host's drive database cannot be read without writing: ${ready.reason}`;
}

/** A driver that released its locks: gone once its pid no longer runs, as recovery reads it. */
function releasedPresence(record: DriverRecord): Presence {
  return pidAlive(record.pid, record.host)
    ? {
        verdict: "present",
        why: `its driver released its locks, and its pid ${record.pid} still runs`,
      }
    : {
        verdict: "gone",
        why: `its driver released its locks, and its pid ${record.pid} no longer runs`,
      };
}

/** A driver whose run no observation shows ended: present while its lock claim reads alive, gone once its holder is proved dead with no process in its tree, else unknown. */
async function heldPresence(
  stateDir: string,
  run: RecordedRun,
  record: DriverRecord,
  listing: ProbeRun,
): Promise<Presence> {
  const claim = inspectLock(stateDir, prLockName(run.pr));
  const held = claim !== null && claim.diag?.started === run.started;
  if (held && claimAlive(claim))
    return {
      verdict: "present",
      why: `its driver (pid ${claim.pid}) still holds the pull request's lock`,
    };
  const unobserved = `its driver (pid ${record.pid}) left no complete observation of its passes that shows them gone`;
  if (!held || !holderGone(claim))
    return { verdict: "unknown", why: unobserved };
  const retained = await retainedPass(stateDir, run.pr);
  if (retained !== null)
    return {
      verdict: "unknown",
      why: `its driver's lock (holder pid ${claim.pid}) retains a pass not witnessed gone: ${retained}`,
    };
  return deadHolderPresence(claim, record, listing);
}

/**
 * Why the pull request's lock still protects a pass its driver recorded as
 * pending (on the lock row, or in the fallback witness of that acquisition),
 * as `drive.ts`'s own admission reads it (`pendingPassFault`); `null` when it
 * records none, or the original host and namespace show that pass gone.
 */
async function retainedPass(
  stateDir: string,
  pr: string,
): Promise<string | null> {
  const row = readLockRow(driveDb(stateDir), prLockName(pr));
  if (row === null) return null;
  const fallback = fallbackPendingPass({ stateDir, nonce: row.token });
  if (pendingPassOf(row) === null && fallback === null) return null;
  return pendingPassFault(row, fallback);
}

/** A lock holder proved dead on this host: gone once no process works in the run's tree, else unknown with why. */
function deadHolderPresence(
  claim: Claim,
  record: DriverRecord,
  listing: ProbeRun,
): Presence {
  const dead = `its driver's lock holder (pid ${claim.pid}) is gone on this host, judged by its recorded identity`;
  const answer = cwdHolders(listing, record.worktree);
  if ("unknown" in answer)
    return {
      verdict: "unknown",
      why: `${dead}, but whether a pass still works in its tree ${record.worktree} cannot be told: ${answer.unknown}`,
    };
  if (answer.pids.length > 0)
    return {
      verdict: "unknown",
      why: `${dead}, but process ${answer.pids.join(", ")} works in its tree ${record.worktree}`,
    };
  return {
    verdict: "gone",
    why: `${dead}, and no process works in its tree ${record.worktree}`,
  };
}
