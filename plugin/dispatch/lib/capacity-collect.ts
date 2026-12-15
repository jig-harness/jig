/**
 * The I/O edge of `jig dispatch capacity`: it reads this host's dispatch
 * state, tick receipts, machine file, account walls, its accounts' session
 * files (through each harness's `telemetry`, ADR-0026) and any review-usage
 * exports it is given, and hands the facts to `capacity-core.ts`. It is the
 * collector another program imports (`collectCapacity`).
 *
 * It changes nothing and sends nothing: the state database is opened
 * read-only, a wall whose reset has passed is left in place, and no call
 * leaves the machine. A quota reading is what a program already recorded
 * in its own session files here. A harness with no `telemetry`, or whose
 * sessions are not in files, leaves its account's tokens unread and says
 * so (`telemetryGap`), never zero by mistake. It reads the `jig worker`
 * telemetry file beside the dispatcher's state directory into the report's
 * worker section (`capacity-workers.ts`). The hourly concurrency series is
 * carried beside the snapshot, for the dashboard's sparkline alone.
 */
import { realpathSync } from "node:fs";
import type {
  CapacitySnapshot,
  StandingWall,
} from "../../shared/capacity/snapshot.ts";
import type { DashboardConcurrencyHours } from "./dashboard-contract.ts";
import type { QuotaReading } from "../../shared/agent-harness/port.ts";
import { NAME_SHAPE } from "../../shared/capacity/snapshot.ts";
import { USAGE_WINDOWS } from "../../shared/outbound/opencode-go-usage.ts";
import { validateSnapshot } from "../../shared/capacity/validate.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentMs, isoFromMs, parseMs } from "../../shared/time.ts";
import { stateRoot } from "../receipts.ts";
import {
  buildCapacitySnapshot,
  CONCURRENCY_HOUR_MINUTES,
  type CapacityWindow,
  concurrencyHours,
  type ReviewRow,
} from "./capacity-core.ts";
import { listSessionFiles, readSessions } from "./capacity-sessions.ts";
import {
  readWorkerTelemetry,
  summarizeWorkers,
  workerTelemetryPath,
  workersDirectory,
} from "./capacity-workers.ts";
import { type DispatchCost, readState, readTicks } from "./capacity-state.ts";
import { type UnreadItem, UnreadLog } from "./capacity-unread.ts";
import {
  type MachineAccount,
  type MachineConfig,
  readMachineConfig,
} from "./machine-config.ts";
import { readReviewUsage } from "./review-usage-db.ts";
import { readUsageReading } from "./usage-windows.ts";
import { accountWall } from "./walls.ts";
import { CAPACITY_DAYS } from "./command-constants.ts";

const DAY_MS = 86_400_000;

export type CapacityCode =
  | "unreadable"
  | "wrong-schema"
  | "unknown-version"
  | "invalid";

export interface CapacityOptions {
  /** The window's length in days, ending now. */
  days?: number;
  /** Review-usage exports to join. */
  reviewDatabases?: readonly string[];
  /** The dispatcher's state directory. */
  root?: string;
  /** The `jig worker` state directory; by default `workers` beside the dispatcher's state directory. */
  workersDir?: string;
  /** The machine file as read; read from its place when absent. */
  machine?: MachineConfig | null;
  nowMs?: number;
  /** Handed each input left out, with its path and cause; the report counts them only. */
  onUnread?: (item: UnreadItem) => void;
}

interface CapacityCollection {
  snapshot: CapacitySnapshot;
  dispatchCost: DispatchCost | undefined;
  /** The hourly concurrency the dashboard draws; it stays out of the snapshot. */
  concurrencyHours: DashboardConcurrencyHours;
}

/**
 * The name each account is reported under: its own, else one from its
 * position that no account of the machine file already has.
 */
function reportNames(accounts: readonly MachineAccount[]): Map<string, string> {
  const taken = new Set(
    accounts.map((a) => a.name).filter((n) => NAME_SHAPE.test(n)),
  );
  return new Map(
    accounts.map((account, at) => {
      if (NAME_SHAPE.test(account.name)) return [account.name, account.name];
      let name = `account-${at + 1}`;
      while (taken.has(name)) name = `${name}-unnamed`;
      taken.add(name);
      return [account.name, name];
    }),
  );
}

function wallsOf(
  accounts: readonly MachineAccount[],
  names: ReadonlyMap<string, string>,
  root: string,
  nowMs: number,
): Map<string, StandingWall> {
  const walls = new Map<string, StandingWall>();
  for (const account of accounts) {
    const wall = accountWall(account, nowMs, root, false);
    if (wall === null) continue;
    const refusal =
      wall.refusal === "rate-limited" ||
      wall.refusal === "too-costly" ||
      wall.refusal === "unauthorized"
        ? wall.refusal
        : null;
    walls.set(names.get(account.name) as string, {
      resetAt: isoFromMs(parseMs(wall.resetAt)),
      refusal,
    });
  }
  return walls;
}

/** The length of each of a provider's usage windows, in minutes; a month has no fixed one. */
const USAGE_WINDOW_MINUTES = { rolling: 300, weekly: 10_080, monthly: null };

/**
 * The usage windows the dispatcher last read and kept for each account whose
 * provider reports them; no request is sent. The dispatcher keeps a reading
 * until the next, so one taken before the report's window or with no
 * readable time is left out, and so is a window that has reset since.
 */
function usageOf(
  accounts: readonly MachineAccount[],
  names: ReadonlyMap<string, string>,
  root: string,
  window: CapacityWindow,
  nowMs: number,
): Map<string, QuotaReading> {
  const readings = new Map<string, QuotaReading>();
  for (const account of accounts) {
    const kept = readUsageReading(account, root);
    if (kept === null || kept.readAt === null || kept.windows === null)
      continue;
    const readMs = parseMs(kept.readAt);
    if (!Number.isFinite(readMs) || readMs < window.sinceMs) continue;
    const windows = kept.windows;
    const standing = USAGE_WINDOWS.filter(
      (name) => parseMs(windows[name].resetsAt) > nowMs,
    );
    if (standing.length === 0) continue;
    readings.set(names.get(account.name) as string, {
      observedAt: isoFromMs(readMs),
      plan: null,
      windows: standing.map((name) => ({
        name,
        usedPercent: Math.max(0, windows[name].percent),
        windowMinutes: USAGE_WINDOW_MINUTES[name],
        resetsAt: windows[name].resetsAt,
      })),
    });
  }
  return readings;
}

function readAccountQuota(
  accounts: readonly MachineAccount[],
  names: ReadonlyMap<string, string>,
  root: string,
  window: CapacityWindow,
  nowMs: number,
  consumptionOnly = false,
): Outcome<
  { walls: Map<string, StandingWall>; usage: Map<string, QuotaReading> },
  "unreadable"
> {
  if (consumptionOnly) return ok({ walls: new Map(), usage: new Map() });
  const walls = attempt("unreadable", "the account walls did not read", () =>
    wallsOf(accounts, names, root, nowMs),
  );
  if (!walls.ok) return walls;
  const usage = attempt("unreadable", "the usage windows did not read", () =>
    usageOf(accounts, names, root, window, nowMs),
  );
  return usage.ok ? ok({ walls: walls.value, usage: usage.value }) : usage;
}

/** A path as the file it names, so one export given twice is read once. */
function sameFile(path: string): string {
  const real = attempt("unreadable", "its real path did not read", () =>
    realpathSync(path),
  );
  return real.ok ? real.value : path;
}

/** Every review export's rows, each file once; the first that is refused stops the report. */
function readReviews(
  paths: readonly string[],
  window: CapacityWindow,
): Outcome<
  { rows: ReviewRow[]; sources: CapacitySnapshot["reviewSources"] },
  CapacityCode
> {
  const rows: ReviewRow[] = [];
  const sources: CapacitySnapshot["reviewSources"] = [];
  const files = new Map(paths.map((p) => [sameFile(p), p]));
  for (const [i, path] of [...files.values()].entries()) {
    const read = readReviewUsage(path, window, `review-${i + 1}`);
    if (!read.ok) return read;
    for (const row of read.value.rows) rows.push({ ...row, input: i });
    sources.push({
      source: read.value.source,
      reviews: new Set(read.value.rows.map((r) => r.reviewId)).size,
      rowsLeftOut: read.value.rowsLeftOut,
    });
  }
  return ok({ rows, sources });
}

function machineOf(
  options: CapacityOptions,
): Outcome<MachineConfig | null, CapacityCode> {
  if (options.machine !== undefined) return ok(options.machine);
  const read = readMachineConfig();
  return read.ok
    ? read
    : failed(
        "unreadable",
        read.failure.reason,
        read.failure.cause ?? read.failure,
      );
}

function completeReport(
  snapshot: CapacitySnapshot,
  workersDir: string,
  window: CapacityWindow,
  names: ReadonlyMap<string, string>,
  unread: UnreadLog,
  dispatchCost: DispatchCost | undefined,
  hours: DashboardConcurrencyHours,
): Outcome<CapacityCollection, CapacityCode> {
  const workerFile = workerTelemetryPath(workersDir);
  const workerUnread = (cause: string) =>
    unread.add("workerTelemetry", workerFile, cause);
  const workerRead = readWorkerTelemetry(
    workerFile,
    window,
    names,
    workerUnread,
  );
  if (workerRead.file === "unreadable") workerUnread(workerRead.cause);
  const workers = summarizeWorkers(workerRead);
  const checked = validateSnapshot(
    workers === undefined ? snapshot : { ...snapshot, workers },
  );
  return checked.ok
    ? ok({ snapshot: checked.value, dispatchCost, concurrencyHours: hours })
    : checked;
}

function collectReport(
  options: CapacityOptions,
  consumptionOnly: boolean,
): Outcome<CapacityCollection, CapacityCode> {
  const nowMs = options.nowMs ?? currentMs();
  const root = options.root ?? stateRoot();
  const window = {
    sinceMs: nowMs - (options.days ?? CAPACITY_DAYS) * DAY_MS,
    untilMs: nowMs,
  };
  const machine = machineOf(options);
  if (!machine.ok) return machine;
  const accounts = machine.value?.accounts ?? [];
  const names = reportNames(accounts);
  const reviews = readReviews(options.reviewDatabases ?? [], window);
  if (!reviews.ok) return reviews;
  const unread = new UnreadLog(options.onUnread);
  const state = readState(
    root,
    window,
    accounts,
    names,
    unread,
    consumptionOnly,
  );
  if (!state.ok)
    return failed(
      "unreadable",
      state.failure.reason,
      state.failure.cause ?? state.failure,
    );
  const ticks = consumptionOnly
    ? ok([])
    : attempt("unreadable", "the tick receipts did not read", () =>
        readTicks(root, window, names, unread),
      );
  if (!ticks.ok) return ticks;
  const listed = listSessionFiles(accounts, names, window, unread);
  const sessions = readSessions(listed.files, window, unread, listed.partial);
  const gaps = listed.gaps;
  const quota = readAccountQuota(
    accounts,
    names,
    root,
    window,
    nowMs,
    consumptionOnly,
  );
  if (!quota.ok) return quota;
  const snapshot = buildCapacitySnapshot({
    window,
    nowMs,
    accounts: accounts.map((a) => {
      const name = names.get(a.name) as string;
      return {
        name,
        harness: NAME_SHAPE.test(a.vendor) ? a.vendor : "unknown",
        gap: gaps.get(name) ?? null,
        partial: listed.partial.has(name),
        usage: quota.value.usage.get(name) ?? null,
      };
    }),
    launches: state.value.launches,
    ticks: ticks.value,
    startup: state.value.startup,
    walls: quota.value.walls,
    sessions,
    reviews: reviews.value.rows,
    reviewSources: reviews.value.sources,
    unread: unread.counts,
  });
  return completeReport(
    snapshot,
    options.workersDir ?? workersDirectory(root),
    window,
    names,
    unread,
    state.value.dispatchCost,
    // The sparkline's series reads the same launches and window as the
    // snapshot's samples, and is carried beside the snapshot, never in it.
    {
      stepMinutes: CONCURRENCY_HOUR_MINUTES,
      buckets: concurrencyHours(state.value.launches, window).map((hour) => ({
        at: isoFromMs(hour.atMs),
        launches: hour.launches,
      })),
      // A launch record that did not read, and one still open that started
      // before the read's look-back, both leave launches out: the series then
      // holds at least what it counts, and says so.
      complete:
        unread.counts.launchRecords === 0 && !state.value.openBeforeLookback,
    },
  );
}

/** This host's `capacity-snapshot/v1` report over the `days` before now; or why it could not be made. */
export function collectCapacity(
  options: CapacityOptions = {},
): Outcome<CapacitySnapshot, CapacityCode> {
  const report = collectReport(options, false);
  return report.ok ? ok(report.value.snapshot) : report;
}

/** The dashboard reads consumption and dispatch prices. Its account quota details come from the line. */
export function collectDispatchConsumption(
  options: Pick<CapacityOptions, "root" | "days" | "nowMs" | "onUnread">,
): Outcome<CapacityCollection, CapacityCode> {
  return collectReport(options, true);
}
