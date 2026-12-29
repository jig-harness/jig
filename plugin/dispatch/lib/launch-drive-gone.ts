/**
 * A drive launch (a re-arm or a takeover) held for want of a cleanup witness
 * whose recorded processes (its wrapper, supervisor and stage child) are all
 * judged gone on this host: the record reads as died, and gives its stage and
 * its account's slot back, once this host also shows that nothing of the
 * drive outlived them. A drive's driver can own passes outside the
 * supervisor's process group, and a driver can outlive the launch that
 * started it, so the recorded processes alone do not say the drive ended;
 * two further reads do:
 *
 * - no live driver on this host holds the record's pull request or works its
 *   workspace (the drive database's pull-request locks, `liveHostDrivers`);
 * - no process of this user has its working directory in the workspace (one
 *   complete scan, `shared/process-cwd.ts`), where every pass of the drive
 *   works.
 *
 * A read that fails or cannot answer completely keeps the record holding, as
 * does a record with no workspace to scan, and its reason then says what was
 * found or why the check could not decide. Any process working in the
 * workspace holds it, an interactive shell or a terminal left open there
 * included: a false hold a person clears, never a false release. Both reads
 * are made only when a candidate record exists, and once for all of them.
 */
import { possibleHostDrivers } from "../../skills/drive-pr/scripts/lib/driver/host-drivers.ts";
import type { HostDriver } from "../../skills/drive-pr/scripts/lib/driver/host-drivers.ts";
import type { Outcome } from "../../shared/outcome.ts";
import { type CwdScan, holdersIn, scanCwds } from "../../shared/process-cwd.ts";
import { isDrive } from "./launch-kind.ts";
import {
  UNCERTAIN_CLEANUP,
  UNCONFIRMED_CLEANUP,
} from "./launch-supervision.ts";
import type { LaunchRecord, LaunchState, ReadRecord } from "./launches.ts";
import { localProbe } from "./runtime/local-probe.ts";

/** What a drive launch's death is read beside: the host's live drivers and one scan of its processes' working directories. */
export interface HostWitness {
  drivers: () => Outcome<readonly HostDriver[], "unreadable">;
  scan: () => Promise<CwdScan>;
}

/** The longest the working-directory scan may take, in seconds. */
const SCAN_TIMEOUT_SEC = 30;

/** This host's reads. */
export const hostWitness: HostWitness = {
  drivers: () => possibleHostDrivers(),
  scan: () =>
    scanCwds(localProbe(SCAN_TIMEOUT_SEC), {
      deadlineMs: SCAN_TIMEOUT_SEC * 1000,
    }),
};

/** Why a drive launch whose processes and drive are all gone reads as died. */
export const DRIVE_GONE =
  "its wrapper, supervisor and stage process are all gone on this host, no live driver holds its pull request and no process works in its workspace";

type Unknown = Extract<LaunchState, { kind: "unknown" }>;

/**
 * Whether a drive launch is held only because no cleanup witness covers
 * processes it may have left: every recorded process judged gone on this
 * host, none alive, none unjudged, and no wall left unrecorded.
 */
function candidate(state: LaunchState, record: LaunchRecord): state is Unknown {
  if (
    !isDrive(record) ||
    record.workspace === null ||
    state.kind !== "unknown" ||
    state.liveProcess !== undefined ||
    state.wallUnrecorded === true
  )
    return false;
  if (state.reason === UNCONFIRMED_CLEANUP) return state.unjudged !== true;
  return (
    state.reason === UNCERTAIN_CLEANUP && state.recordedProcessesGone === true
  );
}

/** Whether a path is `top` or under it. */
function within(path: string, top: string): boolean {
  return path === top || path.startsWith(top.endsWith("/") ? top : `${top}/`);
}

/** What this host shows is left of a record's drive: nothing, what may still run, or why that could not be read. */
type Left = { nothing: true } | { running: string } | { unread: string };

/** What is left of the record's drive: a live driver of its pull request or in its workspace, a process working there, or nothing. */
function leftOf(
  record: LaunchRecord,
  drivers: Outcome<readonly HostDriver[], "unreadable">,
  scan: CwdScan,
): Left {
  const path = record.workspace?.path;
  if (path === undefined) return { unread: "it names no workspace" };
  if (!drivers.ok) return { unread: drivers.failure.reason };
  const live = drivers.value.find(
    (d) =>
      d.pr === record.pr || (d.worktree !== null && within(d.worktree, path)),
  );
  if (live !== undefined)
    return {
      running: `driver pid ${live.pid} of pull request ${live.pr} works ${live.worktree ?? "an unrecorded tree"}`,
    };
  const working = holdersIn(scan, path);
  if ("unknown" in working) return { unread: working.unknown };
  return working.pids.length === 0
    ? { nothing: true }
    : {
        running: `process ${working.pids.join(", ")} works in its workspace`,
      };
}

/** A candidate's state once its drive was looked for: died where nothing is left, else still unknown, with what was found. */
function judged(state: Unknown, left: Left): LaunchState {
  if ("nothing" in left)
    return { kind: "died", reason: DRIVE_GONE, process: state.process };
  const why =
    "running" in left
      ? `its drive may still run: ${left.running}`
      : `whether its drive ended could not be read: ${left.unread}`;
  return { ...state, reason: `${state.reason}; ${why}` };
}

/** The records, with each drive launch the host shows ended read as died; the host is read only when a candidate exists, and a candidate that still holds says why. */
export async function witnessDriveDeaths(
  records: ReadRecord[],
  witness: HostWitness = hostWitness,
): Promise<ReadRecord[]> {
  if (!records.some((r) => candidate(r.state, r.record))) return records;
  const drivers = witness.drivers();
  const scan: CwdScan = drivers.ok
    ? await witness.scan()
    : { unknown: drivers.failure.reason };
  return records.map((r) =>
    candidate(r.state, r.record)
      ? { ...r, state: judged(r.state, leftOf(r.record, drivers, scan)) }
      : r,
  );
}
