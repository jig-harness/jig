/**
 * Every live driver of a pull request on this host, as the drive's database
 * records it: one row per held `pr-drive-<PR>` lock, of every clone whose
 * state is under the host's state root, whose holder `claimAlive` reads
 * alive, and, for a holder outside this host's process namespace (which
 * `claimAlive` cannot probe), whose heartbeat is fresh, so a killed one
 * stops counting. Each carries what its claim's diagnostics say: the tree it works,
 * its log, when it started and the account identity its passes bill.
 *
 * It is how a reader outside the drive (the dispatcher's slot count, its
 * line) sees drivers that no launch record of its own started: one a
 * pickup armed, or one a person or a repair session started by hand.
 *
 * It reads without creating, migrating or importing anything: a host with
 * no drive database has no driver. A database that cannot be opened or
 * read is a failure value, with why. The database is the one under the
 * host's state root; a `$DRIVE_PR_STATE_DIR` naming one clone's directory
 * (as a driver's own environment does) is read as the root above it.
 */
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../../../../shared/outcome.ts";
import { openReadOnly } from "../../../../../shared/records/db.ts";
import { currentMs, parseMs } from "../../../../../shared/time.ts";
import { heartbeatStaleMs, samePidNamespace } from "../claim.ts";
import type { HarnessName } from "../../../../../shared/agent-harness/index.ts";
import { DB_FILE, dbPathFor, MIGRATIONS } from "../state/db.ts";
import type { LockRow } from "../state/lock.ts";
import { type ClaimDiag, claimLive, parseDiagText } from "./../claim.ts";
import { isAliveSync } from "../../../../../shared/liveness.ts";

/** A live driver of one pull request, as its lock records it. */
export interface HostDriver {
  /** The clone whose state holds the lock. */
  clone: string;
  pr: number;
  pid: number;
  host: string;
  /** The tree it works; `null` when its claim carries no diagnostics. */
  worktree: string | null;
  log: string | null;
  /** When it took the lock. */
  since: string;
  /** The account identity its passes bill, as the driver last resolved it; `null` when unresolved. */
  identity: string | null;
  vendor: HarnessName | null;
}

/** A pull request's lock name: `pr-drive-` and the number's digits. */
const PR_LOCK = /^pr-drive-([0-9]+)$/;

/** Read-only listing root, kept free of the state writer's cleanup hooks. */
function stateRoot(): Outcome<string, "unreadable"> {
  const override = process.env.DRIVE_PR_STATE_DIR;
  if (override !== undefined && override !== "") {
    if (!isAbsolute(override))
      return failed(
        "unreadable",
        `$DRIVE_PR_STATE_DIR must be an absolute path, got: ${override}`,
      );
    return ok(resolve(override));
  }
  return ok(join(homedir(), ".local", "state", "jig", "drive-pr"));
}

/** The directory holding the database: an inherited clone's directory stands for the root above it. */
function databaseRoot(root: string): string {
  if (existsSync(join(root, DB_FILE))) return root;
  const parent = dirname(root);
  return existsSync(join(parent, DB_FILE)) ? parent : root;
}

/** The live pull-request drivers in the database under `root` (the host's state root by default). */
export function liveHostDrivers(
  root?: string,
): Outcome<HostDriver[], "unreadable"> {
  const what = "the drive's database could not be read for its live drivers";
  const listingRoot = root === undefined ? stateRoot() : ok(root);
  if (!listingRoot.ok) return listingRoot;
  const path = attempt("unreadable", what, () =>
    dbPathFor(join(databaseRoot(listingRoot.value), "clone")),
  );
  if (!path.ok) return path;
  const opened = openReadOnly({ path: path.value, migrations: MIGRATIONS });
  if (!opened.ok)
    return failed(
      "unreadable",
      `${what}: ${opened.failure.reason}`,
      opened.failure.cause,
    );
  if (opened.value === null) return ok([]);
  const { db } = opened.value;
  try {
    return attempt("unreadable", what, () =>
      (
        db
          .query("SELECT * FROM locks WHERE name GLOB 'pr-drive-[0-9]*'")
          .all() as (LockRow & { clone: string })[]
      ).flatMap((row) => driverOf(row)),
    );
  } finally {
    db.close();
  }
}

/** Every driver this host cannot prove gone, including one with a stale heartbeat. */
export function possibleHostDrivers(
  root?: string,
): Outcome<HostDriver[], "unreadable"> {
  const what =
    "the drive's database could not be read for its possible drivers";
  const listingRoot = root === undefined ? stateRoot() : ok(root);
  if (!listingRoot.ok) return listingRoot;
  const path = attempt("unreadable", what, () =>
    dbPathFor(join(databaseRoot(listingRoot.value), "clone")),
  );
  if (!path.ok) return path;
  const opened = openReadOnly({ path: path.value, migrations: MIGRATIONS });
  if (!opened.ok)
    return failed(
      "unreadable",
      `${what}: ${opened.failure.reason}`,
      opened.failure.cause,
    );
  if (opened.value === null) return ok([]);
  const { db } = opened.value;
  try {
    return attempt("unreadable", what, () =>
      (
        db
          .query("SELECT * FROM locks WHERE name GLOB 'pr-drive-[0-9]*'")
          .all() as (LockRow & { clone: string })[]
      ).flatMap((row) => driverOf(row, true)),
    );
  } finally {
    db.close();
  }
}

function driverOf(
  row: LockRow & { clone: string },
  possible = false,
): HostDriver[] {
  const pr = PR_LOCK.exec(row.name)?.[1];
  if (pr === undefined) return [];
  const claim = claimOf(row);
  if (!kept(claim, possible)) return [];
  const diag = claim.diag;
  return [
    {
      clone: row.clone,
      pr: Number(pr),
      pid: claim.pid,
      host: claim.host,
      worktree: diag?.worktree ?? null,
      log: diag?.log ?? null,
      since: diag?.started ?? row.acquired_at,
      identity: diag?.account.account ?? null,
      vendor: diag?.account.vendor ?? null,
    },
  ];
}

type Claim = {
  pid: number;
  host: string;
  hostId: string;
  bootId: string;
  start: string;
  platform: string;
  diag: ClaimDiag | null;
  renewedAt: string;
};

/** Read-only lock projection: this module must not load lock cleanup hooks. */
function claimOf(row: LockRow): Claim {
  return {
    pid: row.pid,
    host: row.host,
    hostId: row.host_id,
    bootId: row.boot_id,
    start: row.start,
    platform: row.platform,
    diag: row.detail === null ? null : parseDiagText(row.detail),
    renewedAt: row.renewed_at,
  };
}

function claimAlive(claim: Claim): boolean {
  const verdict = isAliveSync(claim);
  if (verdict.ok && verdict.value.state === "dead") return false;
  const age = currentMs() - parseMs(claim.renewedAt);
  return claimLive({ ...claim, ageMs: Number.isFinite(age) ? age : null });
}

function holderGone(claim: Claim): boolean {
  if (!samePidNamespace(claim)) return false;
  const verdict = isAliveSync(claim);
  return verdict.ok && verdict.value.state === "dead";
}

/** Whether this listing mode retains a lock holder. */
function kept(claim: Claim, possible: boolean): boolean {
  if (possible) return !holderGone(claim);
  return claimAlive(claim) && (samePidNamespace(claim) || fresh(claim));
}

/** Whether the holder renewed its heartbeat within the window a live driver keeps. */
function fresh(claim: Claim): boolean {
  const age = currentMs() - parseMs(claim.renewedAt);
  return Number.isFinite(age) && age <= heartbeatStaleMs();
}
