/** Host-wide credential command episodes and requests, keyed by stable account identity. */
import { swallow } from "../../shared/errors.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import { stateRoot } from "../receipts.ts";
import type { CredentialCode } from "./provider-credential.ts";
import {
  existingStateDb,
  inTransaction,
  readOnlyStateDb,
  stateDb,
} from "./state.ts";

export type CredentialAccount = { vendor: string; configDir: string };
export type CredentialRequest = "retest" | "clear";
type CommandFailure = { code: CredentialCode; reason: string };

export const FIRST_RECHECK_MS = 15 * 60_000;
export const LAST_RECHECK_MS = 4 * 3_600_000;
const RATE_LIMIT_NEED_AT = 3;

interface CredentialState {
  reason: string | null;
  since_ms: number | null;
  failures: number;
  visible: number;
  next_at: number;
  wall_until: number;
  lease: string | null;
  lease_until: number;
  request: CredentialRequest | null;
  revision: number;
}

function read(
  account: CredentialAccount,
  root: string,
): CredentialState | null {
  return (existingStateDb(root)
    ?.query(SELECT_STATE)
    .get(account.vendor, account.configDir) ?? null) as CredentialState | null;
}

const SELECT_STATE =
  "SELECT * FROM account_credentials WHERE vendor = ? AND config_dir = ?";

/** The same row read without creating, migrating or writing the database; `null` when it cannot be read. */
function readQuietly(
  account: CredentialAccount,
  root: string,
): CredentialState | null {
  const opened = readOnlyStateDb(root);
  if (!opened.ok) {
    swallow(
      opened.failure.cause ?? opened.failure.reason,
      "a read-only reader leaves a credential hold it cannot read unshown",
    );
    return null;
  }
  if (opened.value === null) return null;
  const { db } = opened.value;
  try {
    if (
      db
        .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("account_credentials") === null
    )
      return null;
    return (db.query(SELECT_STATE).get(account.vendor, account.configDir) ??
      null) as CredentialState | null;
  } finally {
    db.close();
  }
}

function ensure(account: CredentialAccount, root: string): CredentialState {
  return stateDb(root)
    .query(
      `INSERT INTO account_credentials (vendor, config_dir) VALUES (?, ?)
       ON CONFLICT (vendor, config_dir) DO UPDATE SET vendor = excluded.vendor
       RETURNING *`,
    )
    .get(account.vendor, account.configDir) as CredentialState;
}

function retryMs(failures: number): number {
  return Math.min(LAST_RECHECK_MS, FIRST_RECHECK_MS * 2 ** (failures - 1));
}

/** The request is local to this host. A later request replaces a pending one. */
export function queueCredentialRequest(
  account: CredentialAccount,
  action: CredentialRequest,
  root = stateRoot(),
): void {
  stateDb(root)
    .query(
      `INSERT INTO account_credentials (vendor, config_dir, request) VALUES (?, ?, ?)
     ON CONFLICT (vendor, config_dir) DO UPDATE SET request = excluded.request`,
    )
    .run(account.vendor, account.configDir, action);
}

/** Show only an episode that crossed the threshold, using only the resolver's safe reason. */
export function credentialCommandNeed(
  account: CredentialAccount,
  root: string,
) {
  const prior = read(account, root);
  return prior?.visible && prior.since_ms !== null && prior.reason !== null
    ? { since: isoFromMs(prior.since_ms), reason: prior.reason }
    : null;
}

/**
 * The credential command's hold on the account while it lasts. A reader that
 * must change nothing passes `readOnly`, which opens the state database
 * without creating, migrating or writing it.
 */
export function credentialCommandWall(
  account: CredentialAccount,
  now: number,
  root: string,
  readOnly = false,
) {
  const prior = readOnly ? readQuietly(account, root) : read(account, root);
  return prior !== null && prior.wall_until > now && prior.reason !== null
    ? { resetAt: isoFromMs(prior.wall_until), source: prior.reason }
    : null;
}

/** Record a launch's command failure, holding the account until another resolution is due. */
export function holdForCredentialCommand(
  account: CredentialAccount,
  failure: CommandFailure,
  root = stateRoot(),
  now = currentMs(),
): void {
  inTransaction(stateDb(root), () => {
    keepFailure(account, failure, now, root, ensure(account, root));
  });
}

function keepFailure(
  account: CredentialAccount,
  failure: CommandFailure,
  now: number,
  root: string,
  prior: CredentialState,
): void {
  const failures = prior.failures + 1;
  const nextAt = now + retryMs(failures);
  const timedOut = failure.code === "unreachable";
  const visible =
    prior.visible === 1 ||
    failure.code === "credential-command" ||
    (failure.code === "credential-rate-limited" &&
      failures >= RATE_LIMIT_NEED_AT);
  const wall = timedOut ? prior.wall_until : nextAt;
  stateDb(root)
    .query(
      `UPDATE account_credentials SET reason = ?, since_ms = COALESCE(since_ms, ?),
       failures = ?, next_at = ?, visible = ?, wall_until = MAX(wall_until, ?),
       lease = NULL, lease_until = 0, revision = revision + 1
     WHERE vendor = ? AND config_dir = ?`,
    )
    .run(
      timedOut ? (prior.reason ?? failure.reason) : failure.reason,
      now,
      failures,
      nextAt,
      Number(visible),
      wall,
      account.vendor,
      account.configDir,
    );
}

/** The failure revision a command resolution begins against, if the state exists. */
export function credentialCommandRevision(
  account: CredentialAccount,
  root = stateRoot(),
): number {
  return inTransaction(stateDb(root), () => ensure(account, root).revision);
}

/** Reset the command's episode and any check in flight, keeping a newer queued request. */
export function commandResolved(
  account: CredentialAccount,
  root = stateRoot(),
  revision?: number,
): void {
  const db = existingStateDb(root);
  if (db === null) return;
  if (revision === undefined) {
    db.query(
      `UPDATE account_credentials SET reason = NULL, since_ms = NULL, failures = 0,
       visible = 0, next_at = 0, wall_until = 0, lease = NULL, lease_until = 0
     WHERE vendor = ? AND config_dir = ?`,
    ).run(account.vendor, account.configDir);
    return;
  }
  db.query(
    `UPDATE account_credentials SET reason = NULL, since_ms = NULL, failures = 0,
     visible = 0, next_at = 0, wall_until = 0, lease = NULL, lease_until = 0
   WHERE vendor = ? AND config_dir = ? AND revision = ?`,
  ).run(account.vendor, account.configDir, revision);
}

export type CredentialCheck =
  | { kind: "clear" }
  | { kind: "retest"; lease: string; forced: boolean };

function checkDue(
  prior: CredentialState | null,
  providerRefused: boolean,
  now: number,
): boolean {
  if (prior === null) return providerRefused;
  if (prior.lease_until > now) return false;
  return (
    prior.request === "retest" ||
    (prior.next_at <= now && (providerRefused || prior.visible === 1))
  );
}

/** Reserve one due check before the command can leave; an interrupted check backs off too. */
export function takeCredentialCheck(
  account: CredentialAccount,
  providerRefused: boolean,
  now: number,
  timeoutMs: number,
  root: string,
  clear: () => void,
  allowRetest = true,
): CredentialCheck | null {
  const db = existingStateDb(root);
  if (db === null) return null;
  return inTransaction(db, () => {
    const prior = read(account, root);
    if (prior?.request === "clear") {
      clear();
      db.query(
        `UPDATE account_credentials SET reason = NULL, since_ms = NULL, failures = 0,
         visible = 0, next_at = 0, wall_until = 0, lease = NULL, lease_until = 0,
         request = NULL, revision = revision + 1
       WHERE vendor = ? AND config_dir = ?`,
      ).run(account.vendor, account.configDir);
      return { kind: "clear" };
    }
    if (!allowRetest) return null;
    if (!checkDue(prior, providerRefused, now)) return null;
    ensure(account, root);
    const lease = crypto.randomUUID();
    db.query(
      `UPDATE account_credentials SET request = NULL, lease = ?, lease_until = ?, next_at = ?
       WHERE vendor = ? AND config_dir = ?`,
    ).run(
      lease,
      now + timeoutMs,
      now + FIRST_RECHECK_MS,
      account.vendor,
      account.configDir,
    );
    return { kind: "retest", lease, forced: prior?.request === "retest" };
  });
}

type CheckOutcome =
  | CommandFailure
  | { resolved: true; providerRefused: boolean }
  | { deferUntil: number };

/** Apply only the check that still owns its reservation. */
export function settleCredentialCheck(
  account: CredentialAccount,
  check: Extract<CredentialCheck, { kind: "retest" }>,
  result: CheckOutcome,
  now: number,
  root: string,
): boolean {
  return inTransaction(stateDb(root), () => {
    const prior = read(account, root);
    if (prior?.lease !== check.lease) return false;
    if ("code" in result) keepFailure(account, result, now, root, prior);
    else if ("deferUntil" in result)
      deferCheck(account, check.forced, result.deferUntil, root);
    else keepSuccess(account, now, result.providerRefused, root);
    return true;
  });
}

function deferCheck(
  account: CredentialAccount,
  forced: boolean,
  nextAt: number,
  root: string,
): void {
  stateDb(root)
    .query(
      `UPDATE account_credentials SET lease = NULL, lease_until = ?, next_at = ?,
         request = COALESCE(request, ?)
       WHERE vendor = ? AND config_dir = ?`,
    )
    .run(
      forced ? nextAt : 0,
      nextAt,
      forced ? "retest" : null,
      account.vendor,
      account.configDir,
    );
}

function keepSuccess(
  account: CredentialAccount,
  now: number,
  providerRefused: boolean,
  root: string,
): void {
  commandResolved(account, root);
  stateDb(root)
    .query(
      "UPDATE account_credentials SET next_at = ? WHERE vendor = ? AND config_dir = ?",
    )
    .run(
      now + (providerRefused ? LAST_RECHECK_MS : FIRST_RECHECK_MS),
      account.vendor,
      account.configDir,
    );
}
