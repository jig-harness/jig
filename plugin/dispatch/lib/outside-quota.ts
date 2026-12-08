/**
 * Outside-consumer quota-failure reports: a vendor-neutral channel under
 * `<stateRoot>/outside-quota/<account>/` where an outside consumer (or
 * `jig send account@host#<name> quota-failure`) records that its own run failed
 * on a shared account's quota, even when no dispatcher pass ran on the account.
 *
 * Each write is an atomic JSON file of its own, matching `walls.ts`. Reports
 * are attributed to an account by `(vendor, configDir)` when present so
 * rotating or renaming an account in host configuration preserves attribution,
 * falling back to the directory/account name for hand-written files.
 *
 * An active report walls the account until its reported `resetAt`, or until
 * `reportedAt + wallBackoffMs` when no reset was given, and raises an urgent
 * `shared-account-quota` need. Expired reports are pruned on read unless
 * `prune: false` is passed.
 */
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { isMapping } from "../../shared/config-layers.ts";
import { swallow } from "../../shared/errors.ts";
import { currentMs, isoFromMs, parseMs } from "../../shared/time.ts";
import { stateRoot } from "../receipts.ts";
import type { MachineAccount } from "./machine-config.ts";
import type { Wall } from "./walls.ts";

/** One quota-failure report written by or for an outside consumer. */
export interface OutsideQuotaReport {
  account: string;
  vendor?: string;
  configDir?: string;
  /** Name of the outside consumer that hit the quota limit. */
  consumer: string;
  /** Usage window that failed (`short`, `weekly`, ...), or `null` when unknown. */
  window: string | null;
  /** Reported reset timestamp (UTC ISO), or `null` to use `wall_backoff`. */
  resetAt: string | null;
  /** When the outside consumer observed or reported the quota failure (UTC ISO). */
  reportedAt: string;
  /** Short single-line reason from the outside consumer. */
  reason: string;
}

/** A read report resolved with its effective wall reset timestamp. */
export interface ActiveOutsideQuotaReport extends OutsideQuotaReport {
  effectiveResetAt: string;
  resetReported: boolean;
}

type AccountKey = Pick<MachineAccount, "name" | "vendor" | "configDir">;

function reportsDir(account: string, root: string): string {
  return join(root, "outside-quota", account);
}

/** Record an outside consumer's quota-failure report atomically under `<root>/outside-quota/<account>/`. */
export function writeOutsideQuotaReport(
  report: OutsideQuotaReport,
  root = stateRoot(),
): string {
  const dir = reportsDir(report.account, root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(
    dir,
    `${currentMs()}-${crypto.randomUUID().slice(0, 8)}.json`,
  );
  const staging = `${target}.${process.pid}.tmp`;
  writeFileSync(staging, `${JSON.stringify(report)}\n`, { mode: 0o600 });
  renameSync(staging, target);
  return target;
}

function parseOptionalReset(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return undefined;
  const ms = parseMs(value);
  return Number.isFinite(ms) ? isoFromMs(ms) : undefined;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function parseReportMapping(
  value: Record<string, unknown>,
): OutsideQuotaReport | null {
  const account = nonEmptyString(value.account);
  const consumer = nonEmptyString(value.consumer);
  const reportedMs =
    typeof value.reportedAt === "string"
      ? parseMs(value.reportedAt)
      : Number.NaN;
  const resetAt = parseOptionalReset(value.resetAt);
  if (
    account === null ||
    consumer === null ||
    !Number.isFinite(reportedMs) ||
    resetAt === undefined
  )
    return null;
  return {
    account,
    ...(typeof value.vendor === "string" ? { vendor: value.vendor } : {}),
    ...(typeof value.configDir === "string"
      ? { configDir: value.configDir }
      : {}),
    consumer,
    window: nonEmptyString(value.window),
    resetAt,
    reportedAt: isoFromMs(reportedMs),
    reason:
      nonEmptyString(value.reason) ?? "outside consumer reported quota failure",
  };
}

function readReportFile(path: string): OutsideQuotaReport | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isMapping(value) ? parseReportMapping(value) : null;
  } catch (error) {
    swallow(error, `${path} is not a valid outside-consumer quota report`);
    return null;
  }
}

function dirEntries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    swallow(error, `could not list outside-quota directory ${dir}`);
    return [];
  }
}

function belongsToAccount(
  report: OutsideQuotaReport,
  dirName: string,
  account: AccountKey,
): boolean {
  if (typeof report.vendor === "string" && typeof report.configDir === "string")
    return (
      report.vendor === account.vendor &&
      resolve(report.configDir) === resolve(account.configDir)
    );
  return dirName === account.name || report.account === account.name;
}

function resolveActiveReport(
  path: string,
  dirName: string,
  account: AccountKey,
  nowMs: number,
  wallBackoffMs: number,
  prune: boolean,
): ActiveOutsideQuotaReport | null {
  const report = readReportFile(path);
  if (report === null) return null;
  const reportedMs = parseMs(report.reportedAt);
  const resetReported =
    report.resetAt !== null && parseMs(report.resetAt) > reportedMs;
  const effectiveResetMs = resetReported
    ? parseMs(report.resetAt as string)
    : reportedMs + wallBackoffMs;
  if (effectiveResetMs <= nowMs) {
    if (prune) rmSync(path, { force: true });
    return null;
  }
  if (!belongsToAccount(report, dirName, account)) return null;
  return {
    ...report,
    effectiveResetAt: isoFromMs(effectiveResetMs),
    resetReported,
  };
}

/**
 * Active outside-consumer quota-failure reports belonging to `account` at
 * `nowMs`. Expired reports are pruned unless `prune` is `false`.
 */
export function readOutsideQuotaReports(
  account: AccountKey,
  nowMs: number,
  wallBackoffMs: number,
  root = stateRoot(),
  prune = true,
): ActiveOutsideQuotaReport[] {
  const base = join(root, "outside-quota");
  const active: ActiveOutsideQuotaReport[] = [];
  for (const dirName of dirEntries(base)) {
    const dir = join(base, dirName);
    for (const file of dirEntries(dir)) {
      if (!file.endsWith(".json")) continue;
      const found = resolveActiveReport(
        join(dir, file),
        dirName,
        account,
        nowMs,
        wallBackoffMs,
        prune,
      );
      if (found !== null) active.push(found);
    }
  }
  active.sort(
    (a, b) => parseMs(b.effectiveResetAt) - parseMs(a.effectiveResetAt),
  );
  return active;
}

/** The wall implied by the latest active outside-consumer quota-failure report for `account`, or `null`. */
export function outsideQuotaWall(
  account: AccountKey,
  nowMs: number,
  wallBackoffMs: number,
  root = stateRoot(),
  prune = true,
): Wall | null {
  const latest = readOutsideQuotaReports(
    account,
    nowMs,
    wallBackoffMs,
    root,
    prune,
  )[0];
  if (latest === undefined) return null;
  const win = latest.window === null ? "" : ` (${latest.window})`;
  const until = latest.resetReported
    ? `resets ${latest.effectiveResetAt}`
    : `wall_backoff until ${latest.effectiveResetAt}`;
  return {
    account: account.name,
    vendor: account.vendor,
    configDir: account.configDir,
    resetAt: latest.effectiveResetAt,
    refusal: "outside-consumer",
    since: latest.reportedAt,
    source: `outside consumer ${latest.consumer} reported quota failure${win}: ${latest.reason} (${until})`,
  };
}
