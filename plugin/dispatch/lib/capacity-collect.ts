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
import { closeSync, openSync, readSync, realpathSync } from "node:fs";
import { harnessNamed } from "../../shared/agent-harness/index.ts";
import type {
  AgentHarness,
  QuotaReading,
  SessionFile,
  SessionTelemetry,
} from "../../shared/agent-harness/port.ts";
import { addToModel } from "../../shared/agent-harness/token-anatomy.ts";
import type {
  AccountTelemetry,
  CapacitySnapshot,
  StandingWall,
  TelemetryGap,
} from "../../shared/capacity/snapshot.ts";
import { NAME_SHAPE } from "../../shared/capacity/snapshot.ts";
import { validateSnapshot } from "../../shared/capacity/validate.ts";
import { isMapping } from "../../shared/config-layers.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentMs, isoFromMs, parseMs } from "../../shared/time.ts";
import { forEachDirEntry } from "../../skills/drive-pr/scripts/lib/quota/types.ts";
import { receiptOrWhy, receiptPathsSince, stateRoot } from "../receipts.ts";
import {
  buildCapacitySnapshot,
  type CapacityWindow,
  type LaunchFacts,
  type ReviewRow,
  type SessionFacts,
  type TickWeights,
} from "./capacity-core.ts";
import {
  type MachineAccount,
  type MachineConfig,
  readMachineConfig,
} from "./machine-config.ts";
import { readReviewUsage } from "./review-usage-db.ts";
import { readRoundSessions } from "./round-sessions.ts";
import { readOnlyStateDb } from "./state.ts";
import { accountWall } from "./walls.ts";

const DAY_MS = 86_400_000;
/** The window's default length, in days. */
export const CAPACITY_DAYS = 14;
/** How far before the window launches are read, so one still running at its start counts toward concurrency. */
const LOOKBACK_MS = 2 * DAY_MS;
/** The size of one read of a session file. */
const CHUNK = 1024 * 1024;

const ACTIONS = new Set(["pickup", "rearm", "followup", "steward", "takeover"]);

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
}

/** Each line of the file at `path`, read a chunk at a time so a large transcript is never held whole. */
function forEachLine(path: string, onLine: (line: string) => void): void {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(CHUNK);
    let carry = "";
    for (;;) {
      const read = readSync(fd, buffer, 0, CHUNK, null);
      if (read === 0) break;
      const lines = (carry + buffer.toString("utf8", 0, read)).split("\n");
      carry = lines.pop() ?? "";
      for (const line of lines) onLine(line);
    }
    if (carry !== "") onLine(carry);
  } finally {
    closeSync(fd);
  }
}

/** A name the report may carry: the account's own, else its position. */
function reportName(name: string, at: number): string {
  return NAME_SHAPE.test(name) ? name : `account-${at + 1}`;
}

function mergeQuota(
  a: QuotaReading | null,
  b: QuotaReading | null,
): QuotaReading | null {
  if (a === null) return b;
  if (b === null) return a;
  return b.observedAt > a.observedAt ? b : a;
}

interface ListedFile {
  session: string;
  reader: NonNullable<AgentHarness["telemetry"]>["reader"];
  /** The accounts whose directories hold it: several where they share one store. */
  accounts: Set<string>;
}

/** Each dispatch account's session files over the window, once per file however many accounts' directories hold it, and why an account's were not listed. */
/** Add `listed`'s files to `files`, each under its real path, so a store several accounts share is read once. */
function addFiles(
  files: Map<string, ListedFile>,
  listed: readonly SessionFile[],
  name: string,
  reader: ListedFile["reader"],
): void {
  for (const file of listed) {
    const real = attempt("unreadable", "gone", () => realpathSync(file.path));
    if (!real.ok) continue;
    const entry = files.get(real.value) ?? {
      session: file.session,
      reader,
      accounts: new Set<string>(),
    };
    entry.accounts.add(name);
    files.set(real.value, entry);
  }
}

/** One account's session files, or why its sessions are not read. */
function accountFiles(
  account: MachineAccount,
  window: CapacityWindow,
): { files: SessionFile[]; reader: ListedFile["reader"] } | TelemetryGap {
  const harness = harnessNamed(account.vendor);
  if (harness === null) return "unknown-harness";
  const telemetry = harness.telemetry;
  if (telemetry === undefined) return "no-telemetry";
  const listed = telemetry.sessionFiles(
    account.configDir,
    window.sinceMs,
    forEachDirEntry,
  );
  return listed.ok
    ? { files: listed.value, reader: telemetry.reader }
    : "not-supplied";
}

/** Each dispatch account's session files over the window, once per file however many accounts' directories hold it, and why an account's were not listed. */
function listSessionFiles(
  accounts: readonly MachineAccount[],
  names: ReadonlyMap<string, string>,
  window: CapacityWindow,
): { files: Map<string, ListedFile>; gaps: Map<string, TelemetryGap | null> } {
  const files = new Map<string, ListedFile>();
  const gaps = new Map<string, TelemetryGap | null>();
  for (const account of accounts) {
    const name = names.get(account.name) as string;
    const listed = accountFiles(account, window);
    gaps.set(name, typeof listed === "string" ? listed : null);
    if (typeof listed !== "string")
      addFiles(files, listed.files, name, listed.reader);
  }
  return { files, gaps };
}

function merged(a: SessionTelemetry, b: SessionTelemetry): SessionTelemetry {
  const byModel = new Map(Object.entries(a.byModel));
  for (const [model, tokens] of Object.entries(b.byModel))
    addToModel(byModel, model, tokens);
  return {
    byModel: Object.fromEntries(byModel),
    requests: a.requests + b.requests,
    quota: mergeQuota(a.quota, b.quota),
  };
}

/** Every listed file read once into its session. */
function readSessions(
  files: ReadonlyMap<string, ListedFile>,
  window: CapacityWindow,
  unread: { sessionFiles: number },
): SessionFacts[] {
  const bySession = new Map<string, SessionFacts>();
  for (const [path, file] of files) {
    const reader = file.reader(window);
    const read = attempt("unreadable", "a session file did not read", () =>
      forEachLine(path, (line) => reader.line(line)),
    );
    if (!read.ok) {
      unread.sessionFiles++;
      continue;
    }
    const result = reader.result();
    const into = bySession.get(file.session);
    bySession.set(file.session, {
      session: file.session,
      foundUnder: [...new Set([...(into?.foundUnder ?? []), ...file.accounts])],
      telemetry: into === undefined ? result : merged(into.telemetry, result),
    });
  }
  return [...bySession.values()];
}

function storedMs(value: unknown): number | null {
  const ms = typeof value === "string" ? parseMs(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
}

function jsonOf(text: unknown): Record<string, unknown> | null {
  if (typeof text !== "string") return null;
  const parsed = attempt("unreadable", "not JSON", () => JSON.parse(text));
  return parsed.ok && isMapping(parsed.value) ? parsed.value : null;
}

interface LaunchRow {
  record: string;
  exit: string | null;
  result_at: string | null;
  sessions: string | null;
}

/** A stored launch as the report reads it, under its account's report name; `null` when it does not read. */
function launchOf(
  row: LaunchRow,
  names: ReadonlyMap<string, string>,
): LaunchFacts | null {
  const record = jsonOf(row.record);
  const createdMs = storedMs(record?.createdAt);
  if (
    record === null ||
    createdMs === null ||
    typeof record.action !== "string" ||
    !ACTIONS.has(record.action) ||
    typeof record.account !== "string"
  )
    return null;
  const exit = jsonOf(row.exit);
  const sessions = new Set<string>();
  if (typeof record.sessionId === "string")
    sessions.add(record.sessionId.toLowerCase());
  if (typeof exit?.session === "string")
    sessions.add(exit.session.toLowerCase());
  for (const round of readRoundSessions(row.sessions))
    sessions.add(round.session.toLowerCase());
  return {
    action: record.action as LaunchFacts["action"],
    account: names.get(record.account) ?? record.account,
    createdMs,
    endedMs:
      storedMs(record.endedAt) ?? storedMs(exit?.at) ?? storedMs(row.result_at),
    sessions: [...sessions],
  };
}

interface StartupRow {
  vendor: string;
  config_dir: string;
  problem: string | null;
  since: string | null;
  working_at: string | null;
  death_history: string;
}

/** The deaths since the account last worked. */
function quickDeaths(row: StartupRow): number {
  const parsed = attempt("unreadable", "not JSON", () =>
    JSON.parse(row.death_history),
  );
  const history = parsed.ok && Array.isArray(parsed.value) ? parsed.value : [];
  return history.filter(
    (d) =>
      isMapping(d) &&
      typeof d.at === "string" &&
      (row.working_at === null || d.at > row.working_at),
  ).length;
}

function startupOf(row: StartupRow): AccountTelemetry["startup"] {
  const since = storedMs(row.since);
  return {
    problem:
      row.problem === "sign-in" || row.problem === "breaker"
        ? row.problem
        : null,
    since: since === null ? null : isoFromMs(since),
    quickDeaths: quickDeaths(row),
  };
}

/** The launches and startup rows the state database holds; none when there is no database yet. */
function readState(
  root: string,
  window: CapacityWindow,
  accounts: readonly MachineAccount[],
  names: ReadonlyMap<string, string>,
) {
  const opened = readOnlyStateDb(root);
  if (!opened.ok) return opened;
  const startup = new Map<string, AccountTelemetry["startup"]>();
  if (opened.value === null)
    return ok({ launches: [] as LaunchFacts[], unread: 0, startup });
  const { db } = opened.value;
  try {
    return attempt("unreadable", "the state database did not read", () => {
      // Times are stored in one ISO form, so a text comparison selects by time.
      const rows = db
        .query(
          "SELECT record, exit, result_at, sessions FROM launches WHERE created_at >= ? AND created_at < ?",
        )
        .all(
          isoFromMs(window.sinceMs - LOOKBACK_MS),
          isoFromMs(window.untilMs),
        ) as LaunchRow[];
      const launches: LaunchFacts[] = [];
      let unread = 0;
      for (const row of rows) {
        const launch = launchOf(row, names);
        if (launch === null) unread++;
        else launches.push(launch);
      }
      const read = db.query(
        "SELECT vendor, config_dir, problem, since, working_at, death_history FROM account_startup WHERE vendor = ? AND config_dir = ?",
      );
      for (const account of accounts) {
        const row = read.get(
          account.vendor,
          account.configDir,
        ) as StartupRow | null;
        if (row !== null)
          startup.set(names.get(account.name) as string, startupOf(row));
      }
      return { launches, unread, startup };
    });
  } finally {
    db.close();
  }
}

/** The account weights of every receipt from the window's first day on. */
function readTicks(
  root: string,
  window: CapacityWindow,
  names: ReadonlyMap<string, string>,
): { ticks: TickWeights[]; unread: number } {
  const ticks: TickWeights[] = [];
  let unread = 0;
  for (const path of receiptPathsSince(window.sinceMs, root)) {
    const receipt = receiptOrWhy(path);
    if (typeof receipt === "string") {
      unread++;
      continue;
    }
    const started = parseMs(receipt.startedAt);
    if (!Number.isFinite(started) || started < window.sinceMs) continue;
    if (started >= window.untilMs || receipt.accountWeights === undefined)
      continue;
    ticks.push({
      weights: receipt.accountWeights.map((w) => ({
        account: names.get(w.account) ?? w.account,
        configured: w.configured,
        reason: w.reason,
      })),
    });
  }
  return { ticks, unread };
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
  return read.ok ? read : failed("unreadable", read.failure.reason);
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
  const state = readState(root, window, accounts, names);
  if (!state.ok) return failed("unreadable", state.failure.reason);
  const ticks = attempt("unreadable", "the tick receipts did not read", () =>
    readTicks(root, window, names),
  );
  if (!ticks.ok) return ticks;
  const unread = {
    receipts: ticks.value.unread,
    launchRecords: state.value.unread,
    sessionFiles: 0,
  };
  const listed = listSessionFiles(accounts, names, window);
  const sessions = readSessions(listed.files, window, unread);
  const gaps = listed.gaps;
  const walls = attempt("unreadable", "the account walls did not read", () =>
    wallsOf(accounts, names, root, nowMs),
  );
  if (!walls.ok) return walls;
  const snapshot = buildCapacitySnapshot({
    window,
    nowMs,
    accounts: accounts.map((a) => {
      const name = names.get(a.name) as string;
      return {
        name,
        harness: NAME_SHAPE.test(a.vendor) ? a.vendor : "unknown",
        gap: gaps.get(name) ?? null,
      };
    }),
    launches: state.value.launches,
    ticks: ticks.value.ticks,
    startup: state.value.startup,
    walls: walls.value,
    sessions,
    reviews: reviews.value.rows,
    reviewSources: reviews.value.sources,
    unread,
  });
  return validateSnapshot(snapshot);
}
