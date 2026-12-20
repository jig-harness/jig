/**
 * The outcome log's rows as the study reads them: every text copy given,
 * one row per key (a later copy of a key replaces an earlier one, as the
 * log's own late result refresh does), in time order, with the lines that
 * are not rows counted rather than dropped silently. Forge facts (when a
 * pull request merged or closed) come from an optional JSON-lines file the
 * forge's own listing produces; the study never calls the forge itself.
 */
import { isMapping } from "../../plugin/shared/config-layers.ts";
import { OUTCOME_CLASSES } from "../../packages/harness/src/shared/outcome-classes.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { parseMs } from "../../plugin/shared/time.ts";

/** The fields every recorded row carries. */
interface RowFields {
  key: string;
  at: string;
  /** The plugin release that wrote the row; absent on rows written before releases were named. */
  release?: string;
  repo: string;
  stage: string;
  target: string;
  reason: string;
}

/** A launch record's end as recorded: how long the run lasted and the class its outcome fell in. */
export interface EndedRow extends RowFields {
  kind: "ended";
  durationMs: number | null;
  class: string;
  account: string;
}

/** One cause the tick observed as recorded: what was observed, and for the end of a hold how long it lasted. */
export interface EventRow extends RowFields {
  kind: "event";
  event: string;
  class: string | null;
  durationMs?: number;
}

/** A recorded row of the outcome log, narrowed to the fields the study reads. */
export type LogRow = EndedRow | EventRow;

/** A row of the log with its time in milliseconds since the epoch. */
export type TimedRow = LogRow & { readonly ms: number };

/** The text fields every row carries. */
const ROW_TEXT = ["key", "at", "repo", "stage", "target", "reason"] as const;

/** Whether a value is one of the outcome classes. */
function isClass(value: unknown): boolean {
  return (OUTCOME_CLASSES as readonly unknown[]).includes(value);
}

/** Whether a duration is absent-by-choice (`null`) or a finite, non-negative number. */
function isDuration(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Whether the kind-specific fields of a row read. */
function kindReads(value: Record<string, unknown>): boolean {
  if (value.kind === "ended")
    return (
      isClass(value.class) &&
      typeof value.account === "string" &&
      (value.durationMs === null || isDuration(value.durationMs))
    );
  return (
    value.kind === "event" &&
    typeof value.event === "string" &&
    (value.class === null || isClass(value.class)) &&
    (value.durationMs === undefined || isDuration(value.durationMs))
  );
}

/** Whether a parsed line is a row the study reads. */
function isRow(value: unknown): value is LogRow {
  return (
    isMapping(value) &&
    ROW_TEXT.every((k) => typeof value[k] === "string") &&
    Number.isFinite(parseMs(value.at as string)) &&
    (value.release === undefined || typeof value.release === "string") &&
    kindReads(value)
  );
}

/** A line of a text copy as a row; `null` for a line that is not one. */
function parseLine(line: string): LogRow | null {
  try {
    const value: unknown = JSON.parse(line);
    return isRow(value) ? value : null;
  } catch (error) {
    swallow(error, "a line of the outcome log that is not a row is skipped");
    return null;
  }
}

export interface RowsRead {
  rows: TimedRow[];
  /** Lines that are not rows of the log; blank lines are not counted. */
  unreadable: number;
  /** Rows whose key an earlier line already held: the later one is kept. */
  repeated: number;
}

/** Every row of the given text copies, one per key, oldest first. */
export function readRows(texts: readonly string[]): RowsRead {
  const byKey = new Map<string, TimedRow>();
  let unreadable = 0;
  let repeated = 0;
  for (const line of texts.flatMap((text) => text.split("\n"))) {
    if (line.trim() === "") continue;
    const row = parseLine(line);
    if (row === null) {
      unreadable++;
      continue;
    }
    if (byKey.has(row.key)) repeated++;
    byKey.set(row.key, { ...row, ms: parseMs(row.at) });
  }
  const rows = [...byKey.values()].sort((a, b) => a.ms - b.ms);
  return { rows, unreadable, repeated };
}

/** A launch record's start: its end less its duration, else its end. */
export function launchMs(row: TimedRow): number {
  return row.kind === "ended" && row.durationMs !== null
    ? row.ms - row.durationMs
    : row.ms;
}

/** A pull request target's number (`PR #12` is 12); `null` for an item. */
export function prNumber(target: string): number | null {
  const found = /^PR #(\d+)$/.exec(target);
  return found === null ? null : Number(found[1]);
}

const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;

/**
 * Whether `release` is `floor` or later, both written `major.minor.patch`.
 * A release that is absent or does not read is not: what it wrote is unknown.
 */
export function releaseAtLeast(
  release: string | undefined,
  floor: string,
): boolean {
  const have = RELEASE.exec(release ?? "");
  const need = RELEASE.exec(floor);
  if (have === null || need === null) return false;
  for (const part of [1, 2, 3]) {
    const diff = Number(have[part]) - Number(need[part]);
    if (diff !== 0) return diff > 0;
  }
  return true;
}

/** What the forge says of one pull request: merged, closed unmerged, or still open (both `null`). */
export interface ForgeFact {
  repo: string;
  number: number;
  mergedMs: number | null;
  closedMs: number | null;
}

export interface ForgeFactsRead {
  facts: ForgeFact[];
  unreadable: number;
}

/** A fact's instant field: `null` for an explicit null, a time for a timestamp; `undefined` for a field that does not read. */
function instantOf(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const ms = parseMs(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** One line's fact; `null` for a line that does not read, including a missing or invalid date. */
function forgeFact(line: string): ForgeFact | null {
  try {
    const value: unknown = JSON.parse(line);
    if (!isMapping(value) || typeof value.repo !== "string") return null;
    if (typeof value.number !== "number") return null;
    const mergedMs = instantOf(value.mergedAt);
    const closed = instantOf(value.closedAt);
    if (mergedMs === undefined || closed === undefined) return null;
    return {
      repo: value.repo,
      number: value.number,
      mergedMs,
      closedMs: mergedMs ?? closed,
    };
  } catch (error) {
    swallow(
      error,
      "a forge fact line that is not JSON gives no fact and is counted",
    );
    return null;
  }
}

/**
 * Forge facts, one JSON object per line: `{"repo": "owner/name", "number":
 * 12, "mergedAt": "…", "closedAt": "…"}`, both `null` for a pull request
 * still open. A line that does not read gives no fact, and is counted.
 */
export function readForgeFacts(text: string): ForgeFactsRead {
  const facts: ForgeFact[] = [];
  let unreadable = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const fact = forgeFact(line);
    if (fact === null) unreadable++;
    else facts.push(fact);
  }
  return { facts, unreadable };
}
