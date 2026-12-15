/**
 * One receipt per tick under `~/.local/state/jig/dispatch/receipts/<date>/`:
 * the records the tick read and from where, and each action it planned with
 * its reason. The next tick reads the latest receipt for the date the
 * follow-up stage started per repository (`followupSince`), so that window
 * stays where it began however often the tick runs.
 *
 * A tick removes receipts older than the retention, keeping the latest
 * completed one whatever its age, the latest completed one naming each
 * repository, and the latest one recording a follow-up window for each, since
 * a receipt of a refused read names the repository without its window.
 *
 * One tick acts per machine, under the act lock beside the receipts
 * (`tick.lock`), and each repository is read and acted on by one tick at a
 * time, under its observe lock (`observe/<digest>.lock`). A tick takes the
 * observe locks first, never waiting for one, and the act lock last, so no
 * two ticks wait on each other. Each lock holds its holder's pid, which
 * every version of the tick reads, and `<lock>.holder` beside it the
 * identity every lock of the plugin records
 * (`shared/liveness.ts`): host, boot, pid and start time. A lock whose
 * holder ran before this host last restarted, or whose pid now belongs to a
 * process that started at another time, is abandoned and taken over; one
 * whose holder cannot be judged is kept. A lock with no identity beside it,
 * which an earlier version took, is judged by its pid alone.
 */
import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { isMapping } from "../shared/config-layers.ts";
import { swallow } from "../shared/errors.ts";
import {
  decodeIdentity,
  describeIdentity,
  encodeIdentity,
  isAliveSync,
  legacyIdentity,
  lockIdentity,
  type ProcessIdentity,
} from "../shared/liveness.ts";
import type { LastRun } from "../runtime/component.ts";
import type { ScheduledUpgrade } from "../runtime/upgrade-record.ts";
import type {
  FailingCaller,
  QuotaRisk,
  SystemSpending,
} from "./lib/outbound-report.ts";
import type { NotAdmitted } from "./lib/accounts.ts";
import type { FailureEntry } from "./lib/failures.ts";
import type { LineLoad } from "./lib/dashboard-contract.ts";
import type { ProbeInterval } from "./lib/probe-floor.ts";
import type { ReflectionReport } from "./lib/reflection-route.ts";
import { releaseOf } from "./lib/release.ts";
import { tickFailure } from "./lib/tick-failure.ts";
import { failureText } from "./lib/text.ts";
import type { Defect, EndRunOutcome, RepoReport } from "./lib/types.ts";
import { currentMs, isoOf, parseMs } from "../shared/time.ts";

/** Days a receipt is kept unless the machine file's `receipts_days` says otherwise. */
const RETENTION_DAYS = 30;

/** Records and the bytes of their bodies. */
export interface ReportVolume {
  records: number;
  bytes: number;
}

/**
 * How one tick moved the host's report queue: what it wrote to the outbox,
 * what the hub acknowledged, the receipts it dropped as older than the hub
 * keeps, and where the queue stood after it.
 */
export interface HubReportCounts {
  staged: ReportVolume;
  acknowledged: ReportVolume;
  /** Receipts dropped unsent because the hub would no longer keep them. */
  expired: number;
  /** Receipts dropped unsent to keep the outbox under its byte bound (`hub/host/report-bound.ts`); absent from a receipt written before the bound. */
  dropped?: ReportVolume;
  /**
   * Live bytes still above the outbox's byte bound after every eligible
   * receipt was dropped: current-state records and database overhead alone
   * exceed it. Absent when the bound was met.
   */
  overbound?: number;
  /** The newest revision staged and the hub's acknowledgement, after the tick. */
  revision: number;
  acknowledgement: number;
  /** Records still waiting for the hub, receipts not yet numbered included. */
  waiting: number;
  /** The drain stopped with records waiting because the tick's send window, the hub's busy answers or the tick's page cap ran out; the next tick sends on. */
  deferred?: true;
}

export interface TickReceipt {
  version: 1;
  runId: string;
  /** The plugin release that ran the tick (`lib/release.ts`); absent from a receipt written before releases were named. */
  release?: string;
  startedAt: string;
  finishedAt: string;
  completed: boolean;
  /** Whether the tick launched what the machine file enables. */
  apply: boolean;
  exitStatus: number;
  /** Why `--apply` was asked for with a machine file and nothing was started. */
  applyWithheld?: string;
  /** The machine file's accounts a drive's pass is never admitted on, and why: a vendor with no documented pass command, a Codex account while the pass deadline is `0`. */
  accountsNotAdmitted?: NotAdmitted[];
  credentialChecks?: import("./lib/credential-recheck.ts").CredentialCheckReport[];
  signInFallbacks?: { account: string; failure: string }[];
  accountWeights?: import("./lib/account-report.ts").AccountWeightReport[];
  /** The accounts that serve each launching stage; absent from older receipts and runs without a machine file. */
  stageAccounts?: Record<
    import("./lib/account-stages.ts").ServedStage,
    string[]
  >;
  /** The accounts that serve `pickup` at each complexity tier; absent from older receipts and runs without a machine file. */
  pickupTierAccounts?: Record<import("./lib/account-tiers.ts").Tier, string[]>;
  /** Launch records that do not read, left out of every count. */
  unreadableLaunches?: string[];
  /** Outcome rows that could not be written for records of repositories this tick did not read. */
  unloggedOutcomes?: string[];
  /** What `--apply` had the session runtime end of what the ended runs of repositories this tick did not read left (`end-runs.ts`); a run that left nothing is not listed. */
  endedRuns?: EndRunOutcome[];
  /** Why the outcome log's text copy was not brought up to date. */
  logCopyFailed?: string;
  /** Why the dashboard's line was not written: it keeps showing the tick before. */
  lineFailed?: string;
  /** The tick's unhealthy exit was solely every read refused before a rate limit's reset, so its failure row stands as it is (`lib/tick-settle.ts`); the dashboard write that follows it is the cause that counts. */
  quotaWait?: boolean;
  /** The repositories another tick held the observe lock of, so this tick neither read nor acted on them. */
  busy?: { path: string; heldBy: string }[];
  /** The hub has not answered successfully since this time. The tick reads directly. */
  hub?: { since: string; code: string; needsAttention?: true };
  /** How the host's report queue to the hub moved in this tick (`hub/host/report.ts`). */
  hubReport?: HubReportCounts;
  /** Why the tick's hub report failed, in staging or in sending; it leaves `hub` and the next ticks' hub reads alone, which only a failed hello or read sets. */
  hubReportFailure?: { code: string; reason: string };
  /** For `records.shared: hub`: the tick's batched renewal of the hub leases this host holds (`plugin/hub/host/renew.ts`); absent when it held none to renew or the hub serves no claims. */
  hubClaims?: import("../hub/host/renew.ts").RenewSummary;
  /** The outside systems that did not answer in this tick, so no further request went to them in it; the next tick probes each once before it reads on. */
  unanswered?: { system: string; class: string; reason: string }[];
  /** The trackers this tick had no credential for, each named once: it sent such a tracker nothing after its first call, and exits with the `unauthorized` class's status (`lib/no-credential.ts`). */
  noCredential?: import("./lib/no-credential.ts").NoCredential[];
  /** What started the tick: `timer`, `wake` (Jig's wake waiter), `command` (the `jig` command), or the name another launcher gave in `JIG_STARTED_BY`; absent when nothing said (`lib/tick-starter.ts`). */
  startedBy?: string;
  /** The forge's budget as the tick started, when it was low enough that the optional reads (thread samples, serialization's reads) were skipped. */
  lowBudget?: { remaining: number; limit: number; skipped: string[] };
  /** The host's gauges as the act phase read them, the load factor, each kind's reservation and the launches the load factor held or would hold (`lib/load.ts`); absent from a tick with no machine file. */
  load?: LineLoad;
  /** Why the host's load was not read: the tick admitted its launches by accounts alone. */
  loadUnread?: string;
  /** Milliseconds the tick spent in each of its phases; absent from a receipt written before phases were timed. */
  phasesMs?: Partial<Record<TickPhase, number>>;
  /** The defect that stopped the tick's closing steps; a receipt with one is not completed. */
  defect?: Defect;
  /** The failure ledger after the tick (`lib/failures.ts`): the actions backing off, and the rows at or past the notify threshold; absent when it holds none. */
  failures?: {
    backingOff: FailureEntry[];
    escalated: FailureEntry[];
  };
  /** Why the failure ledger's rows for the repositories and the tick were not written. */
  failuresUnwritten?: string;
  /** The classes that recur, as the reflection route recorded them, left them pending or would record them; absent when it had nothing to do. */
  reflection?: ReflectionReport;
  /** Set on the receipt of a tick that found the tick lock held, naming the holder: it holds only the upgrade its launcher ran, and did nothing else. */
  lockHeldBy?: string;
  /** The plugin upgrade the launcher ran before this tick (`runtime/upgrade-record.ts`); absent from a tick no timer started. */
  upgrade?: ScheduledUpgrade;
  /** Per-system balances and this tick's own spending. */
  outbound?: SystemSpending[];
  /** The ledger did not read; spending and balance are unknown. */
  outboundUnavailable?: boolean;
  /** Quotas the last hour's estimated spending empties before their refill horizon. */
  quotaRisks?: QuotaRisk[];
  /** Callers outside the tick and its passes whose calls to a system all failed in the last hours. */
  failingCallers?: FailingCaller[];
  /** The change probes whose interval the floor under it raised, or whose named interval is under the estimate's floor (`lib/probe-floor.ts`); absent from a tick with no machine file, or whose probe state did not read. */
  probeFloors?: ProbeInterval[];
  repos: RepoReport[];
}

/**
 * The phases of a tick: its start, the observe phase (every repository read
 * at once), the wait for the act lock, the act phase (each repository's
 * plan, log, launches and labels, in turn) and the close. A receipt written
 * before the phases split carries `repos` for the two together.
 */
export type TickPhase =
  | "start"
  | "observe"
  | "wait"
  | "act"
  | "repos"
  | "close";

export function stateRoot(): string {
  return join(homedir(), ".local", "state", "jig", "dispatch");
}

function receiptsRoot(root: string): string {
  return join(root, "receipts");
}

const RUN_ID = /^\d{4}-\d{2}-\d{2}T[\d-]+Z-\d+-[a-f\d]{8}$/;

export function newRunId(now: Temporal.Instant): string {
  const stamp = isoOf(now).replace(/[:.]/g, "-");
  return `${stamp}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
}

/** A receipt as stored, in its file and in the line: it names the release that ran its tick, whichever path wrote it. */
export function receiptJson(receipt: TickReceipt): string {
  return JSON.stringify({ release: releaseOf(), ...receipt }, withoutParts, 2);
}

/** A batch's members' own pickups serve only the tick's ordering (`Action.batchParts`); the receipt keeps the batch as it launched. */
function withoutParts(key: string, value: unknown): unknown {
  return key === "batchParts" ? undefined : value;
}

/** Write the receipt atomically; returns its path. */
export function writeReceipt(receipt: TickReceipt, root = stateRoot()): string {
  const dir = join(receiptsRoot(root), receipt.startedAt.slice(0, 10));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${receipt.runId}.json`);
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(fd, `${receiptJson(receipt)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  // The file's time is when it is published, which the morning report reads:
  // the fsync above can take arbitrarily long, so stamp it just before the
  // rename, which keeps it.
  const published = currentMs() / 1000;
  utimesSync(temporary, published, published);
  renameSync(temporary, path);
  return path;
}

/**
 * Write a published receipt again with what the tick added after it, keeping
 * the time it was published at.
 */
export function amendReceipt(receipt: TickReceipt, root = stateRoot()): void {
  const path = join(
    receiptsRoot(root),
    receipt.startedAt.slice(0, 10),
    `${receipt.runId}.json`,
  );
  const { atime, mtime } = statSync(path);
  utimesSync(writeReceipt(receipt, root), atime, mtime);
}

/** Every receipt's path, oldest first, of the days from `fromDay` on. */
export function receiptPaths(root = stateRoot(), fromDay = ""): string[] {
  let days: string[];
  try {
    days = readdirSync(receiptsRoot(root));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return days
    .filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= fromDay)
    .sort((a, b) => a.localeCompare(b))
    .flatMap((day) =>
      readdirSync(join(receiptsRoot(root), day))
        .filter(
          (name) =>
            name.endsWith(".json") && RUN_ID.test(basename(name, ".json")),
        )
        .sort()
        .map((name) => join(receiptsRoot(root), day, name)),
    );
}

/** The paths of the receipts kept for `fromMs`'s day and every day after it, oldest first: the receipts are kept by day, so an older day's are not listed. */
export function receiptPathsSince(
  fromMs: number,
  root = stateRoot(),
): string[] {
  const fromDay = isoOf(Temporal.Instant.fromEpochMilliseconds(fromMs)).slice(
    0,
    10,
  );
  return receiptPaths(root, fromDay);
}

/**
 * The path the receipt of `runId` is written to, or `null` when the run id
 * names no receipt file: a receipt is written under its run's date with the
 * run id as its name (`writeReceipt`).
 */
export function receiptPathOf(root: string, runId: string): string | null {
  return RUN_ID.test(runId)
    ? join(receiptsRoot(root), runId.slice(0, 10), `${runId}.json`)
    : null;
}

/** Whether a repository entry's `followupSince` is absent or a parseable time. */
function validFollowupSince(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    (typeof value === "string" && Number.isFinite(parseMs(value)))
  );
}

function isRepoEntry(value: unknown): boolean {
  return (
    isMapping(value) &&
    typeof value.path === "string" &&
    Array.isArray(value.actions) &&
    Array.isArray(value.records) &&
    Array.isArray(value.unplaced) &&
    value.unplaced.every(isMapping) &&
    value.records.every(isMapping) &&
    validFollowupSince(value.followupSince)
  );
}

/** A receipt, or `null` when the file does not hold one. */
export function readReceipt(path: string): TickReceipt | null {
  const read = receiptOrWhy(path);
  return typeof read === "string" ? null : read;
}

/** A receipt, or why the file does not hold one: the read's or the parse's error, or the shape it lacks. */
export function receiptOrWhy(path: string): TickReceipt | string {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    return String(err);
  }
  return isMapping(value) &&
    value.version === 1 &&
    typeof value.runId === "string" &&
    typeof value.startedAt === "string" &&
    typeof value.completed === "boolean" &&
    Array.isArray(value.repos) &&
    value.repos.every(isRepoEntry)
    ? (value as unknown as TickReceipt)
    : "it is not a tick's receipt";
}

/** Receipts read back for a run of failed ticks: each can be large, and a host failing for days holds thousands. */
const FAILED_RUN_READ = 100;

/** Whether a tick that ran passed: it completed with exit 0. */
function passed(receipt: TickReceipt): boolean {
  return receipt.completed && receipt.exitStatus === 0;
}

/**
 * A receipt read back for the last run: the tick's receipt when it ran,
 * `"held"` when it found the lock held and ran nothing (demonstrably no run),
 * `"invalid"` when the file does not hold a receipt (it may record a run that
 * cannot be interpreted, so it is no proof of none).
 */
function ranTick(path: string): TickReceipt | "held" | "invalid" {
  const receipt = readReceipt(path);
  if (receipt === null) return "invalid";
  return receipt.lockHeldBy !== undefined ? "held" : receipt;
}

/**
 * The newest receipt of a tick that ran, for `jig status` and `jig doctor`;
 * null when there is none. A tick that found the lock held ran nothing. A
 * failed one carries its reason and the failed ticks in a row it ends. Every
 * receipt file read, held or invalid ones included, spends one of
 * `FAILED_RUN_READ`; a run still going when they are spent is `capped`, and
 * with none that ran found by then the answer is `unread` when receipts
 * remain, null when there are none to read. A receipt that does not read is
 * an unknown tick, never an absent one: when it is newer than every tick that
 * ran the last run is `unread`, and when it lies inside a run of failed ticks
 * the run is `capped`, at least as long as counted.
 */
export function lastTick(root = stateRoot()): LastRun | null {
  const paths = receiptPaths(root).reverse();
  let reads = 0;
  const next = (
    from: number,
  ): { at: number; receipt: TickReceipt } | "invalid" | null => {
    for (let at = from; at < paths.length && reads < FAILED_RUN_READ; at++) {
      reads++;
      const receipt = ranTick(paths[at] as string);
      if (receipt === "invalid") return "invalid";
      if (receipt !== "held") return { at, receipt };
    }
    return null;
  };
  const newest = next(0);
  if (newest === "invalid" || newest === null) {
    // Receipts left unread, or one that does not read, are an unknown
    // history, not an absent one.
    return newest === "invalid" ||
      (reads >= FAILED_RUN_READ && reads < paths.length)
      ? {
          runId: "",
          startedAt: "",
          completed: false,
          exitStatus: 1,
          path: paths[0] as string,
          unread: reads,
        }
      : null;
  }
  const { receipt } = newest;
  const path = paths[newest.at] as string;
  const last: LastRun = {
    runId: receipt.runId,
    startedAt: receipt.startedAt,
    completed: receipt.completed,
    exitStatus: receipt.exitStatus,
    path,
  };
  if (passed(receipt)) return last;
  let runs = 1;
  let since = receipt.startedAt;
  let from = newest.at + 1;
  let capped = false;
  for (;;) {
    const earlier = next(from);
    if (earlier === "invalid") {
      capped = true;
      break;
    }
    if (earlier === null) {
      // Every read is the next file in order, so `reads` is how far the scan got.
      capped = reads >= FAILED_RUN_READ && reads < paths.length;
      break;
    }
    if (passed(earlier.receipt)) break;
    runs++;
    since = earlier.receipt.startedAt;
    from = earlier.at + 1;
  }
  return {
    ...last,
    reason: tickFailure(receipt),
    failing: {
      runs,
      since,
      capped,
    },
  };
}

/**
 * The follow-up window's start for a repository, as the latest completed
 * receipt that names it recorded; `null` when no receipt does.
 */
export function previousFollowupSince(
  repoPath: string,
  root = stateRoot(),
): string | null {
  for (const path of receiptPaths(root).reverse()) {
    const receipt = readReceipt(path);
    if (receipt === null || !receipt.completed) continue;
    const repo = receipt.repos.find((r) => r.path === repoPath);
    if (repo?.followupSince) return repo.followupSince;
  }
  return null;
}

/** What the prune's choice needs of one completed receipt: the repositories it names and those it holds a follow-up window for. */
interface PruneSummary {
  named: string[];
  windowed: string[];
}

/** A receipt read for the prune and dropped at once, leaving what its choice needs; `undefined` when it is not a completed receipt, which no rule keeps. */
function pruneSummary(path: string): PruneSummary | undefined {
  const receipt = readReceipt(path);
  if (receipt === null || !receipt.completed) return undefined;
  return {
    named: receipt.repos.map((repo) => repo.path),
    windowed: receipt.repos
      .filter((repo) => repo.followupSince)
      .map((repo) => repo.path),
  };
}

/** Whether a receipt's day ended before the cutoff, so the prune may remove it. */
function pastCutoff(path: string, cutoff: number): boolean {
  const day = parseMs(`${basename(dirname(path))}T00:00:00Z`);
  return Number.isFinite(day) && day + 86_400_000 <= cutoff;
}

/** The repositories the receipts past the cutoff name and hold windows for: bounded by the repositories, not the receipts. */
interface OldReceipts {
  named: Set<string>;
  windowed: Set<string>;
}

/** Read each receipt past the cutoff once, dropping it at once and keeping only the repositories it names and holds windows for. */
function summarizeOld(old: Set<string>): OldReceipts {
  const found: OldReceipts = { named: new Set(), windowed: new Set() };
  for (const path of old) {
    const summary = pruneSummary(path);
    if (summary === undefined) continue;
    for (const repo of summary.named) found.named.add(repo);
    for (const repo of summary.windowed) found.windowed.add(repo);
  }
  return found;
}

/** Remove the repositories a receipt names and holds windows for from those still pending; whether it is the latest receipt for any of them. */
function settle(summary: PruneSummary, pending: OldReceipts): boolean {
  let latest = false;
  for (const repo of summary.named)
    latest = pending.named.delete(repo) || latest;
  for (const repo of summary.windowed)
    latest = pending.windowed.delete(repo) || latest;
  return latest;
}

/**
 * The receipts past the cutoff to keep whatever their age: the latest
 * completed one overall, the latest naming each repository, and the latest
 * holding each repository's follow-up window. Each receipt is read on its
 * own and dropped once summarized, so the memory this takes holds one
 * receipt and the repositories, never a summary per receipt. The newer receipts are read newest
 * first only until each repository an old one names has a newer receipt
 * naming it, and each it holds a window for a newer window: past that point
 * no receipt can make an old one the latest of anything.
 */
function keptPastCutoff(paths: string[], old: Set<string>): Set<string> {
  const pending = summarizeOld(old);
  const keep = new Set<string>();
  let newestCompleted = false;
  const settled = () =>
    newestCompleted && pending.named.size + pending.windowed.size === 0;
  for (let at = paths.length - 1; at >= 0 && !settled(); at--) {
    const path = paths[at] as string;
    const summary = pruneSummary(path);
    if (summary === undefined) continue;
    const latest = settle(summary, pending) || !newestCompleted;
    newestCompleted = true;
    if (latest && old.has(path)) keep.add(path);
  }
  return keep;
}

/** Remove receipts past the retention, except those `keptPastCutoff` keeps. */
export function pruneReceipts(
  nowMs: number,
  root = stateRoot(),
  days = RETENTION_DAYS,
): string[] {
  const paths = receiptPaths(root);
  const cutoff = nowMs - days * 86_400_000;
  const old = new Set(paths.filter((path) => pastCutoff(path, cutoff)));
  if (old.size === 0) return [];
  const keep = keptPastCutoff(paths, old);
  const removed: string[] = [];
  for (const path of old) {
    if (keep.has(path)) continue;
    rmSync(path, { force: true });
    removed.push(path);
  }
  return removed;
}

/** Seconds an unreadable or empty lock is given before it counts as abandoned. */
const LOCK_GRACE_MS = 10_000;
/** The content a reclaim guard holds once its owner is done with it. */
const FINISHED = "finished";

/**
 * Publish `text` at `path` whole and only when nothing is there: it is
 * written to a private file that is then linked to the path, so the file
 * never exists empty and only one writer can create it. False when
 * something already is there.
 */
function publishOnce(path: string, text: string): boolean {
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  try {
    linkSync(temporary, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** A lock or guard file holding this process's pid, published by `publishOnce`. */
function publishLock(path: string): boolean {
  return publishOnce(path, String(process.pid));
}

/** Where the identity of a lock's holder is recorded, beside the pid the lock itself holds. */
const holderFile = (path: string) => `${path}.holder`;

/**
 * Record this process's identity (`shared/liveness.ts`) beside the lock it
 * has just taken: its host, its boot, its pid and its start time. The lock
 * itself keeps only the pid, which every version of the tick reads. A record
 * that cannot be written leaves the lock judged by its pid alone.
 */
function recordHolder(path: string): void {
  const staged = `${holderFile(path)}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(staged, encodeIdentity(lockIdentity()), { mode: 0o600 });
    renameSync(staged, holderFile(path));
  } catch (err) {
    swallow(
      err,
      `${holderFile(path)} cannot be written; the pid alone decides`,
    );
    rmSync(staged, { force: true });
  }
}

/** A lock file's text; `null` when it cannot be read. */
function lockText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    swallow(err, `${path} cannot be read`);
    return null;
  }
}

/**
 * The holder a lock's text names: the identity recorded beside it when that
 * names the same pid and was written no earlier than the lock, else the pid
 * alone, as a lock with no record beside it (a guard, or one an earlier
 * version took) is judged; `null` while the lock is empty or finished.
 */
function holderOf(path: string, text: string | null): ProcessIdentity | null {
  const pid = text?.trim() ?? "";
  if (!/^[1-9][0-9]*$/.test(pid) || !Number.isSafeInteger(Number(pid)))
    return null;
  try {
    const recorded = decodeIdentity(readFileSync(holderFile(path), "utf8"));
    if (
      recorded !== null &&
      String(recorded.pid) === pid &&
      statSync(holderFile(path)).mtimeMs >= statSync(path).mtimeMs
    )
      return recorded;
  } catch (err) {
    swallow(err, `no holder recorded beside ${path}; its pid decides`);
  }
  return legacyIdentity(Number(pid));
}

function lockHolder(path: string): ProcessIdentity | null {
  return holderOf(path, lockText(path));
}

/**
 * Whether a holder is gone: judged dead because no process has its pid, its
 * pid now belongs to a process that started at another time, or it ran
 * before this host last restarted. A holder that cannot be judged keeps its
 * lock.
 */
function holderGone(holder: ProcessIdentity): boolean {
  const verdict = isAliveSync(holder);
  return verdict.ok && verdict.value.state === "dead";
}

/** Whether the lock file at `path`, whose text is `text`, is abandoned: its holder gone, or none written within the grace. */
function abandoned(path: string, text: string | null): boolean {
  const holder = holderOf(path, text);
  return holder === null ? olderThan(path, LOCK_GRACE_MS) : holderGone(holder);
}

function olderThan(path: string, ms: number): boolean {
  try {
    return currentMs() - statSync(path).mtimeMs > ms;
  } catch (err) {
    swallow(err, `${path} is gone`);
    return false;
  }
}

/** Whether a lock file's owner is gone: dead, or never wrote its identity within the grace. */
function ownerGone(file: string): boolean {
  if (finished(file)) return true;
  return abandoned(file, lockText(file));
}

/** Whether a guard was marked finished by its owner. */
function finished(file: string): boolean {
  try {
    return readFileSync(file, "utf8").trim() === FINISHED;
  } catch (err) {
    swallow(err, `${file} cannot be read`);
    return false;
  }
}

/** The guards of a lock, oldest generation first. */
function guardsOf(path: string): { generation: number; file: string }[] {
  const prefix = `${basename(path)}.reclaim.`;
  const found: { generation: number; file: string }[] = [];
  for (const name of readdirSync(dirname(path)))
    if (name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
      found.push({
        generation: Number(name.slice(prefix.length)),
        file: join(dirname(path), name),
      });
  return found.sort((a, b) => a.generation - b.generation);
}

/**
 * Remove the guards below the newest generation whose owners are gone. The
 * newest guard stays, finished or not, so the next generation is always above
 * every one ever published and a number is never reused.
 */
function sweepGuards(path: string): void {
  const all = guardsOf(path);
  for (const g of all.slice(0, -1))
    if (ownerGone(g.file)) rmSync(g.file, { force: true });
}

/** Replace the lock under the guard when it is still the abandoned one the caller saw. */
function replaceSeen(path: string, seen: string | null): boolean {
  const now = lockText(path);
  if (now !== seen || !abandoned(path, now)) return false;
  rmSync(path, { force: true });
  if (!publishLock(path)) return false;
  recordHolder(path);
  return true;
}

/**
 * Replace a lock the caller saw to be abandoned. Contenders serialize on a
 * guard and re-read the lock under it, so a lock another tick took in the
 * meantime is left alone. A guard is never removed on someone else's
 * observation: a contender publishes the guard of the generation after the
 * newest one, whose owner is gone or which is marked finished, and yields when
 * a newer generation than its own exists. The newest guard is kept, so
 * generations only grow and two contenders never hold the same abandoned lock
 * at once.
 */
function reclaim(path: string, seen: string | null): boolean {
  const newest = guardsOf(path).at(-1);
  if (newest !== undefined && !ownerGone(newest.file)) return false;
  const generation = (newest?.generation ?? 0) + 1;
  const guard = `${path}.reclaim.${generation}`;
  if (!publishLock(guard)) return false;
  try {
    return (
      !guardsOf(path).some((g) => g.generation > generation) &&
      replaceSeen(path, seen)
    );
  } finally {
    writeFileSync(guard, FINISHED);
    sweepGuards(path);
  }
}

/**
 * The index of this tick among the ticks that applied launches, kept in the
 * state directory and advanced by one per call, so rotation does not depend
 * on the timer's interval or on when a tick happens to start. Call it only
 * while holding the tick lock. A counter that is missing or malformed starts
 * over; one that cannot be read or written returns the reason, for an index that
 * is not recorded would repeat and the tick must launch nothing rather than
 * retry the same targets forever.
 */
export function nextTickIndex(root = stateRoot()): number | { failed: string } {
  const path = join(root, "tick-index");
  let last = -1;
  try {
    const value = Number(readFileSync(path, "utf8").trim());
    if (Number.isSafeInteger(value) && value >= 0) last = value;
  } catch (err) {
    // A counter that does not exist yet starts the count; one that cannot be read is an I/O fault.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      swallow(err, `${path} cannot be read`);
      return { failed: `${path} cannot be read: ${failureText(err)}` };
    }
  }
  const index = last + 1;
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    writeFileSync(path, `${index}\n`, { mode: 0o600 });
  } catch (err) {
    swallow(err, `${path} cannot be written`);
    return { failed: `${path} cannot be written: ${failureText(err)}` };
  }
  return index;
}

/** A lock: its release, or who holds it. */
export type Lock = { release: () => void } | { heldBy: string };

/** Take the lock at `path`, taking over one whose holder is gone; its release, or the holder. */
function takeLockAt(path: string): Lock {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const release = () => {
    // Only the owner removes the lock: a replaced one belongs to another tick.
    // Its record goes first, so the lock is never left naming a holder it does not have.
    if (lockHolder(path)?.pid !== process.pid) return;
    rmSync(holderFile(path), { force: true });
    rmSync(path, { force: true });
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    if (publishLock(path)) {
      recordHolder(path);
      return { release };
    }
    const seen = lockText(path);
    if (!abandoned(path, seen)) {
      const holder = holderOf(path, seen);
      const who =
        holder === null ? "a process not yet named" : describeIdentity(holder);
      return { heldBy: `${who} (${path})` };
    }
    if (reclaim(path, seen)) return { release };
  }
  return { heldBy: path };
}

/**
 * The act lock, `tick.lock`: one tick decides per machine. It is the file every
 * earlier version took for its whole tick, so a tick of an older version and
 * one of this version never act at once. Returns its release, or the holder.
 */
export function takeTickLock(root = stateRoot()): Lock {
  return takeLockAt(join(root, "tick.lock"));
}

/**
 * A repository's observe lock, under `observe/` and named by its path's
 * digest: held by one tick from the start of its reads of the repository
 * until its act phase is done with it, so no tick acts on a repository from
 * reads another tick made before acting on it.
 */
export function takeObserveLock(path: string, root = stateRoot()): Lock {
  return takeObserveKey(resolve(path), root);
}

/**
 * A forge repository's observe lock: the records an observation reads and
 * writes belong to the repository, not to a checkout of it, so two checkouts
 * of one repository exclude each other through this lock, taken once the
 * observation knows which repository its checkout is.
 */
export function takeRepositoryLock(slug: string, root = stateRoot()): Lock {
  return takeObserveKey(`repository:${slug}`, root);
}

/**
 * The lock of a repository's conflict rates refresh
 * (`lib/conflict-rates-refresh.ts`), taken after the act phase, so two ticks
 * that acted on the repository never run the refresh together, and neither
 * holds a lock another tick's observe or act phase waits for.
 */
export function takeRatesLock(slug: string, root = stateRoot()): Lock {
  const digest = createHash("sha256").update(slug).digest("hex");
  return takeLockAt(
    join(root, "conflict-rates", `${digest.slice(0, 16)}.lock`),
  );
}

/**
 * The progress review's lock, taken after the act phase: one process reviews
 * on a host at a time, holding no lock a tick's observe or act phase waits
 * for.
 */
export function takeReviewLock(root = stateRoot()): Lock {
  return takeLockAt(join(root, "progress-review.lock"));
}

function takeObserveKey(key: string, root: string): Lock {
  const digest = createHash("sha256").update(key).digest("hex");
  return takeLockAt(join(root, "observe", `${digest.slice(0, 16)}.lock`));
}
