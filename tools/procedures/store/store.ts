/**
 * The private, transactional store: one SQLite database per repository,
 * outside every working tree (`location.ts`). Records go in as immutable
 * facts (`ingest.ts`); every report, status and count is derived on read
 * (`report.ts`), so the order facts arrive in never matters. Failures are
 * `Outcome` values with stable codes.
 *
 * These are not plugin records. If they ever ship in the plugin they must be
 * registered in `plugin/RECORDS.md` first.
 */
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import {
  attempt,
  failed,
  JigError,
  ok,
  type Outcome,
} from "../../../plugin/shared/outcome.ts";
import {
  closeDatabase,
  inTransaction,
  openDatabase,
} from "../../../plugin/shared/records/db.ts";
import { truncateLog } from "../database-log.ts";
import { type Facts, loadFacts } from "./facts.ts";
import {
  clearExpired,
  type ExpiryResult,
  MAX_RETENTION_DAYS,
  retentionCutoff,
} from "./expiry.ts";
import { normalizeRepository } from "./identity.ts";
import { type IngestCode, ingest, type RecordResult } from "./ingest.ts";
import {
  DATABASE_FILE,
  type LocationCode,
  holdsContent,
  PACKET_FILE,
  prepareStoreDirectory,
  removeFile,
  removeGradeTexts,
  removePackets,
  restrictFiles,
  storeExists,
  studyDirectory,
  sweepTemporaries,
  writeAtomically,
} from "./location.ts";
import { renderMarkdown as markdownOf } from "./markdown.ts";
import { parseRecord, type RecordCode } from "./records.ts";
import { buildModel, type ReportModel } from "./report.ts";
import { MIGRATIONS } from "./schema.ts";

export type StoreCode =
  | LocationCode
  | RecordCode
  | IngestCode
  | "unopenable"
  | "no-store"
  | "storage-failed"
  | "invalid-retention"
  | "expired-text"
  | "write-failed";

type Env = Record<string, string | undefined>;

export interface ReportFiles {
  model: ReportModel;
  markdown: string;
  paths: { json: string; markdown: string };
}

export interface Store {
  readonly directory: string;
  readonly repository: string;
  record(raw: unknown): Outcome<RecordResult, StoreCode>;
  /**
   * Record `raw` and hold `token` for the study `id` in one transaction.
   * Refuses with "conflict" when another study already holds the token, so
   * two preparations of one plan with other evidence never both seal.
   */
  seal(
    raw: unknown,
    token: string,
    id: string,
  ): Outcome<RecordResult, StoreCode>;
  /** Derive the model as of an instant from one read transaction. */
  model(asOfMs: number): ReportModel;
  /** The facts as of an instant. Their texts are read from the open store when they are asked for. */
  facts(asOfMs: number): Facts;
  /** Write `report.json` and `report.md` from one model. */
  report(asOfMs: number): Outcome<ReportFiles, StoreCode>;
  /** Write `study`'s grading packet, made from the facts as the write lock holds them, so it never quotes a text that has expired. `make` refuses when one it needs has. */
  writePacket(
    study: string,
    asOfMs: number,
    make: (facts: Facts) => Outcome<string, StoreCode>,
  ): Outcome<string, StoreCode>;
  /** Do `work` while nobody else writes to the store. It may read the store and write files, and writes nothing to the store. */
  exclusively<T, C extends string>(
    work: () => Outcome<T, C>,
  ): Outcome<T, C | StoreCode>;
  expire(
    asOfMs: number,
    retentionDays: number,
  ): Outcome<ExpiryResult, StoreCode>;
  close(): void;
}

/** Thrown inside a transaction to roll it back with a refusal. */
class Refused extends JigError<StoreCode> {}

/**
 * Run `work` holding the write lock: what it writes lands whole, or, when it
 * refuses or SQLite fails, not at all.
 */
function locked<T>(
  db: Database,
  work: () => Outcome<T, StoreCode>,
): Outcome<T, StoreCode> {
  try {
    return inTransaction(db, () => {
      const result = work();
      if (!result.ok)
        throw new Refused(result.failure.code, result.failure.reason, {
          cause: result.failure.cause,
        });
      return result;
    });
  } catch (error) {
    if (error instanceof Refused)
      return failed(error.code, error.message, error.cause);
    return failed(
      "storage-failed",
      `the store could not be written: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
}

function claimRepository(
  db: Database,
  directory: string,
  repository: string,
): Outcome<void, StoreCode> {
  return locked(db, () => {
    restrictFiles(directory);
    const row = db.query("SELECT repository FROM store_meta").get() as {
      repository: string;
    } | null;
    if (row === null) {
      db.query(
        "INSERT INTO store_meta (id, repository, revision) VALUES (1, ?, 0)",
      ).run(repository);
      return ok(undefined);
    }
    return row.repository === repository
      ? ok(undefined)
      : failed(
          "wrong-repository",
          `this store holds ${row.repository}, not ${repository}`,
        );
  });
}

/** Write both report files from the state the write lock holds still. */
function reportFiles(
  directory: string,
  db: Database,
  asOfMs: number,
): Outcome<ReportFiles, StoreCode> {
  sweepTemporaries(directory);
  const model = buildModel(loadFacts(db, asOfMs));
  const markdown = markdownOf(model);
  const json = join(directory, "report.json");
  const md = join(directory, "report.md");
  // The old Markdown goes first, so a write that fails or is killed never
  // leaves it beside a newer JSON.
  removeFile(md);
  const first = writeAtomically(
    directory,
    "report.json",
    `${JSON.stringify(model, null, 2)}\n`,
  );
  if (!first.ok) return first;
  const second = writeAtomically(directory, "report.md", markdown);
  if (!second.ok) return second;
  return ok({ model, markdown, paths: { json, markdown: md } });
}

/** Refuse a repository that has no store yet, creating nothing. */
function requireStore(env: Env, repository: string): Outcome<void, StoreCode> {
  const exists = storeExists(env, repository);
  if (!exists.ok) return exists;
  return exists.value
    ? ok(undefined)
    : failed(
        "no-store",
        `nothing was ever recorded for ${repository}; a store starts with a study that names it`,
      );
}

const OPEN_ATTEMPTS = 100;
const OPEN_WAIT_MS = 50;

/**
 * Open the database, again while it is locked: processes creating one new
 * store at once can be refused without the busy timeout being waited out.
 */
function openSettled(path: string): ReturnType<typeof openDatabase> {
  let opened = openDatabase({ path, migrations: MIGRATIONS });
  for (let tried = 1; tried < OPEN_ATTEMPTS; tried += 1) {
    if (opened.ok || !opened.failure.reason.includes("database is locked"))
      break;
    Bun.sleepSync(OPEN_WAIT_MS);
    opened = openDatabase({ path, migrations: MIGRATIONS });
  }
  return opened;
}

/**
 * Open the store of one repository, creating it unless only an `existing` one
 * will do. One process holds one connection to it, so closing the store closes
 * it for everyone in that process who opened the same repository.
 */
export function openStore(
  repository: string,
  env: Env = process.env,
  options: { existing?: boolean } = {},
): Outcome<Store, StoreCode> {
  const normalized = normalizeRepository(repository);
  if (options.existing === true) {
    const found = requireStore(env, normalized);
    if (!found.ok) return found;
  }
  const prepared = prepareStoreDirectory(env, normalized);
  if (!prepared.ok) return prepared;
  const directory = prepared.value;
  const path = join(directory, DATABASE_FILE);
  const opened = openSettled(path);
  if (!opened.ok)
    return failed("unopenable", opened.failure.reason, opened.failure.cause);
  const db = opened.value;
  // On from the first write: SQLite also leaves old bytes in free space when
  // it moves rows between pages, where no later deletion reaches them.
  const overwriting = attempt(
    "unopenable",
    "the store cannot overwrite what it deletes",
    () => void db.run("PRAGMA secure_delete = ON"),
  );
  if (!overwriting.ok) return overwriting;
  const claimed = claimRepository(db, directory, normalized);
  if (!claimed.ok) return claimed;
  const report = (asOfMs: number) =>
    locked(db, () => reportFiles(directory, db, asOfMs));

  return ok({
    directory,
    repository: normalized,
    record(raw) {
      const parsed = parseRecord(raw);
      if (!parsed.ok) return parsed;
      return locked(db, () => {
        const result = ingest(db, parsed.value, normalized);
        if (result.ok && result.value.created)
          db.run("UPDATE store_meta SET revision = revision + 1");
        return result;
      });
    },
    seal(raw, token, id) {
      const parsed = parseRecord(raw);
      if (!parsed.ok) return parsed;
      return locked(db, () => {
        const holder = db
          .query("SELECT study FROM study_tokens WHERE token = ?")
          .get(token) as { study: string } | null;
        if (holder !== null && holder.study !== id)
          return failed(
            "conflict",
            `${holder.study} is sealed over the same choices with other evidence, so a reader or Git no longer answers as it did, and both would share their attempts. Run that one from the Jig revision that sealed it`,
          );
        const result = ingest(db, parsed.value, normalized);
        if (!result.ok) return result;
        if (result.value.created)
          db.run("UPDATE store_meta SET revision = revision + 1");
        db.query(
          "INSERT OR IGNORE INTO study_tokens (token, study) VALUES (?, ?)",
        ).run(token, id);
        return result;
      });
    },
    model: (asOfMs) =>
      db.transaction(() => buildModel(loadFacts(db, asOfMs))).deferred(),
    facts: (asOfMs) => db.transaction(() => loadFacts(db, asOfMs)).deferred(),
    report,
    writePacket: (study, asOfMs, make) =>
      locked(db, () => {
        const dir = studyDirectory(directory, study);
        const made = make(loadFacts(db, asOfMs));
        if (!made.ok) return made;
        const path = join(dir, PACKET_FILE);
        if (holdsContent(path, made.value)) return ok(path);
        const written = writeAtomically(dir, PACKET_FILE, made.value);
        return written.ok ? ok(path) : written;
      }),
    exclusively<T, C extends string>(work: () => Outcome<T, C>) {
      const done = locked(db, () => ok(work()));
      return done.ok ? done.value : done;
    },
    expire(asOfMs, retentionDays) {
      const cutoff = retentionCutoff(asOfMs, retentionDays);
      if (cutoff === null)
        return failed(
          "invalid-retention",
          `the retention is a whole number of days from 0 to ${MAX_RETENTION_DAYS}`,
        );
      const cleared = locked(db, () => {
        sweepTemporaries(directory);
        removeFile(join(directory, "report.json"));
        removeFile(join(directory, "report.md"));
        removePackets(directory);
        removeGradeTexts(directory);
        return ok(clearExpired(db, asOfMs, cutoff));
      });
      if (!cleared.ok) return cleared;
      const truncated = attempt(
        "storage-failed",
        "the text was cleared but the log may still hold it",
        () => truncateLog(db, join(directory, DATABASE_FILE)),
      );
      if (!truncated.ok) return truncated;
      const regenerated = report(asOfMs);
      if (!regenerated.ok) return regenerated;
      return ok({
        expiredBundles: cleared.value,
        walTruncated: truncated.value,
      });
    },
    close() {
      closeDatabase(path);
    },
  });
}
