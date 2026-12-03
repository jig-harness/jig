/** Launch and process evidence for checkouts whose opener shares admission. */
import { resolve } from "node:path";
import { isMapping } from "../shared/config-layers.ts";
import { isAlive, type ProcessIdentity } from "../shared/liveness.ts";
import { parseMs } from "../shared/time.ts";
import { attempt, failed, ok, type Outcome } from "../shared/outcome.ts";
import {
  readWorktreeOwner,
  type ProcessWorktreeOwner,
} from "../shared/process-worktree-owner.ts";
import { asClaim } from "../dispatch/lib/launch-supervision.ts";
import {
  isLaunchRecord,
  type LaunchRecord,
  type LaunchRow,
} from "../dispatch/lib/launches.ts";
import { readOnlyStateDb, stateDb } from "../dispatch/lib/state.ts";
import type { WorktreeIdentity } from "./kinds/worktree-proof.ts";

type Launch = { row: LaunchRow; record: LaunchRecord };

/** A malformed row may name this tree, so no unreadable row is discarded. */
function indexedLaunches(rows: LaunchRow[]): Outcome<Map<string, Launch>> {
  const launches = new Map<string, Launch>();
  for (const row of rows) {
    const record: unknown = JSON.parse(row.record);
    if (!isLaunchRecord(record) || record.id !== row.id)
      return failed("launch-unreadable", `launch ${row.id} cannot be read`);
    launches.set(row.id, { row, record });
  }
  return ok(launches);
}

function readableExit(value: unknown): boolean {
  return (
    isMapping(value) &&
    typeof value.at === "string" &&
    Number.isFinite(parseMs(value.at)) &&
    (value.signal === null || typeof value.signal === "string") &&
    (value.code === null || Number.isInteger(value.code))
  );
}

/** An ended wrapper cannot stand in for its unacknowledged child handoff. */
function claimedProcesses(
  row: LaunchRow,
  beforeStage: boolean,
): Outcome<ProcessIdentity[]> {
  if (row.claim === null)
    return failed("launch-unreadable", `launch ${row.id} has no process claim`);
  const claim = asClaim(JSON.parse(row.claim));
  if (claim === null)
    return failed(
      "launch-unreadable",
      `launch ${row.id} has an unreadable process claim`,
    );
  const handoff = claim.supervision;
  if (handoff === undefined) return ok([claim]);
  if (beforeStage && !handoff.uncertain && handoff.child === null)
    return ok(
      handoff.supervisor === null ? [claim] : [claim, handoff.supervisor],
    );
  if (
    handoff.uncertain ||
    handoff.supervisor === null ||
    handoff.child === null
  )
    return failed(
      "launch-unreadable",
      `launch ${row.id} has no completed process handoff`,
    );
  return ok([claim, handoff.supervisor, handoff.child]);
}

function launchProcesses(
  launch: Launch,
  path: string,
  repository: string,
): Outcome<ProcessIdentity[]> {
  const { row, record } = launch;
  if (
    resolve(record.repoPath) !== resolve(repository) ||
    record.workspace === null ||
    resolve(record.workspace.path) !== resolve(path)
  )
    return failed(
      "launch-mismatch",
      `owner launch ${row.id} does not name this checkout`,
    );
  if (row.exit === null)
    return failed("launch-live", `launch ${row.id} has not recorded its exit`);
  const exit: unknown = JSON.parse(row.exit);
  if (!readableExit(exit))
    return failed(
      "launch-unreadable",
      `launch ${row.id} has an unreadable exit`,
    );
  return claimedProcesses(
    row,
    record.runtime === "process" &&
      isMapping(exit) &&
      exit.beforeStage === true,
  );
}

async function deadProcesses(
  identities: ProcessIdentity[],
): Promise<Outcome<void>> {
  for (const identity of identities) {
    const alive = await isAlive(identity);
    if (!alive.ok) return alive;
    if (alive.value.state !== "dead")
      return failed(
        "process-live",
        `a recorded process is ${alive.value.state}: ${alive.value.reason}`,
      );
  }
  return ok(undefined);
}

/** Every launch naming the checkout counts, including one absent from its owner. */
function processesOfLaunches(
  launches: Map<string, Launch>,
  path: string,
  repository: string,
  owned: string[],
): Outcome<ProcessIdentity[]> {
  const ids = new Set(owned);
  for (const [id, { record }] of launches)
    if (
      record.workspace !== null &&
      resolve(record.workspace.path) === resolve(path)
    )
      ids.add(id);
  const identities: ProcessIdentity[] = [];
  for (const id of ids) {
    const launch = launches.get(id);
    if (launch === undefined)
      return failed("launch-missing", `owner launch ${id} is missing`);
    const processes = launchProcesses(launch, path, repository);
    if (!processes.ok) return processes;
    identities.push(...processes.value);
  }
  return ok(identities);
}

/**
 * Missing rows never prove a launch ended. Recorded identities must be dead
 * even after an exit. Called under exclusive admission and again after hooks.
 */
export async function processWorktreeIdle(
  path: string,
  repository: string,
  identity: Pick<WorktreeIdentity, "admin" | "name">,
  allowUnowned = false,
): Promise<Outcome<void>> {
  const read = readWorktreeOwner(identity.admin);
  if (!read.ok) return read;
  const owner = read.value;
  if (owner === null && !allowUnowned)
    return failed(
      "owner-missing",
      "the process worktree's owner record is missing",
    );
  if (owner !== null && !ownerMatches(owner, repository, identity.name))
    return failed(
      "owner-mismatch",
      "the process worktree's owner names another repository or branch",
    );
  return recordedProcessesIdle(path, repository, owner);
}

function ownerMatches(
  owner: ProcessWorktreeOwner,
  repository: string,
  branch: string,
): boolean {
  return (
    resolve(owner.repository) === resolve(repository) &&
    (branch === "HEAD" || owner.branch === branch)
  );
}

async function recordedProcessesIdle(
  path: string,
  repository: string,
  owner: ProcessWorktreeOwner | null,
): Promise<Outcome<void>> {
  const opened = readOnlyStateDb();
  if (!opened.ok) return opened;
  if (opened.value === null)
    return owner === null
      ? ok(undefined)
      : failed("launch-missing", "the launch database is missing");
  const db = opened.value.db;
  try {
    const rows = db
      .query(
        `SELECT id, record, claim, exit FROM launches
         UNION ALL
         SELECT id, record, claim, exit FROM process_worktree_completions AS c
         WHERE NOT EXISTS (SELECT 1 FROM launches AS l WHERE l.id = c.id)`,
      )
      .all() as LaunchRow[];
    const launches = indexedLaunches(rows);
    if (!launches.ok) return launches;
    const processes = processesOfLaunches(
      launches.value,
      path,
      repository,
      owner?.launches ?? [],
    );
    return processes.ok
      ? deadProcesses([...(owner?.processes ?? []), ...processes.value])
      : processes;
  } catch (error) {
    return failed(
      "launch-unreadable",
      "the process worktree's launch evidence cannot be read",
      error,
    );
  } finally {
    db.close();
  }
}

/**
 * Retire the completed-launch evidence for a process-owned checkout that has
 * been removed. The evidence is needed until collection proves it idle, but
 * cannot describe a checkout that no longer exists.
 */
export function retireProcessWorktreeCompletions(
  path: string,
  repository: string,
): Outcome<void> {
  return attempt(
    "completion-retire",
    "the removed process worktree's completion evidence cannot be retired",
    () => {
      const db = stateDb();
      const rows = db
        .query("SELECT id, record FROM process_worktree_completions")
        .all() as { id: string; record: string }[];
      const remove = db.query(
        "DELETE FROM process_worktree_completions WHERE id = ?",
      );
      for (const row of rows) {
        const record: unknown = JSON.parse(row.record);
        if (
          !isLaunchRecord(record) ||
          record.workspace === null ||
          resolve(record.repoPath) !== resolve(repository) ||
          resolve(record.workspace.path) !== resolve(path)
        )
          continue;
        remove.run(row.id);
      }
    },
  );
}
