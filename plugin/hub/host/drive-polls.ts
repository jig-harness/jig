/**
 * The polls a host's drive passes did not make because the hub's change
 * feed held their wait
 * ([design/control-plane.md § The change feed](../../../design/control-plane.md#the-change-feed)).
 *
 * A drive pass adds to one count per repository and UTC day, in one
 * statement, so passes running at once each add theirs; a wait spanning
 * midnight adds each day its own. The dispatcher's
 * report sends the counts, as the `drive-polls-saved` kind, only to a hub
 * whose `hello` answer accepts that kind: the saving is measured on the
 * hosts' ledgers, apart from the hub's own spend.
 */
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { stateRoot } from "../../dispatch/receipts.ts";
import { attempt, ok, type Outcome } from "../../shared/outcome.ts";
import {
  inTransaction,
  type OpenCode,
  openDatabase,
} from "../../shared/records/db.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import { DAY_MS, DRIVE_POLLS_KIND } from "../core/host-wire.ts";

const DATABASE = "hub-drive-polls.sqlite";
const RETENTION_MS = 30 * DAY_MS;

function pollsDb(root: string): Outcome<Database, OpenCode> {
  return openDatabase({
    path: join(root, DATABASE),
    busyMs: 1_000,
    migrations: [
      {
        additive: true,
        sql: `CREATE TABLE drive_polls_saved (
        repository TEXT NOT NULL,
        day TEXT NOT NULL,
        polls INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (repository, day)
      );`,
      },
    ],
  });
}

/** Add `polls` to `repository`'s count for the UTC day of `at`. */
export function countDrivePollsSaved(
  repository: string,
  polls: number,
  at: number = currentMs(),
  root: string = stateRoot(),
): Outcome<void, OpenCode | "polls-unwritable"> {
  if (!Number.isSafeInteger(polls) || polls <= 0) return ok(undefined);
  const opened = pollsDb(root);
  if (!opened.ok) return opened;
  const db = opened.value;
  return attempt(
    "polls-unwritable",
    "could not count the polls a drive pass did not make",
    () => {
      inTransaction(db, () => {
        // Rows past retention are removed by the next count written, and by
        // nothing else: a host whose drives stop saving polls keeps its
        // last rows on disk (RECORDS.md says so).
        db.query("DELETE FROM drive_polls_saved WHERE updated_at < ?").run(
          at - RETENTION_MS,
        );
        db.query(`INSERT INTO drive_polls_saved (repository, day, polls, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (repository, day) DO UPDATE SET
          polls = drive_polls_saved.polls + excluded.polls,
          updated_at = max(drive_polls_saved.updated_at, excluded.updated_at)`).run(
          repository.toLowerCase(),
          isoFromMs(at).slice(0, 10),
          polls,
          at,
        );
      });
    },
  );
}

/** One report record per repository and day, kept since `cutoff`. */
export interface DrivePollsRecord {
  repository: string;
  kind: typeof DRIVE_POLLS_KIND;
  key: string;
  generation: number;
  body: { day: string; polls: number };
  observedAt: number;
}

/** The kept counts as report records; none when no drive pass has counted any. */
export function drivePollRecords(
  root: string,
  cutoff: number,
): Outcome<DrivePollsRecord[], OpenCode | "polls-unreadable"> {
  if (!existsSync(join(root, DATABASE))) return ok([]);
  const opened = pollsDb(root);
  if (!opened.ok) return opened;
  const db = opened.value;
  return attempt(
    "polls-unreadable",
    "could not read the polls drive passes did not make",
    () =>
      db
        .query<
          { repository: string; day: string; polls: number; at: number },
          [number]
        >(`SELECT repository, day, polls, updated_at AS at
        FROM drive_polls_saved WHERE updated_at >= ? ORDER BY day, repository`)
        .all(cutoff)
        .map(({ repository, day, polls, at }) => ({
          repository,
          kind: DRIVE_POLLS_KIND,
          key: day,
          generation: 0,
          body: { day, polls },
          observedAt: at,
        })),
  );
}
