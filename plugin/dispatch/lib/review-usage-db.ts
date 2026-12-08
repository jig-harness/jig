/**
 * An external reviewer's usage, read from a **review-usage export**: a
 * SQLite file in the schema Jig defines (`jig-review-usage`, version 1,
 * documented in `skills/capacity/references/review-usage-schema.md`),
 * which `jig dispatch capacity --ai-review-db <path>` joins into its
 * report. Jig reads no reviewer's own database: a reviewer that wants its
 * work counted writes this export.
 *
 * The file is opened read-only. A path that does not open, a file without
 * the export's tables or marker, or a version this reader does not know is
 * refused with a reason that names the path. A row whose values do not
 * have the export's shape, or whose rows of one review do not agree on its
 * time and tier, leaves that review out whole and counts its rows; no string
 * from a row
 * reaches the report but a model identifier (`modelLabel`).
 */
import { Database } from "bun:sqlite";
import {
  modelLabel,
  keyShaped,
} from "../../shared/agent-harness/token-anatomy.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { REVIEW_TIERS, SOURCE_SHAPE } from "../../shared/capacity/snapshot.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import type { CapacityWindow, ReviewRow } from "./capacity-core.ts";

/** The export's marker and the one version this reader knows. */
const REVIEW_USAGE_SCHEMA = "jig-review-usage";
const REVIEW_USAGE_VERSION = 1;

/** The export's tables, as a reviewer creates them (version 1). */
export const REVIEW_USAGE_DDL = `
CREATE TABLE jig_review_usage_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE jig_review_usage (
  review_id TEXT NOT NULL,
  reviewed_at TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('base', 'high_risk')),
  model TEXT NOT NULL,
  uncached INTEGER NOT NULL CHECK (uncached >= 0),
  cache_write INTEGER NOT NULL CHECK (cache_write >= 0),
  cache_read INTEGER NOT NULL CHECK (cache_read >= 0),
  output INTEGER NOT NULL CHECK (output >= 0),
  reasoning INTEGER NOT NULL CHECK (reasoning >= 0),
  PRIMARY KEY (review_id, model)
);
CREATE INDEX jig_review_usage_at ON jig_review_usage (reviewed_at);
`;

const COLUMNS = [
  "review_id",
  "reviewed_at",
  "tier",
  "model",
  "uncached",
  "cache_write",
  "cache_read",
  "output",
  "reasoning",
];

/** The ISO form an export writes its times in, as a SQLite pattern. */
const ISO_GLOB =
  "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z";

/** A review id: no space, no control character. */
const REVIEW_ID = /^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,127}$/;

export type ReviewUsageCode = "unreadable" | "wrong-schema" | "unknown-version";

/** What one export holds in the window. */
export interface ReviewUsage {
  source: string;
  rows: Omit<ReviewRow, "input">[];
  rowsLeftOut: number;
}

type Row = Record<string, unknown>;

function whole(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

/** One row as the report reads it; `null` when a value does not have the export's shape. */
function rowOf(row: Row, source: string): Omit<ReviewRow, "input"> | null {
  const counts = [
    row.uncached,
    row.cache_write,
    row.cache_read,
    row.output,
    row.reasoning,
  ].map(whole);
  if (
    typeof row.review_id !== "string" ||
    !REVIEW_ID.test(row.review_id) ||
    !REVIEW_TIERS.includes(row.tier as never) ||
    counts.some((c) => c === null)
  )
    return null;
  const [uncached, cacheWrite, cacheRead, output, reasoning] =
    counts as number[];
  return {
    source,
    reviewId: row.review_id,
    tier: row.tier as ReviewRow["tier"],
    model: modelLabel(row.model),
    tokens: {
      uncached: uncached as number,
      cacheWrite: cacheWrite as number,
      cacheRead: cacheRead as number,
      output: output as number,
      reasoning: reasoning as number,
    },
  };
}

/** The export's marker rows, or why the file is not an export. */
function meta(
  db: Database,
  path: string,
): Outcome<Map<string, string>, ReviewUsageCode> {
  const tables = new Set(
    (
      db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
        name: string;
      }[]
    ).map((t) => t.name),
  );
  if (!tables.has("jig_review_usage_meta") || !tables.has("jig_review_usage"))
    return failed(
      "wrong-schema",
      `${path} is not a Jig review-usage export: it has no jig_review_usage_meta and jig_review_usage tables`,
    );
  const columns = new Set(
    (
      db.query("PRAGMA table_info(jig_review_usage)").all() as {
        name: string;
      }[]
    ).map((c) => c.name),
  );
  const missing = COLUMNS.filter((c) => !columns.has(c));
  if (missing.length > 0)
    return failed(
      "wrong-schema",
      `${path} is not a Jig review-usage export: jig_review_usage lacks ${missing.join(", ")}`,
    );
  const rows = db
    .query("SELECT key, value FROM jig_review_usage_meta")
    .all() as { key: unknown; value: unknown }[];
  const values = new Map<string, string>();
  for (const { key, value } of rows)
    if (typeof key === "string" && typeof value === "string")
      values.set(key, value);
  if (values.get("schema") !== REVIEW_USAGE_SCHEMA)
    return failed(
      "wrong-schema",
      `${path} is not a Jig review-usage export: its jig_review_usage_meta has no schema = ${REVIEW_USAGE_SCHEMA} row`,
    );
  if (values.get("version") !== String(REVIEW_USAGE_VERSION))
    return failed(
      "unknown-version",
      `${path} is a review-usage export of a version this Jig does not read (it reads version ${REVIEW_USAGE_VERSION}); update Jig or write version ${REVIEW_USAGE_VERSION}`,
    );
  return ok(values);
}

function read(
  db: Database,
  path: string,
  window: CapacityWindow,
  fallback: string,
): Outcome<ReviewUsage, ReviewUsageCode> {
  const marker = meta(db, path);
  if (!marker.ok) return marker;
  const named = marker.value.get("source");
  const source =
    named !== undefined && SOURCE_SHAPE.test(named) && !keyShaped(named)
      ? named
      : fallback;
  const { rows, left } = reviewsIn(db, window, source);
  return ok({
    source,
    rows,
    rowsLeftOut: left + untimedOutside(db, window),
  });
}

/** The window as text bounds, a day wider so no form of a time is missed. */
function bounds(window: CapacityWindow): [string, string] {
  return [
    isoFromMs(window.sinceMs - 86_400_000),
    isoFromMs(window.untilMs + 86_400_000),
  ];
}

/** The rows whose review has a row in the window, grouped, a row at a time. */
function groups(db: Database, window: CapacityWindow): Map<unknown, Row[]> {
  const found = new Map<unknown, Row[]>();
  const query = db.query(
    `SELECT ${COLUMNS.join(", ")} FROM jig_review_usage WHERE review_id IN (SELECT review_id FROM jig_review_usage WHERE reviewed_at >= ? AND reviewed_at < ?)`,
  );
  for (const row of query.iterate(...bounds(window)) as Iterable<Row>) {
    const group = found.get(row.review_id);
    if (group === undefined) found.set(row.review_id, [row]);
    else group.push(row);
  }
  return found;
}

function timeOf(row: Row): number {
  return typeof row.reviewed_at === "string"
    ? parseMs(row.reviewed_at)
    : Number.NaN;
}

/** One review read as a unit: its rows when they all read and agree, `"outside"` the window, or `null` when it does not read. */
function reviewOf(
  group: readonly Row[],
  window: CapacityWindow,
  source: string,
): Omit<ReviewRow, "input">[] | "outside" | null {
  const first = group[0] as Row;
  const at = timeOf(first);
  const agree = group.every(
    (row) => timeOf(row) === at && row.tier === first.tier,
  );
  if (!agree) return null;
  if (at < window.sinceMs || at >= window.untilMs) return "outside";
  const rows = group.map((row) => rowOf(row, source));
  return rows.includes(null) ? null : (rows as Omit<ReviewRow, "input">[]);
}

function reviewsIn(db: Database, window: CapacityWindow, source: string) {
  const rows: Omit<ReviewRow, "input">[] = [];
  let left = 0;
  for (const group of groups(db, window).values()) {
    const review = reviewOf(group, window, source);
    if (review === null) left += group.length;
    else if (review !== "outside") for (const row of review) rows.push(row);
  }
  return { rows, left };
}

/**
 * The rows with a time in no ISO form, whose review has no row the window
 * selects: they are counted as left out, not missed. Only a count is read.
 */
function untimedOutside(db: Database, window: CapacityWindow): number {
  const found = db
    .query(
      `SELECT COUNT(*) AS n FROM jig_review_usage WHERE (typeof(reviewed_at) != 'text' OR reviewed_at NOT GLOB ?3)
       AND review_id NOT IN (SELECT review_id FROM jig_review_usage WHERE reviewed_at >= ?1 AND reviewed_at < ?2)`,
    )
    .get(...bounds(window), ISO_GLOB) as { n: number };
  return found.n;
}

/**
 * The export at `path`'s rows in `window`, its source named by its `source`
 * marker row or else `fallback`; or why it was refused.
 */
export function readReviewUsage(
  path: string,
  window: CapacityWindow,
  fallback: string,
): Outcome<ReviewUsage, ReviewUsageCode> {
  const opened = attempt(
    "unreadable",
    `${path} cannot be opened`,
    () => new Database(path, { readonly: true }),
  );
  if (!opened.ok) return opened;
  const db = opened.value;
  try {
    const result = attempt(
      "unreadable",
      `${path} cannot be read as a review-usage export`,
      () => read(db, path, window, fallback),
    );
    return result.ok ? result.value : result;
  } finally {
    db.close();
  }
}
