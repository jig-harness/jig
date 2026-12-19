/**
 * The newest tick's line in the state database (`tick_line`, one row): what
 * `jig dispatch dashboard` shows above the log, and that tick's receipt. It is
 * a table rather than a file so a host that serves the dashboard from a copy
 * of the database has it with no other read: launch states, walls, accounts
 * and titles all come from records only the tick can reach.
 *
 * `stateAnswer` is the one read of it for everything outside the tick: the
 * dashboard's `GET /state` and `jig dispatch line --json` both answer with it,
 * so the two never say different things about one database.
 */
import { withReadableEvidence } from "./line-evidence-fields.ts";
import { ACTS } from "../../skills/drive-pr/scripts/lib/merge-ready.ts";
import { isMapping } from "../../shared/config-layers.ts";
import { isRepoIconDataUrl } from "../../shared/repo-icon-url.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { pluginVersion } from "../../shared/plugin-version.ts";
import { isSpan, isTime, isZone } from "../../shared/time-guards.ts";
import { defaultWorkerStateRoot } from "../../shared/worker-leases.ts";
import { stateRoot } from "../receipts.ts";
import type { LineSnapshot, StateAnswer } from "./dashboard-contract.ts";
import {
  type Fields,
  hasFields,
  isNumber,
  isLineNeed,
  isOptionalHealthSummary,
  isOptionalMergeEvidence,
  isOptionalSummary,
  isOptionalWorkEvidence,
  isString,
  listOf,
  NEED_FIELDS,
  nullOr,
} from "./line-fields.ts";
import { withWorkerSlots } from "./line-worker-slots.ts";
import { readLocalView } from "./local-view-store.ts";
import { hostTimeZone } from "./host-time.ts";
import { readOnlyStateDb, SCHEMA_VERSION, stateDb } from "./state.ts";
import { displayUsageWindow } from "../../shared/machine-file/usage-display.ts";
import { isoFromMs } from "../../shared/time.ts";

/**
 * Run `work`, which reads the stored line and writes a merge of it, under the
 * database's write lock: no other tick's write lands between the read and
 * the write, so a merge never overwrites a newer line with a stale one. Where
 * the connection is already in a transaction, `work` joins it.
 */
export function withLineLocked<T>(work: () => T, root = stateRoot()): T {
  const db = stateDb(root);
  if (db.inTransaction) return work();
  db.run("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.run("COMMIT");
    return result;
  } catch (error) {
    db.run("ROLLBACK");
    throw error;
  }
}

/** Replace the stored line with this tick's. */
export function writeLine(
  line: LineSnapshot,
  receipt: string,
  root = stateRoot(),
): void {
  stateDb(root)
    .query(
      `INSERT INTO tick_line (id, run_id, line, receipt) VALUES (1, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         run_id = excluded.run_id, line = excluded.line, receipt = excluded.receipt`,
    )
    .run(line.runId, JSON.stringify(line), receipt);
}

/** What the sessions view reads of each thread sample. */
const SAMPLE_FIELDS: Fields = {
  round: isNumber,
  threads: isNumber,
  at: isString,
};

/** The fields every reader of a collection's entries relies on; the rest of an entry is the tick's own detail. */
const ENTRY_FIELDS = {
  needs: NEED_FIELDS,
  sessions: {
    record: isString,
    account: isString,
    repo: isString,
    target: isString,
    createdAt: isTime,
    samples: listOf(SAMPLE_FIELDS),
    workEvidence: isOptionalWorkEvidence,
  },
  accounts: {
    weight: (value) =>
      value === undefined ||
      hasFields(value, {
        configured: nullOr(isNumber),
        effective: isNumber,
        reason: isString,
      }),
    name: isString,
    vendor: isString,
    cap: isNumber,
    held: isNumber,
  },
  queue: { repo: isString, target: isString, why: isString },
  repos: {
    trackerKept: (v) =>
      v === undefined ||
      hasFields(v, { readAt: nullOr(isTime), reason: isString }),
    readyOmitted: (v) =>
      v === undefined || (Number.isSafeInteger(v) && Number(v) >= 0),
    boardUnread: (v) => v === undefined || v === null || isString(v),
    icon: (v) => v === undefined || isRepoIconDataUrl(v),
    path: isString,
    stages: Array.isArray,
    failedReads: Array.isArray,
    waitingUnread: (v) =>
      v === undefined || (Array.isArray(v) && v.every(isString)),
    notes: Array.isArray,
    shadowMerges: (v) =>
      v === undefined ||
      (Array.isArray(v) && v.every((x) => isMapping(x) && isString(x.detail))),
    mergeRefusals: (v) =>
      v === undefined ||
      (Array.isArray(v) && v.every((x) => isMapping(x) && isString(x.detail))),
  },
} satisfies Record<string, Fields>;

/** Whether `value` is a mapping of phase names to milliseconds. */
const isPhases = (value: unknown): boolean =>
  isMapping(value) && Object.values(value).every(isNumber);

/** What the tick strip reads of each recent tick. */
const TICK_FIELDS: Fields = {
  runId: isString,
  startedAt: isTime,
  tookMs: isNumber,
  exitStatus: isNumber,
  sweep: (value) => typeof value === "boolean",
  phasesMs: isPhases,
  repos: listOf({
    repo: isString,
    ms: isNumber,
    phasesMs: isPhases,
    defect: nullOr(isString),
  }),
  budget: nullOr((value) =>
    hasFields(value, { remaining: isNumber, limit: isNumber }),
  ),
  busy: (value) => Array.isArray(value) && value.every(isString),
  lowBudget: nullOr((value) => Array.isArray(value) && value.every(isString)),
  defects: isNumber,
  refused: (value) =>
    value === undefined || (Array.isArray(value) && value.every(isString)),
};

const LOAD_GAUGES = [
  "memory",
  "processors",
  "test-lock",
  "validation",
  "disk",
  "forge",
  "accounts",
];
const LOAD_KINDS = ["pickup", "drive", "followup", "steward"];
const oneOf = (values: string[]) => (value: unknown) =>
  typeof value === "string" && values.includes(value);

/** The load factor's report (`LineLoad`). */
const LOAD_FIELDS: Fields = {
  enforce: (value) => typeof value === "boolean",
  factor: nullOr(isNumber),
  binds: nullOr(oneOf(LOAD_GAUGES)),
  gauges: listOf({
    gauge: oneOf(LOAD_GAUGES),
    fill: nullOr(isNumber),
    reads: isString,
    line: isString,
  }),
  reservations: listOf({
    kind: oneOf(LOAD_KINDS),
    bytes: isNumber,
    samples: isNumber,
    measured: (value) => typeof value === "boolean",
  }),
  holds: listOf({
    repo: isString,
    target: isString,
    kind: oneOf(LOAD_KINDS),
    gauge: oneOf(LOAD_GAUGES),
    detail: isString,
    held: (value) => typeof value === "boolean",
  }),
};

const LINE_FIELDS: Fields = {
  runId: isString,
  startedAt: isTime,
  finishedAt: isTime,
  exitStatus: isNumber,
  apply: (value) => typeof value === "boolean",
  applyWithheld: nullOr(isString),
  intervalMs: isNumber,
  longestTickMs: isNumber,
  recentTicksMs: (value) =>
    value === undefined || (Array.isArray(value) && value.every(isNumber)),
  ticks: (value) => value === undefined || listOf(TICK_FIELDS)(value),
  plugin: nullOr(isString),
  timeZone: (value) => value === undefined || isZone(value),
  lastAccount: nullOr(isString),
  needs: (value) => Array.isArray(value) && value.every(isLineNeed),
  answeredHolds: (value) =>
    value === undefined ||
    listOf({
      repo: isString,
      target: isString,
      why: isString,
      need: (v) => v === undefined || isLineNeed(v),
      heldBy: (v) =>
        v === undefined ||
        hasFields(v, {
          author: isString,
          at: isTime,
          note: (note) => note === undefined || isString(note),
        }),
    })(value),
  settled: (value) =>
    value === undefined ||
    listOf({
      repo: isString,
      targets: (v) => Array.isArray(v) && v.every(isString),
      cause: nullOr(isString),
      title: nullOr(isString),
      url: nullOr(isString),
      question: nullOr(isString),
      at: isString,
      outcome: oneOf(["left", "held", "refused"]),
      by: oneOf(["person", "tick", "steward", "facts"]),
      who: nullOr(isString),
      via: nullOr(isString),
      option: nullOr(isString),
      recommended: (v) => v === null || typeof v === "boolean",
      how: isString,
      answer: nullOr(isString),
    })(value),
  carried: (value) =>
    value === undefined ||
    listOf({
      repo: isString,
      target: isString,
      pr: (v) => typeof v === "number" && Number.isSafeInteger(v) && v > 0,
      url: isString,
      drive: (v) =>
        typeof v === "string" &&
        ["driving", "converged", "parked", "stopped", "unplaced"].includes(v),
      why: isString,
    })(value),
  sessions: listOf(ENTRY_FIELDS.sessions),
  drivers: (value) =>
    value === undefined ||
    listOf({
      pr: (v) => typeof v === "number" && Number.isSafeInteger(v) && v > 0,
      worktree: nullOr(isString),
      account: nullOr(isString),
      accountReason: nullOr(isString),
      identity: nullOr(isString),
      vendor: nullOr(isString),
      startedBy: oneOf(["pickup", "dispatcher", "unrecorded"]),
      record: nullOr(isString),
      pid: isNumber,
      since: isString,
      log: nullOr(isString),
    })(value),
  driversUnread: (value) => value === undefined || isString(value),
  accounts: listOf(ENTRY_FIELDS.accounts),
  queue: listOf(ENTRY_FIELDS.queue),
  ready: (value) =>
    value === undefined ||
    listOf({
      repo: isString,
      pr: (v) => typeof v === "number" && Number.isSafeInteger(v) && v > 0,
      url: isString,
      head: isString,
      title: isString,
      place: (v) =>
        typeof v === "string" &&
        ["ready", "needs-you", "coming", "stay"].includes(v),
      lane: nullOr(
        (v) =>
          typeof v === "string" &&
          ["merge-now", "approve-first", "update-next"].includes(v),
      ),
      says: isString,
      act: nullOr(
        (v) => typeof v === "string" && (ACTS as readonly string[]).includes(v),
      ),
      waitingFor: nullOr(isString),
      command: nullOr(isString),
      withheld: nullOr(isString),
      requested: (v) => Array.isArray(v) && v.every(isString),
      failing: (v) => Array.isArray(v) && v.every(isString),
      failingOmitted: (v) => Number.isSafeInteger(v) && Number(v) >= 0,
      conditions: listOf({
        name: isString,
        met: nullOr((v) => typeof v === "boolean"),
        fact: isString,
      }),
      unblocks: (v) =>
        Array.isArray(v) && v.every((n) => Number.isSafeInteger(n) && n > 0),
      since: isString,
      mergeEvidence: isOptionalMergeEvidence,
      workEvidence: isOptionalWorkEvidence,
    })(value),
  load: (value) => value === undefined || hasFields(value, LOAD_FIELDS),
  repos: listOf(ENTRY_FIELDS.repos),
  parks: (value) =>
    value === undefined ||
    listOf({
      repo: isString,
      pr: isNumber,
      key: isString,
      kind: (v) => v === "thread" || v === "finding",
      parkedAt: (v) => v === undefined || isTime(v),
      class: nullOr(isString),
    })(value),
  ingested: (value) =>
    value === undefined || (Array.isArray(value) && value.every(isString)),
  summary: isOptionalSummary,
  health: isOptionalHealthSummary,
};

/** Whether the spans the page adds to the tick's start (and to each other) stay times it can show; `value` has passed `LINE_FIELDS`. */
function hasSpans(line: Record<string, unknown>): boolean {
  const startedAt = line.startedAt as string;
  const interval = line.intervalMs as number;
  const longest = line.longestTickMs as number;
  return (
    isSpan(startedAt, interval) &&
    isSpan(startedAt, longest) &&
    isSpan(startedAt, interval + longest)
  );
}

/** Whether `value` has the shape of a `LineSnapshot` the dashboard and `jig dispatch line --json` pass on. */
function isLine(value: unknown): value is LineSnapshot {
  return (
    isMapping(value) &&
    value.version === 1 &&
    hasFields(value, LINE_FIELDS) &&
    hasSpans(value)
  );
}

/**
 * Drop each repository entry's `icon` when it is present but invalid, the
 * way the hub's fold strips one (`feed-fold.ts`) while keeping the rest of
 * the entry and the rest of the line: a decorative field written by another
 * version must not hide the needs, queue and account data beside it.
 */
function withoutInvalidRepoIcons(value: unknown): unknown {
  if (!isMapping(value) || !Array.isArray(value.repos)) return value;
  let changed = false;
  const repos = value.repos.map((repo) => {
    if (
      isMapping(repo) &&
      repo.icon !== undefined &&
      !isRepoIconDataUrl(repo.icon)
    ) {
      changed = true;
      const { icon: _dropped, ...rest } = repo;
      return rest;
    }
    return repo;
  });
  return changed ? { ...value, repos } : value;
}

type Stored = { runId: string; line: string; receipt: string };

/**
 * The stored row, read through a read-only connection: opening the state
 * database for writing would migrate an older schema and take SQLite's write
 * lock, which a reader polling beside the tick must not. A database with no
 * `tick_line` table (a schema before it) holds no line yet. A failure's
 * reason is `what` followed by why.
 */
function stored(
  root: string,
  what: string,
): Outcome<Stored | null, "line-unreadable"> {
  const opened = readOnlyStateDb(root);
  if (!opened.ok)
    return failed("line-unreadable", `${what}: ${opened.failure.reason}`);
  if (opened.value === null) return ok(null);
  const { db } = opened.value;
  const read = attempt("line-unreadable", what, (): Stored | null => {
    try {
      const table = db
        .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("tick_line");
      if (table === null) return null;
      return (
        (db
          .query(
            "SELECT run_id AS runId, line, receipt FROM tick_line WHERE id = 1",
          )
          .get() as Stored | null | undefined) ?? null
      );
    } finally {
      db.close();
    }
  });
  if (!read.ok) return read;
  return ok(read.value);
}

/** The stored line; `null` before a tick wrote one. */
export function readLine(
  root = stateRoot(),
): Outcome<LineSnapshot | null, "line-unreadable"> {
  const row = stored(root, "the newest tick's line cannot be read");
  if (!row.ok) return row;
  if (row.value === null) return ok(null);
  const { line } = row.value;
  const parsed = attempt(
    "line-unreadable",
    "the newest tick's line is not JSON",
    (): unknown => JSON.parse(line),
  );
  if (!parsed.ok) return parsed;
  const icons = withoutInvalidRepoIcons(parsed.value);
  const sanitized = isMapping(icons) ? withReadableEvidence(icons) : icons;
  return isLine(sanitized)
    ? ok(sanitized)
    : failed(
        "line-unreadable",
        "the newest tick's line is not in a form this plugin reads; the next tick writes it again",
      );
}

/**
 * The newest tick's line with the reader's own facts (its clock, its plugin,
 * the schema it reads) and the local loop's newest view of the host: what
 * `GET /state` answers and `jig dispatch line --json` prints. `line` is
 * `null` before a tick wrote one, and when there is no state database yet,
 * which this read never creates; `local` is `null` before the loop wrote a
 * view, and when its view does not read, which `localUnread` then says,
 * leaving the line to stand alone.
 */
export function stateAnswer(
  nowMs: number,
  root = stateRoot(),
  workerRoot: string | null = root === stateRoot()
    ? defaultWorkerStateRoot()
    : null,
): Outcome<StateAnswer, "line-unreadable"> {
  const line = readLine(root);
  if (!line.ok) return line;
  return ok({
    now: isoFromMs(nowMs),
    timeZone: line.value?.timeZone ?? hostTimeZone(),
    plugin: pluginVersion(),
    schema: SCHEMA_VERSION,
    line:
      line.value === null
        ? null
        : displayAccounts(line.value, nowMs, workerRoot),
    ...localOf(root),
  });
}

/** Refresh usage status and local worker slots between ticks. */
function displayAccounts(
  line: LineSnapshot,
  nowMs: number,
  workerRoot: string | null,
): LineSnapshot {
  const accounts = line.accounts.map((account) => {
    const usage = account.usage;
    if (!Array.isArray(usage?.windows)) return account;
    const windows = usage.windows.map((window) =>
      typeof window?.resetsAt === "string"
        ? displayUsageWindow(window, nowMs)
        : window,
    );
    return { ...account, usage: { ...usage, windows } };
  });
  return {
    ...line,
    accounts:
      workerRoot === null ? accounts : withWorkerSlots(accounts, workerRoot),
  };
}

/** The local loop's view, `null` when there is none; one that does not read is `null` with why. */
function localOf(root: string): Pick<StateAnswer, "local" | "localUnread"> {
  const view = readLocalView(root);
  return view.ok
    ? { local: view.value }
    : { local: null, localUnread: view.failure.reason };
}

/** The receipt of the tick that wrote the stored line, with that tick's run; `null` before a tick wrote one. One row is read, so the two always belong together. */
export function readLineReceipt(
  root = stateRoot(),
): Outcome<{ runId: string; receipt: string } | null, "line-unreadable"> {
  const row = stored(root, "the newest tick's receipt cannot be read");
  if (!row.ok) return row;
  return ok(
    row.value === null
      ? null
      : { runId: row.value.runId, receipt: row.value.receipt },
  );
}
