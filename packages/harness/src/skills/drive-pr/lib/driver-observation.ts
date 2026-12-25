/** Durable observations of cooperative passes; unknown launch windows never authorize recovery. */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../../../../../plugin/shared/guards.ts";
import { log } from "../../../../../../plugin/shared/log.ts";
import {
  failureFields,
  swallow,
} from "../../../../../../plugin/shared/errors.ts";
import {
  captureIdentity,
  judge,
  thisHost,
  type ProcessIdentity,
} from "../../../../../../plugin/shared/liveness.ts";
import {
  processStartMs,
  processTable,
  type ProcessRow,
} from "../../../../../../plugin/shared/process-table.ts";
import { currentMs } from "../../../../../../plugin/shared/time.ts";
import { captureRegisteredProcessTrees } from "../../../../../../plugin/shared/process-tree.ts";
import { partitionProcessTree } from "../../../../../../plugin/shared/process-uncertainty.ts";
import { inspectLock, prLockName } from "./driver/locks.ts";
import { reserveDeadDriver } from "./driver-recovery.ts";
import {
  run,
  type RunOptions,
  type RunResult,
} from "../../../../../../plugin/shared/drive/proc.ts";

interface Observation {
  version: 1;
  nonce: string;
  started: string;
  driver: ProcessIdentity;
  registry: string | null;
  pending: boolean;
  uncertain: boolean;
  targets: Array<Pick<ProcessRow, "pid" | "start">>;
  groups: number[];
  /** This pass's process tree was captured or witnessed by its final snapshot. */
  passCaptured?: boolean;
  /** This pass's process tree could not be read whole. */
  passUncertain?: boolean;
}

/**
 * The current pass's process observation as its post-pass witness reads it:
 * the creation identities it saw while the pass ran, and whether that
 * observation is complete enough to witness the pass's remaining processes
 * gone. A pass that has not been observed, or whose process tree could not
 * be read whole, is incomplete and its caller fails closed.
 */
export interface PassObservation {
  targets: Array<Pick<ProcessRow, "pid" | "start">>;
  complete: boolean;
  reason: string;
}

export function currentPassObservation(): PassObservation | null {
  const acquisition = active;
  if (acquisition === null) return null;
  const { targets } = acquisition.value;
  const complete =
    acquisition.value.passCaptured === true &&
    acquisition.value.passUncertain !== true;
  return {
    targets: targets.map(({ pid, start }) => ({ pid, start })),
    complete,
    reason: complete
      ? ""
      : acquisition.value.passCaptured !== true
        ? "the pass's process tree was not captured while it ran"
        : "the pass's process tree could not be read whole while it ran",
  };
}

/** Acquisition-keyed: a later driver cannot overwrite its predecessor's observations. */
export function observationPath(
  stateDir: string,
  pr: string,
  started: string,
): string {
  const token = createHash("sha256").update(started).digest("hex").slice(0, 32);
  return join(stateDir, `drive-observation-${pr}-${token}.json`);
}

function publish(path: string, value: Observation): void {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value));
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

let active: { path: string; value: Observation } | null = null;

/** Called under both driver locks, before any pass may be spawned. */
export async function startDriverObservation(
  stateDir: string,
  pr: string,
  started: string,
  registry: string | null,
  nonce: string,
): Promise<void> {
  active = null;
  const identity = await captureIdentity();
  // An unreadable driver identity allows ordinary work, but never crash recovery.
  if (!identity.ok) {
    log.warn(
      "persistent driver observations disabled: driver identity unavailable",
      { ...identity.failure, ...failureFields(identity.failure.cause) },
    );
    return;
  }
  const value: Observation = {
    version: 1,
    nonce,
    started,
    driver: identity.value,
    registry,
    pending: false,
    uncertain: false,
    targets: [],
    groups: [],
    passCaptured: false,
    passUncertain: false,
  };
  const path = observationPath(stateDir, pr, started);
  publish(path, value);
  active = { path, value };
}

const CAPTURE_POLL_MS = 250;
const STEADY_POLL_MS = 2000;

/** Persist the unknown spawn interval before run() can start any child. */
export async function runObservedPass(
  argv: string[],
  options: RunOptions,
  table = processTable,
): Promise<RunResult> {
  const acquisition = active;
  if (acquisition === null) return run(argv, options);
  acquisition.value.pending = true;
  acquisition.value.passCaptured = false;
  acquisition.value.passUncertain = false;
  let lastPublished = JSON.stringify(acquisition.value);
  publish(acquisition.path, acquisition.value);
  const publishIfChanged = (): void => {
    const next = JSON.stringify(acquisition.value);
    if (next === lastPublished) return;
    publish(acquisition.path, acquisition.value);
    lastPublished = next;
  };
  let childPid: number | undefined;
  let childGone = false;
  let captured = false;
  let stopped = false;
  const startedMs = currentMs();
  let finishedMs = startedMs;
  let sampling: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const sample = (): Promise<void> => {
    if (sampling !== null) return sampling;
    sampling = (async () => {
      if (childPid === undefined) return;
      const rows = await table();
      if (rows === null) {
        acquisition.value.uncertain = true;
        acquisition.value.passUncertain = true;
      } else {
        if (capturePassRoot(acquisition.value, rows, childPid, childGone)) {
          captured = true;
          acquisition.value.passCaptured = true;
        }
        acquisition.value.targets = liveTargets(acquisition.value, rows);
        acquisition.value.groups = acquisition.value.groups.filter((group) =>
          rows.some((row) => row.pgid === group && !row.stat.startsWith("Z")),
        );
        acquisition.value.pending = !captured;
        // An absent root cannot clear a launch we never captured.
      }
      publishIfChanged();
    })().finally(() => {
      sampling = null;
    });
    return sampling;
  };
  const schedule = (): void => {
    if (stopped) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(
      () => {
        timer = null;
        void sample()
          .catch((error) => {
            acquisition.value.uncertain = true;
            acquisition.value.passUncertain = true;
            publishIfChanged();
            swallow(
              error,
              "pass observation could not be refreshed; crash recovery remains unknown",
            );
          })
          .finally(schedule);
      },
      captured ? STEADY_POLL_MS : CAPTURE_POLL_MS,
    );
    timer.unref();
  };
  try {
    const result = await run(argv, {
      ...options,
      onSpawn: (handle) => {
        childPid = handle.pid;
        void handle.exited.then(() => {
          childGone = true;
        });
        options.onSpawn?.(handle);
        void sample()
          .catch((error) => {
            acquisition.value.uncertain = true;
            acquisition.value.passUncertain = true;
            publishIfChanged();
            swallow(error, "pass identity could not be retained");
          })
          .finally(schedule);
      },
    });
    finishedMs = currentMs();
    return result;
  } finally {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    if (sampling !== null) await sampling;
    if (process.platform === "win32" && childPid !== undefined) {
      // Windows keeps a child's creator PID after its parent exits, so a
      // final snapshot can still witness the pass's descendants by parent
      // links even when the pass exited before its root identity was
      // captured. Its creation window bounds the walk against a reused PID.
      const rows = await table();
      if (rows === null) {
        acquisition.value.uncertain = true;
        acquisition.value.passUncertain = true;
      } else {
        const knownStarts = new Map(
          acquisition.value.targets.map((target) => [target.pid, target.start]),
        );
        const tail = windowsPassTree(
          rows,
          childPid,
          knownStarts,
          startedMs,
          finishedMs,
        );
        if (tail === null) {
          acquisition.value.uncertain = true;
          acquisition.value.passUncertain = true;
        } else {
          retainPassIdentities(acquisition.value, tail);
          acquisition.value.targets = liveTargets(acquisition.value, rows);
          acquisition.value.passCaptured = true;
          if (!captured) {
            captured = true;
            acquisition.value.pending = false;
          }
        }
      }
      publishIfChanged();
    }
    if (childPid !== undefined && !captured) {
      acquisition.value.uncertain = true;
      acquisition.value.passUncertain = true;
      publishIfChanged();
    }
  }
}

/** Slack for clock granularity between the driver's clock and a Windows creation date. */
const WINDOWS_CREATION_SLACK_MS = 2_000;

/**
 * The processes a pass may have left on Windows, found from parent links in
 * one snapshot: the pass's root and every descendant created while it ran.
 * Windows keeps the creator PID on a child after the creator exits, so this
 * also finds children of a root that has already left the table. `null` when
 * a candidate identity is unreadable or an orphan created during the pass
 * window could not be tied to it, so the caller withholds a witness.
 */
export function windowsPassTree(
  rows: ProcessRow[],
  rootPid: number,
  knownStarts: ReadonlyMap<number, string>,
  startedMs: number,
  finishedMs: number,
): ProcessRow[] | null {
  const earliest = startedMs - WINDOWS_CREATION_SLACK_MS;
  const latest = finishedMs + WINDOWS_CREATION_SLACK_MS;
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    const list = children.get(row.ppid) ?? [];
    list.push(row);
    children.set(row.ppid, list);
  }
  let uncertain = false;
  const inWindow = (row: ProcessRow): boolean | null => {
    if (row.start === "") return null;
    const start = processStartMs(row.start);
    if (!Number.isFinite(start)) return null;
    return start >= earliest && start <= latest;
  };
  const found: ProcessRow[] = [];
  const foundPids = new Set<number>();
  const see = new Set<number>();
  const queue = [rootPid, ...knownStarts.keys()];
  while (queue.length > 0) {
    const pid = queue.pop() as number;
    if (see.has(pid)) continue;
    see.add(pid);
    const self = byPid.get(pid);
    const recorded = pid === rootPid ? undefined : knownStarts.get(pid);
    if (self !== undefined && recorded !== undefined && self.start !== recorded)
      continue;
    if (
      self !== undefined &&
      (recorded === undefined || self.start === recorded)
    ) {
      const windowed = inWindow(self);
      if (windowed === null) uncertain = true;
      else if (windowed && !foundPids.has(self.pid)) {
        found.push(self);
        foundPids.add(self.pid);
      }
    }
    for (const child of children.get(pid) ?? []) {
      if (see.has(child.pid)) continue;
      const windowed = inWindow(child);
      if (windowed === null) uncertain = true;
      else if (!windowed) continue;
      if (!foundPids.has(child.pid)) {
        found.push(child);
        foundPids.add(child.pid);
      }
      queue.push(child.pid);
    }
  }
  // A row created during the pass window whose parent PID is absent and was
  // never observed as the pass's could be a descendant whose intermediate
  // parent died between snapshots; withhold the witness rather than call the
  // pass clear.
  for (const row of rows) {
    if (foundPids.has(row.pid) || inWindow(row) !== true) continue;
    if (row.ppid === 0 || row.ppid === rootPid || byPid.has(row.ppid)) continue;
    if (knownStarts.has(row.ppid)) continue;
    uncertain = true;
  }
  if (uncertain) return null;
  for (const row of found) if (row.start === "") return null;
  return found;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function creationIdentity(
  value: unknown,
): value is Pick<ProcessRow, "pid" | "start"> {
  return (
    isRecord(value) &&
    positiveInteger(value.pid) &&
    typeof value.start === "string" &&
    value.start !== ""
  );
}

function driverIdentity(value: unknown): value is ProcessIdentity {
  if (!isRecord(value)) return false;
  const fields = [value.hostId, value.host, value.bootId];
  return (
    creationIdentity(value) &&
    fields.every((field) => typeof field === "string")
  );
}

function isObservation(v: unknown): v is Observation {
  if (
    !isRecord(v) ||
    v.version !== 1 ||
    typeof v.nonce !== "string" ||
    !v.nonce ||
    typeof v.started !== "string" ||
    v.pending !== false ||
    v.uncertain !== false
  )
    return false;
  if (!driverIdentity(v.driver)) return false;
  if (v.registry !== null && typeof v.registry !== "string") return false;
  return (
    Array.isArray(v.targets) &&
    v.targets.every(creationIdentity) &&
    Array.isArray(v.groups) &&
    v.groups.every(positiveInteger)
  );
}

/** Capture only the still-owned child, retaining every observed creation identity. */
function capturePassRoot(
  value: Observation,
  rows: ProcessRow[],
  pid: number,
  gone: boolean,
): boolean {
  const root = rows.find((r) => r.pid === pid);
  if (gone || !root?.start || root.ppid !== process.pid) return false;
  if (process.platform !== "win32" && root.pgid !== root.pid) return false;
  const previous = value.targets.filter((r) => r.pid === pid);
  if (previous.length > 0 && !previous.some((r) => r.start === root.start))
    return false;
  const found = partitionProcessTree(root.pid, rows);
  if (found.uncertain.length > 0) {
    value.uncertain = true;
    value.passUncertain = true;
  }
  retainPassIdentities(value, found.targets);
  if (root.pgid === root.pid && !value.groups.includes(root.pgid))
    value.groups.push(root.pgid);
  return true;
}

function retainPassIdentities(value: Observation, targets: ProcessRow[]): void {
  for (const target of targets) {
    if (
      value.targets.some(
        (r) => r.pid === target.pid && r.start === target.start,
      )
    )
      continue;
    value.targets.push({ pid: target.pid, start: target.start });
  }
}

/** Only a positive death verdict retires an identity, including across time zones. */
function liveTargets(
  value: Observation,
  rows: ProcessRow[],
): Observation["targets"] {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  return value.targets.filter((target) => {
    const row = byPid.get(target.pid);
    const verdict = judge(
      { ...value.driver, ...target },
      row ? [row] : [],
      thisHost(),
    );
    return !verdict.ok || verdict.value.state !== "dead";
  });
}

/** Strictly read an owned acquisition; legacy, damaged and incomplete observations stay unknown. */
function readObservation(path: string, started: string): Observation | null {
  try {
    const v: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isObservation(v) && v.started === started ? v : null;
  } catch (error) {
    swallow(
      error,
      "driver observations are absent or unreadable; crash recovery withheld",
    );
    return null;
  }
}

/** No signals: establish only that the observed and registered work has ended. */
export async function observedDriverGone(
  stateDir: string,
  pr: string,
  record: { started: string; pid: number; host: string },
  table = processTable,
): Promise<boolean> {
  const v = readObservation(
    observationPath(stateDir, pr, record.started),
    record.started,
  );
  if (
    v === null ||
    v.driver.pid !== record.pid ||
    v.driver.host !== record.host
  )
    return false;
  const lock = inspectLock(stateDir, prLockName(pr));
  if (
    lock === null ||
    lock.nonce !== v.nonce ||
    lock.diag?.started !== record.started ||
    lock.pid !== v.driver.pid ||
    // The nonce and acquisition time bind Windows locks, which omit start.
    (lock.start !== "" && lock.start !== v.driver.start)
  )
    return false;
  return observationGone(v, table);
}

/** Check the nonce from the local loop's durable acquisition record. */
export async function observedLocalDriverGone(
  stateDir: string,
  pr: string,
  record: { started: string; pid: number; host: string; nonce: string },
): Promise<boolean> {
  const observation = readObservation(
    observationPath(stateDir, pr, record.started),
    record.started,
  );
  return (
    observation !== null &&
    observation.nonce === record.nonce &&
    observation.driver.pid === record.pid &&
    observation.driver.host === record.host &&
    (await observationGone(observation, processTable))
  );
}

async function observationGone(
  v: Observation,
  table: typeof processTable,
): Promise<boolean> {
  const rows = await table();
  const verdict = judge(v.driver, rows, thisHost());
  if (!verdict.ok || verdict.value.state !== "dead" || rows === null)
    return false;
  if (liveTargets(v, rows).length > 0) return false;
  if (
    v.groups.some((g) =>
      rows.some((r) => r.pgid === g && !r.stat.startsWith("Z")),
    )
  )
    return false;
  if (v.registry !== null) {
    const registered = await captureRegisteredProcessTrees(v.registry, () =>
      Promise.resolve(rows),
    );
    if (registered === null || registered.some((r) => !r.stat.startsWith("Z")))
      return false;
  }
  return true;
}

/** Drop only this acquisition's observation when a durable released witness replaces it. */
export function removeDriverObservation(
  stateDir: string,
  pr: string,
  started: string,
): void {
  const path = observationPath(stateDir, pr, started);
  if (active?.path === path) active = null;
  rmSync(path, { force: true });
}

/** Hold the PR driver slot during reconciliation so an unpublished successor cannot be overwritten. */
export async function recoverObservedDriver(
  stateDir: string,
  pr: string,
  record: { started: string; pid: number; host: string; worktree: string },
  recover: () => Promise<void>,
): Promise<boolean> {
  if (!(await observedDriverGone(stateDir, pr, record))) return false;
  return reserveDeadDriver(
    stateDir,
    pr,
    record,
    async () => {
      removeDriverObservation(stateDir, pr, record.started);
      await recover();
    },
    true,
  );
}
