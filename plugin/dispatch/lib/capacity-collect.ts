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
 * so (`telemetryGap`), never zero by mistake.
 */
import type {
  CapacitySnapshot,
  StandingWall,
} from "../../shared/capacity/snapshot.ts";
import type { QuotaReading } from "../../shared/agent-harness/port.ts";
import { NAME_SHAPE } from "../../shared/capacity/snapshot.ts";
import { USAGE_WINDOWS } from "../../shared/outbound/opencode-go-usage.ts";
import { validateSnapshot } from "../../shared/capacity/validate.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentMs, isoFromMs, parseMs } from "../../shared/time.ts";
import { stateRoot } from "../receipts.ts";
import {
  buildCapacitySnapshot,
  type CapacityWindow,
  type ReviewRow,
} from "./capacity-core.ts";
import { listSessionFiles, readSessions } from "./capacity-sessions.ts";
import { readState, readTicks } from "./capacity-state.ts";
import { type UnreadItem, UnreadLog } from "./capacity-unread.ts";
import {
  type MachineAccount,
  type MachineConfig,
  readMachineConfig,
} from "./machine-config.ts";
import { readReviewUsage } from "./review-usage-db.ts";
import { readUsageReading } from "./usage-windows.ts";
import { accountWall } from "./walls.ts";

const DAY_MS = 86_400_000;
/** The window's default length, in days. */
export const CAPACITY_DAYS = 14;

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
  /** The machine file as read; read from its place when absent. */
  machine?: MachineConfig | null;
  nowMs?: number;
  /** Handed each input left out, with its path and cause; the report counts them only. */
  onUnread?: (item: UnreadItem) => void;
}

/** A name the report may carry: the account's own, else its position. */
function reportName(name: string, at: number): string {
  return NAME_SHAPE.test(name) ? name : `account-${at + 1}`;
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
    walls.set(names.get(account.name) as string, {
      resetAt: isoFromMs(parseMs(wall.resetAt)),
      refusal: wall.refusal ?? null,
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

/** Every review export's rows; the first that is refused stops the report. */
function readReviews(
  paths: readonly string[],
  window: CapacityWindow,
): Outcome<
  { rows: ReviewRow[]; sources: CapacitySnapshot["reviewSources"] },
  CapacityCode
> {
  const rows: ReviewRow[] = [];
  const sources: CapacitySnapshot["reviewSources"] = [];
  for (const [i, path] of paths.entries()) {
    const read = readReviewUsage(path, window, `review-${i + 1}`);
    if (!read.ok) return read;
    rows.push(...read.value.rows);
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

/** This host's `capacity-snapshot/v1` report over the `days` before now; or why it could not be made. */
export function collectCapacity(
  options: CapacityOptions = {},
): Outcome<CapacitySnapshot, CapacityCode> {
  const nowMs = options.nowMs ?? currentMs();
  const root = options.root ?? stateRoot();
  const window = {
    sinceMs: nowMs - (options.days ?? CAPACITY_DAYS) * DAY_MS,
    untilMs: nowMs,
  };
  const machine = machineOf(options);
  if (!machine.ok) return machine;
  const accounts = machine.value?.accounts ?? [];
  const names = new Map(
    accounts.map((a, i) => [a.name, reportName(a.name, i)]),
  );
  const reviews = readReviews(options.reviewDatabases ?? [], window);
  if (!reviews.ok) return reviews;
  const unread = new UnreadLog(options.onUnread);
  const state = readState(root, window, accounts, names, unread);
  if (!state.ok)
    return failed(
      "unreadable",
      state.failure.reason,
      state.failure.cause ?? state.failure,
    );
  const ticks = attempt("unreadable", "the tick receipts did not read", () =>
    readTicks(root, window, names, unread),
  );
  if (!ticks.ok) return ticks;
  const listed = listSessionFiles(accounts, names, window, unread);
  const sessions = readSessions(listed.files, window, unread, listed.partial);
  const gaps = listed.gaps;
  const walls = attempt("unreadable", "the account walls did not read", () =>
    wallsOf(accounts, names, root, nowMs),
  );
  if (!walls.ok) return walls;
  const usage = attempt("unreadable", "the usage windows did not read", () =>
    usageOf(accounts, names, root, window, nowMs),
  );
  if (!usage.ok) return usage;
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
        usage: usage.value.get(name) ?? null,
      };
    }),
    launches: state.value.launches,
    ticks: ticks.value,
    startup: state.value.startup,
    walls: walls.value,
    sessions,
    reviews: reviews.value.rows,
    reviewSources: reviews.value.sources,
    unread: unread.counts,
  });
  return validateSnapshot(snapshot);
}
