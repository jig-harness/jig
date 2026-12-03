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
 * have the export's shape is left out and counted; no string from a row
 * reaches the report but a model identifier (`modelLabel`).
 */
import { Database } from "bun:sqlite";
import { modelLabel } from "../../shared/agent-harness/token-anatomy.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { keyShaped } from "../../shared/agent-harness/token-anatomy.ts";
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
  rows: ReviewRow[];
  rowsLeftOut: number;
}

type Row = Record<string, unknown>;

function whole(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

/** One row as the report reads it; `null` when a value does not have the export's shape. */
function rowOf(row: Row, source: string): ReviewRow | null {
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
  // A time in the export's ISO form is selected by the window as text; one
  // in no such form is read too, so it is counted as left out, not missed.
  const rows = db
    .query(
      `SELECT ${COLUMNS.join(", ")} FROM jig_review_usage WHERE (reviewed_at >= ? AND reviewed_at < ?) OR typeof(reviewed_at) != 'text' OR reviewed_at NOT GLOB ?`,
    )
    .all(
      isoFromMs(window.sinceMs - 86_400_000),
      isoFromMs(window.untilMs + 86_400_000),
      ISO_GLOB,
    ) as Row[];
  const out: ReviewRow[] = [];
  let left = 0;
  for (const row of rows) {
    const at =
      typeof row.reviewed_at === "string"
        ? parseMs(row.reviewed_at)
        : Number.NaN;
    if (!Number.isFinite(at)) {
      left++;
      continue;
    }
    if (at < window.sinceMs || at >= window.untilMs) continue;
    const read = rowOf(row, source);
    if (read === null) left++;
    else out.push(read);
  }
  return ok({ source, rows: out, rowsLeftOut: left });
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
