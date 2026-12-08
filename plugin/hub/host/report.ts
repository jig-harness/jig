/**
 * The enrolled host's report queue. Record bodies and their replication
 * revisions land together before any page is sent. A lost answer can only
 * cause an equal-revision resend. The dispatcher database's instance id
 * separates its records from those of a replacement database.
 */
import type { Database } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readLine } from "../../dispatch/lib/line-store.ts";
import { stateDb } from "../../dispatch/lib/state.ts";
import {
  type HubReportCounts,
  type TickReceipt,
  readReceipt,
  receiptPaths,
  type ReportVolume,
} from "../../dispatch/receipts.ts";
import { isMapping } from "../../shared/config-layers.ts";
import { swallow } from "../../shared/errors.ts";
import { withFileLock } from "../../shared/file-lock.ts";
import {
  attempt,
  Defect,
  failed,
  ok,
  type Outcome,
} from "../../shared/outcome.ts";
import {
  databaseInstance,
  inTransaction,
  type OpenCode,
  openDatabase,
} from "../../shared/records/db.ts";
import { currentMs, isoFromMs, parseMs } from "../../shared/time.ts";
import {
  DAY_MS,
  DRIVE_POLLS_CAPABILITY,
  DRIVE_POLLS_KIND,
  LINE_PART_CAPABILITY,
  RECEIPT_RETENTION_MS,
  REPORT_BYTES as MAX_BYTES,
  REPORT_LIMIT as MAX_RECORDS,
  type ReportRecord,
} from "../core/host-wire.ts";
import { drivePollRecords } from "./drive-polls.ts";
import {
  forgetRefusedLines,
  forgetUnansweredLines,
  lineRecords,
  observedReportStager,
  type RefusedLine,
} from "./line-parts.ts";
import {
  boundOutbox,
  OUTBOX_BYTES,
  settlePendingDrop,
  stampPendingDrop,
} from "./report-bound.ts";
import { reclaimFreedSpace } from "../../shared/records/reclaim.ts";
import { REPORT_DATABASE } from "./report-health.ts";
import {
  expireReceipts,
  numberWaitingReceipts,
  receiptCoverage,
  returnUnacknowledgedReceipts,
  stageReceipt,
  PENDING_DROP_MIGRATION,
  RECEIPT_LOOKUP_MIGRATION,
  REJECTED_RECEIPT_REPOS_MIGRATION,
  rejectReceipt,
  WAITING_RECEIPTS_MIGRATION,
  waitingRecords,
} from "./report-receipts.ts";
import {
  REPORT_CAPABILITIES_MIGRATION,
  type ReportSession,
  type ReportState,
  reportScope,
} from "./report-scope.ts";
const MAX_PAGES = 10;
const RETENTION_MS = 30 * DAY_MS;
const OBSERVATION_DATABASE = "hub-report-observations.sqlite";

interface SourceRecord extends Omit<ReportRecord, "revision"> {
  observedAt?: number;
}

interface StoredRecord extends Omit<ReportRecord, "body"> {
  revision: number;
  body: string;
}

export interface ReportPage {
  incarnation: string;
  records: ReportRecord[];
}

/** One dispatcher database, including every restart of its owner process. */
export function hostIncarnation(root: string): string {
  const instance = databaseInstance(stateDb(root));
  if (instance === "")
    throw new Defect("the dispatcher database names no incarnation");
  return instance;
}

function reportDb(root: string): Outcome<Database, OpenCode> {
  return openDatabase({
    path: join(root, REPORT_DATABASE),
    busyMs: 200,
    migrations: [
      {
        additive: true,
        sql: `CREATE TABLE report_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        incarnation TEXT NOT NULL,
        revision INTEGER NOT NULL,
        acknowledgement INTEGER NOT NULL,
        scope TEXT NOT NULL
      );
      CREATE TABLE report_records (
        repository TEXT NOT NULL,
        kind TEXT NOT NULL,
        key TEXT NOT NULL,
        generation INTEGER NOT NULL,
        revision INTEGER NOT NULL UNIQUE,
        body TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        PRIMARY KEY (repository, kind, key)
      );`,
      },
      { additive: true, sql: WAITING_RECEIPTS_MIGRATION },
      { additive: true, sql: RECEIPT_LOOKUP_MIGRATION },
      { additive: true, sql: REJECTED_RECEIPT_REPOS_MIGRATION },
      { additive: true, sql: PENDING_DROP_MIGRATION },
      { additive: true, sql: REPORT_CAPABILITIES_MIGRATION },
    ],
  });
}

function localState(db: Database): ReportState | null {
  return db
    .query<ReportState, []>(
      "SELECT incarnation, revision, acknowledgement, scope, capabilities FROM report_state WHERE id = 1",
    )
    .get();
}

/** A receipt's shared header and one repository's result. The host-wide
 * sections can contain paths, replies or counts concerning other repositories. */
function* receiptRecords(receipt: TickReceipt): Iterable<SourceRecord> {
  const {
    runId,
    startedAt,
    finishedAt,
    completed,
    apply,
    exitStatus,
    release,
  } = receipt;
  for (const { channelStarts: _hostChannels, ...repo } of receipt.repos) {
    if (typeof repo.slug !== "string") continue;
    yield {
      repository: repo.slug,
      kind: "receipt",
      key: runId,
      generation: 0,
      body: {
        runId,
        startedAt,
        finishedAt,
        completed,
        apply,
        exitStatus,
        release,
        repo,
      },
      observedAt: parseMs(startedAt),
    };
  }
}

interface LaunchProjection {
  repo: string;
  id: string;
  action: string;
  pr: number | null;
  item: string | null;
  createdAt: string;
  claimedAt: string | null;
  endedAt: string | null;
  result: string | null;
  resultAt: string | null;
  account: string | null;
  openedAt: string | null;
  report: string | null;
}

/** Select the fields the dashboard uses. The raw launch JSON contains its
 * wrapper's authorization token and process and credential configuration. */
function* launchRecords(db: Database, scope: string): Iterable<SourceRecord> {
  const rows = db
    .query<LaunchProjection, [string]>(
      `SELECT
    repo, id, action, pr, item, created_at AS createdAt, result,
    result_at AS resultAt, json_extract(claim, '$.claimedAt') AS claimedAt,
    COALESCE(json_extract(record, '$.endedAt'), json_extract(exit, '$.at')) AS endedAt,
    json_extract(record, '$.account') AS account,
    json_extract(record, '$.openedAt') AS openedAt, report
    FROM launches WHERE lower(repo) IN (SELECT value FROM json_each(?))
    ORDER BY created_at, id`,
    )
    .all(scope);
  for (const { repo: repository, id, report, ...launch } of rows) {
    yield {
      repository,
      kind: "launch",
      key: id,
      generation: 0,
      body: {
        id,
        ...launch,
        report: report === null ? null : JSON.parse(report),
      },
    };
  }
  const claims = db
    .query<
      {
        repo: string;
        id: string;
        item: string;
        claimedAt: string | null;
        endedAt: string | null;
        result: string | null;
        openedAt: string | null;
      },
      [string]
    >(
      `SELECT launches.repo, launches.id, pickup_claims.item, launches.result,
    json_extract(launches.claim, '$.claimedAt') AS claimedAt,
    json_extract(launches.record, '$.endedAt') AS endedAt,
    json_extract(launches.record, '$.openedAt') AS openedAt
    FROM pickup_claims JOIN launches ON launches.id = pickup_claims.launch
    WHERE lower(launches.repo) IN (SELECT value FROM json_each(?))
    ORDER BY launches.id, pickup_claims.item`,
    )
    .all(scope);
  for (const { repo: repository, ...body } of claims)
    yield {
      repository,
      kind: "pickup-progress",
      key: JSON.stringify([body.id, body.item]),
      generation: 0,
      body,
    };
}

/** How long a receipt file may still change: the tick that wrote it amends it while it reviews progress. */
const RECEIPT_SETTLE_MS = 15 * 60_000;

/**
 * When a file last changed, or now when it cannot be read, so it is read
 * again. The status-change time counts too: an amendment that restores the
 * original modification time still moves it, and nothing can set it back.
 */
function fileMtimeMs(path: string): number {
  try {
    const stat = statSync(path);
    return Math.max(stat.mtimeMs, stat.ctimeMs);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function* observedRecords(
  db: Database,
  root: string,
  scope: string,
  cutoff: number,
  receiptCutoff: number,
  skipReceipt: (runId: string, path: string) => boolean,
): Iterable<SourceRecord> {
  const line = readLine(root);
  if (!line.ok) swallow(line.failure.cause, line.failure.reason);
  else if (line.value !== null) yield* lineRecords(line.value);
  // The current tick's receipt is only final after this report call; read
  // completed receipt files, so the next tick sends it with its final result.
  // A run id opens with its tick's start time, so a receipt the hub would no
  // longer keep is passed over without reading its file.
  const oldest = isoFromMs(receiptCutoff);
  const oldestRun = oldest.replace(/[:.]/g, "-");
  for (const path of receiptPaths(root)) {
    const runId = basename(path, ".json");
    if (
      basename(dirname(path)) < oldest.slice(0, 10) ||
      runId < oldestRun ||
      skipReceipt(runId, path)
    )
      continue;
    const receipt = readReceipt(path);
    if (receipt !== null) yield* receiptRecords(receipt);
  }
  yield* launchRecords(db, scope);
  for (const { repo: repository, key, row, at_ms: observedAt } of db
    .query<
      {
        repo: string;
        key: string;
        row: string;
        at_ms: number;
      },
      [number, string]
    >(
      `SELECT repo, key, row, at_ms FROM log
    WHERE at_ms >= ? AND lower(repo) IN (SELECT value FROM json_each(?)) ORDER BY seq`,
    )
    .iterate(cutoff, scope)) {
    const { transcript: _localPath, ...body } = JSON.parse(row);
    yield { repository, kind: "outcome", key, generation: 0, body, observedAt };
  }
}

interface Observations {
  repositories: ReadonlySet<string>;
  records: SourceRecord[];
}

const activeObservations = new AsyncLocalStorage<Observations>();

/** Collect the already-bounded forge observations of one enrolled tick. */
export function hostReportObservations(repositories: readonly string[]) {
  const observations: Observations = {
    repositories: new Set(repositories.map((repo) => repo.toLowerCase())),
    records: [],
  };
  return {
    records: observations.records as readonly SourceRecord[],
    run: <T>(work: () => T): T => activeObservations.run(observations, work),
  };
}

/** A trusted ledger and the pull-request correspondence already read. */
export function observeHubPull(
  repository: string,
  pr: number,
  comments: readonly unknown[],
  observed?: { kind: string; ledger?: { generation: number } },
): void {
  const active = activeObservations.getStore();
  if (
    active === undefined ||
    !active.repositories.has(repository.toLowerCase())
  )
    return;
  const observedAt = currentMs();
  const ledger = observed?.kind === "ledger" ? observed.ledger : undefined;
  if (ledger !== undefined)
    active.records.push({
      repository,
      kind: "drive-ledger",
      key: String(pr),
      generation: ledger.generation,
      body: ledger,
      observedAt,
    });
  for (const comment of comments) {
    if (
      !isMapping(comment) ||
      typeof comment.id !== "number" ||
      !Number.isSafeInteger(comment.id) ||
      comment.id < 1 ||
      typeof comment.body !== "string"
    )
      continue;
    active.records.push({
      repository,
      kind: "correspondence",
      key: JSON.stringify([pr, comment.id]),
      generation: 0,
      body: {
        pr,
        id: comment.id,
        body: comment.body,
        author: isMapping(comment.user) ? comment.user.login : null,
        association: comment.author_association,
        createdAt: comment.created_at,
        updatedAt: comment.updated_at,
        url: comment.html_url,
      },
      observedAt,
    });
  }
}

function observationDb(root: string): Outcome<Database, OpenCode> {
  return openDatabase({
    path: join(root, OBSERVATION_DATABASE),
    migrations: [
      {
        additive: true,
        sql: `CREATE TABLE report_observations (
        incarnation TEXT NOT NULL,
        repository TEXT NOT NULL,
        kind TEXT NOT NULL,
        key TEXT NOT NULL,
        generation INTEGER NOT NULL,
        body TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        PRIMARY KEY (incarnation, repository, kind, key)
      );`,
      },
    ],
  });
}

/** Store locally observed changes without touching the send lock or checkpoint. */
export function stageHostReportObservations(
  root: string,
  records: readonly SourceRecord[],
): Outcome<void, OpenCode | "report-unavailable"> {
  if (records.length === 0 && !existsSync(join(root, OBSERVATION_DATABASE)))
    return ok(undefined);
  const opened = observationDb(root);
  if (!opened.ok) return opened;
  return attempt(
    "report-unavailable",
    "could not stage the host's observations",
    () => {
      const incarnation = hostIncarnation(root);
      const db = opened.value;
      const now = currentMs();
      inTransaction(db, () => {
        db.query(
          `DELETE FROM report_observations
        WHERE incarnation <> ? OR observed_at < ?`,
        ).run(incarnation, now - RETENTION_MS);
        const put = db.query(`INSERT INTO report_observations
        (incarnation, repository, kind, key, generation, body, observed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (incarnation, repository, kind, key) DO UPDATE SET
          generation = excluded.generation, body = excluded.body,
          observed_at = excluded.observed_at
        WHERE excluded.observed_at >= report_observations.observed_at`);
        for (const record of records)
          put.run(
            incarnation,
            record.repository.toLowerCase(),
            record.kind,
            record.key,
            record.generation,
            JSON.stringify(record.body),
            record.observedAt ?? now,
          );
      });
    },
  );
}

function* storedObservations(
  db: Database,
  incarnation: string,
  scope: string,
  cutoff: number,
): Iterable<SourceRecord> {
  const rows = db.query<
    Omit<StoredRecord, "revision"> & { observedAt: number },
    [string, string, number]
  >(`SELECT repository, kind, key, generation, body, observed_at AS observedAt
    FROM report_observations WHERE incarnation = ?
      AND repository IN (SELECT value FROM json_each(?))
      AND observed_at >= ?
    ORDER BY observed_at, repository, kind, key`);
  for (const row of rows.iterate(incarnation, scope, cutoff))
    yield { ...row, body: JSON.parse(row.body) };
}

interface Staged {
  acknowledgement: number;
  oversized: OversizedRecord[];
  staged: ReportVolume;
  expired: number;
}

interface Trim {
  sameIncarnation: boolean;
  /** Whether the hub lost its state and asks for everything the host holds again. */
  hubReset: boolean;
  receivedHello: boolean;
  scopeChanged: boolean;
  cutoff: number;
  receiptCutoff: number;
  scope: string;
  acknowledgement: number;
}

/**
 * Drop what the outbox no longer sends. A fresh hello also puts receipts
 * numbered but not acknowledged back among the waiting ones; an offline tick
 * preserves their revisions. Returns how many receipts were dropped for age.
 */
function trimOutbox(outbox: Database, trim: Trim): number {
  if (!trim.sameIncarnation) {
    outbox.run("DELETE FROM report_records");
    outbox.run("DELETE FROM report_receipts");
  }
  // A hub that lost its state replays everything the host still holds, so a
  // run a rejection marker covers — a repository's row dropped for the byte
  // bound, a body too large for a page — is read from its file again: the
  // marked runs' staged rows go with their markers, so the file reads as new
  // and every repository's row is replayed, and the staging size check
  // rejects an oversized body once more.
  if (!trim.sameIncarnation || trim.hubReset) {
    outbox.run(`DELETE FROM report_records WHERE kind = 'receipt' AND key IN
      (SELECT key FROM report_rejected_receipt_repos)`);
    outbox.run(`DELETE FROM report_receipts WHERE key IN
      (SELECT key FROM report_rejected_receipt_repos)`);
    outbox.run("DELETE FROM report_rejected_receipt_repos");
  }
  outbox
    .query(
      "DELETE FROM report_records WHERE observed_at < ? AND kind <> 'receipt'",
    )
    .run(trim.cutoff);
  // Only a narrower scope leaves records of another repository behind.
  if (trim.scopeChanged)
    outbox
      .query(
        "DELETE FROM report_records WHERE repository NOT IN (SELECT value FROM json_each(?))",
      )
      .run(trim.scope);
  const expired = expireReceipts(
    outbox,
    trim.receiptCutoff,
    trim.scope,
    trim.acknowledgement,
  );
  // A later hello can acknowledge a numbered page whose reply was lost.
  if (trim.receivedHello)
    returnUnacknowledgedReceipts(outbox, trim.acknowledgement);
  return expired;
}

/** Stage all new observations before the first network call can see them. */
function stageReports(
  outbox: Database,
  source: Database,
  root: string,
  incarnation: string,
  session: ReportSession,
  captured: Database,
): Staged {
  return inTransaction(outbox, () => {
    const stored = localState(outbox);
    const previous = stored?.incarnation === incarnation ? stored : undefined;
    const {
      scope,
      approved,
      capabilities,
      acknowledgement,
      receivedHello,
      hubReset,
    } = reportScope(session, previous);
    const stagingScope = JSON.stringify([...approved]);
    let revision = Math.max(previous?.revision ?? 0, acknowledgement);
    const now = currentMs();
    const cutoff = now - RETENTION_MS;
    const receiptCutoff = now - RECEIPT_RETENTION_MS;
    const expired = trimOutbox(outbox, {
      sameIncarnation: previous !== undefined,
      receivedHello,
      hubReset,
      scopeChanged: previous?.scope !== scope,
      cutoff,
      receiptCutoff,
      scope,
      acknowledgement,
    });
    if (receivedHello && previous)
      forgetUnansweredLines(outbox, previous.acknowledgement, acknowledgement);
    const reuse = previous?.scope === scope;
    // A receipt file is read whenever an approved repository has neither a
    // staged nor a rejected row, even when another repository's row already
    // covers the same run and the file is settled. Once every approved
    // repository is covered, a run with only rejections is never read again;
    // one with a staged row is read inside the settle window for amendments.
    const settled = now - RECEIPT_SETTLE_MS;
    const skipReceipt = (runId: string, path: string): boolean => {
      if (!reuse) return false;
      const coverage = receiptCoverage(outbox, runId, approved);
      return (
        coverage.complete && (!coverage.staged || fileMtimeMs(path) < settled)
      );
    };
    const put = outbox.query(`INSERT INTO report_records
      (repository, kind, key, generation, revision, body, observed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (repository, kind, key) DO UPDATE SET
        generation = excluded.generation, revision = excluded.revision,
        body = excluded.body, observed_at = excluded.observed_at
      WHERE excluded.observed_at >= report_records.observed_at AND
        (excluded.body <> report_records.body OR
         excluded.generation <> report_records.generation)`);
    const refresh = outbox.query(`UPDATE report_records SET observed_at = ?
      WHERE repository = ? AND kind = ? AND key = ? AND observed_at < ?`);
    const seen = new Set<string>();
    const oversized: OversizedRecord[] = [];
    const staged = { records: 0, bytes: 0 };
    const remove = outbox.query(
      "DELETE FROM report_records WHERE repository = ? AND kind = ? AND key = ? AND observed_at <= ?",
    );
    const remember = (record: SourceRecord) => {
      const repository = record.repository.toLowerCase();
      const { kind, key, generation, body } = record;
      const identity = JSON.stringify([repository, kind, key]);
      if (!approved.has(repository) || seen.has(identity)) return;
      seen.add(identity);
      const observedAt = Number.isFinite(record.observedAt)
        ? (record.observedAt ?? currentMs())
        : currentMs();
      if (observedAt < (kind === "receipt" ? receiptCutoff : cutoff)) return;
      const candidate = {
        repository,
        kind,
        key,
        generation,
        revision: revision + 1,
        body,
      };
      const singleton = JSON.stringify({ incarnation, records: [candidate] });
      const bytes = Buffer.byteLength(singleton);
      if (bytes > MAX_BYTES) {
        oversized.push({ repository, kind, bytes });
        remove.run(repository, kind, key, observedAt);
        if (kind === "receipt")
          rejectReceipt(outbox, repository, key, observedAt);
        return;
      }
      const json = JSON.stringify(body);
      const count = () => {
        staged.records++;
        staged.bytes += Buffer.byteLength(json);
      };
      if (kind === "receipt") {
        if (stageReceipt(outbox, repository, key, json, observedAt)) count();
        return;
      }
      const changed = put.run(
        repository,
        kind,
        key,
        generation,
        revision + 1,
        json,
        observedAt,
      ).changes;
      revision += changed;
      if (changed > 0) count();
      else refresh.run(observedAt, repository, kind, key, observedAt);
    };
    // An unknown offline capability is staged optimistically: an oversized
    // line would otherwise be discarded before hello could prove support.
    const stageObserved = observedReportStager(
      outbox,
      incarnation,
      acknowledgement,
      capabilities[LINE_PART_CAPABILITY] !== false,
      approved,
    );
    for (const record of observedRecords(
      source,
      root,
      stagingScope,
      cutoff,
      receiptCutoff,
      skipReceipt,
    ))
      stageObserved(record, revision + 1, remember);
    for (const record of storedObservations(
      captured,
      incarnation,
      stagingScope,
      cutoff,
    ))
      remember(record);
    // Offline support can be unknown: stage speculatively, but send nothing
    // until hello. A hello that positively refuses the kind removes it.
    if (capabilities[DRIVE_POLLS_CAPABILITY] !== false) {
      const polls = drivePollRecords(root, cutoff);
      if (polls.ok) for (const record of polls.value) remember(record);
      else swallow(polls.failure.cause, polls.failure.reason);
    } else
      outbox
        .query("DELETE FROM report_records WHERE kind = ?")
        .run(DRIVE_POLLS_KIND);
    outbox
      .query(
        `INSERT INTO report_state (id, incarnation, revision, acknowledgement, scope, capabilities)
      VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET
        incarnation = excluded.incarnation, revision = excluded.revision,
        acknowledgement = excluded.acknowledgement, scope = excluded.scope,
        capabilities = excluded.capabilities`,
      )
      .run(
        incarnation,
        revision,
        acknowledgement,
        scope,
        JSON.stringify(capabilities),
      );
    return { acknowledgement, oversized, staged, expired };
  });
}

interface PageRead {
  page: ReportPage;
  /** The bytes of the page's record bodies. */
  bodyBytes: number;
  /** Whether a record too large for any page was passed over. */
  oversized: boolean;
}

/**
 * Read one ordered page without materializing its unsent tail. A record too
 * large for a page on its own is passed over, so the hub's acknowledgement of
 * a later record moves the queue past it instead of stopping it there.
 */
function pageAfter(
  outbox: Database,
  incarnation: string,
  checkpoint: number,
): PageRead {
  const records: ReportRecord[] = [];
  const empty = Buffer.byteLength(JSON.stringify({ incarnation, records }));
  let bytes = empty;
  let bodyBytes = 0;
  let oversized = false;
  const rows = outbox.query<StoredRecord, [number, number]>(`SELECT
    repository, kind, key, generation, revision, body
    FROM report_records WHERE revision > ? ORDER BY revision LIMIT ?`);
  // A scan that met only records too large for a page continues past them,
  // so valid records behind them are not mistaken for an empty queue.
  let from = checkpoint;
  for (;;) {
    let scanned = 0;
    let full = true;
    for (const row of rows.iterate(from, MAX_RECORDS)) {
      scanned++;
      from = row.revision;
      const record = { ...row, body: JSON.parse(row.body) };
      const size = Buffer.byteLength(JSON.stringify(record));
      if (empty + size > MAX_BYTES) {
        oversized = true;
        continue;
      }
      bytes += size + (records.length > 0 ? 1 : 0);
      if (bytes > MAX_BYTES) {
        full = false;
        break;
      }
      records.push(record);
      bodyBytes += Buffer.byteLength(row.body);
    }
    if (records.length > 0 || !full || scanned < MAX_RECORDS) break;
  }
  return { page: { incarnation, records }, bodyBytes, oversized };
}

/** The next page: the numbered records first, then the newest waiting receipts. */
function nextPage(
  outbox: Database,
  incarnation: string,
  checkpoint: number,
): PageRead {
  const read = pageAfter(outbox, incarnation, checkpoint);
  if (read.page.records.length > 0) return read;
  const receipts = numberWaitingReceipts(outbox, incarnation);
  const oversized = read.oversized || receipts.oversized;
  if (receipts.numbered === 0) return { ...read, oversized };
  const numbered = pageAfter(outbox, incarnation, checkpoint);
  return { ...numbered, oversized: numbered.oversized || oversized };
}

interface OversizedRecord {
  readonly repository: string;
  readonly kind: string;
  readonly bytes: number;
}

type ReportFailure =
  | OpenCode
  | "invalid-report-acknowledgement"
  | "oversized-report-record"
  | "report-unavailable";

/** What sending one page came to: the hub's acknowledgement and the line generations it refused, a deferral to a later tick, or null for a failure the caller records. */
export type PageAnswer =
  | { acknowledgement: number; refused?: readonly RefusedLine[] }
  | "deferred"
  | null;

/** How one tick's sending moved the queue. */
interface Drain {
  checkpoint: number;
  acknowledged: ReportVolume;
  /** Whether the sending stopped on a deferral or the page cap. */
  deferred: boolean;
  /** Whether a record too large for any page was passed over. */
  oversized: boolean;
  /** Why the sending failed, when the hub's answer was not the page's. */
  failure?: ReportFailure;
}

/** Send pages from `checkpoint` until the queue is empty, `call` defers or fails, or `MAX_PAGES` were sent. */
async function drain(
  outbox: Database,
  incarnation: string,
  checkpoint: number,
  call: (page: ReportPage) => Promise<PageAnswer>,
): Promise<Drain> {
  const moved: Drain = {
    checkpoint,
    acknowledged: { records: 0, bytes: 0 },
    deferred: false,
    oversized: false,
  };
  // The page cap bounds what one tick drains; the next tick sends on.
  for (let count = 0; count < MAX_PAGES; count++) {
    const read = nextPage(outbox, incarnation, moved.checkpoint);
    moved.oversized ||= read.oversized;
    const last = read.page.records.at(-1);
    if (last === undefined) return moved;
    const answer = await call(read.page);
    if (answer === null) return moved;
    if (answer === "deferred") return { ...moved, deferred: true };
    if (answer.acknowledgement !== last.revision)
      return { ...moved, failure: "invalid-report-acknowledgement" };
    moved.checkpoint = answer.acknowledgement;
    // One write: an acknowledgement stored without its refusals would keep
    // the refused line from ever being staged again.
    inTransaction(outbox, () => {
      outbox
        .query("UPDATE report_state SET acknowledgement = ? WHERE id = 1")
        .run(answer.acknowledgement);
      forgetRefusedLines(outbox, answer.refused ?? []);
    });
    moved.acknowledged.records += read.page.records.length;
    moved.acknowledged.bytes += read.bodyBytes;
  }
  return { ...moved, deferred: true };
}

/** The outcome a finished drain reports. */
function drained(moved: Drain): Outcome<void, ReportFailure> {
  if (moved.failure !== undefined)
    return failed(
      moved.failure,
      "the hub acknowledged a different report page",
    );
  return moved.oversized
    ? failed(
        "oversized-report-record",
        "a local record exceeds the hub's report byte limit",
      )
    : ok(undefined);
}

/**
 * Stage this tick's records, keep the outbox under its byte bound
 * (`outboxBytes`, `OUTBOX_BYTES` by default), then send pages until the
 * queue is empty, `call` defers or fails, or `MAX_PAGES` were sent.
 * `measured` is handed how the queue moved whenever staging succeeded,
 * whatever the sending did; a drain that stopped with records waiting for a
 * deferral or the page cap is marked `deferred`.
 *
 * A pending loss the byte bound counted earlier is settled first: the row
 * names the run whose receipt was handed the count, and that run's receipt
 * file written clears it. `reportedBy`, the run id of the receipt the
 * caller's `measured` writes the counts on, names this tick's run for the
 * next report to settle against: with it, the accounting is cleared only
 * once that receipt file is written and a tick stopped before the write
 * leaves the loss to a later receipt; without it the loss is re-reported
 * to the next receipt that records it.
 */
export async function reportHostTick(
  root: string,
  session: ReportSession,
  call: ((page: ReportPage) => Promise<PageAnswer>) | undefined,
  measured?: (counts: HubReportCounts) => void,
  {
    outboxBytes = OUTBOX_BYTES,
    reportedBy,
  }: { outboxBytes?: number; reportedBy?: string | undefined } = {},
): Promise<Outcome<void, ReportFailure>> {
  if (
    "knownIncarnation" in session &&
    (!Number.isSafeInteger(session.acknowledgement) ||
      session.acknowledgement < 0)
  )
    return failed(
      "invalid-report-acknowledgement",
      "the hub returned an invalid report acknowledgement",
    );
  try {
    const reported = await withFileLock<Outcome<void, ReportFailure>>(
      "report",
      async () => {
        const source = stateDb(root);
        const incarnation = hostIncarnation(root);
        const opened = reportDb(root);
        if (!opened.ok) return opened;
        const outbox = opened.value;
        const captured = observationDb(root);
        if (!captured.ok) return captured;
        settlePendingDrop(outbox, root);
        const staged = stageReports(
          outbox,
          source,
          root,
          incarnation,
          session,
          captured.value,
        );
        for (const { repository, kind, bytes } of staged.oversized)
          console.warn(
            `jig dispatch: skipped hub report record ${repository} ${kind} (${bytes} bytes exceeds ${MAX_BYTES})`,
          );
        const bound = boundOutbox(outbox, staged.acknowledgement, outboxBytes);
        if (bound.over !== undefined)
          console.warn(
            `jig dispatch: the hub outbox stays ${Math.round(bound.over / 1024 / 1024)} MiB above its byte bound with no receipts left to drop; current-state records are kept`,
          );
        const moved: Drain =
          call === undefined || "offlineRepositories" in session
            ? {
                checkpoint: staged.acknowledgement,
                acknowledged: { records: 0, bytes: 0 },
                deferred: true,
                oversized: false,
              }
            : await drain(outbox, incarnation, staged.acknowledgement, call);
        moved.oversized ||= staged.oversized.length > 0;
        const waiting = waitingRecords(outbox, moved.checkpoint);
        measured?.({
          staged: staged.staged,
          acknowledged: moved.acknowledged,
          expired: staged.expired,
          dropped: bound.dropped,
          revision: localState(outbox)?.revision ?? moved.checkpoint,
          acknowledgement: moved.checkpoint,
          waiting,
          ...(bound.over !== undefined ? { overbound: bound.over } : {}),
          ...(moved.deferred && waiting > 0 ? { deferred: true as const } : {}),
        });
        // The pending loss is named, not cleared: the next report clears
        // it only against the receipt file this tick writes, so a stop
        // before the write leaves the loss to a later receipt.
        if (measured !== undefined && reportedBy !== undefined)
          stampPendingDrop(outbox, reportedBy);
        reclaimFreedSpace(
          outbox,
          "the outbox keeps its free pages until a later report",
        );
        return drained(moved);
      },
      { root, name: "hub-report", waitMs: 0 },
    );
    return reported?.value ?? ok(undefined);
  } catch (error) {
    if (error instanceof Defect) throw error;
    return failed(
      "report-unavailable",
      "could not replicate the host's records",
      error,
    );
  }
}
