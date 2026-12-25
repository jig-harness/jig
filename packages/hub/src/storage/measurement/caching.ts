// Scope: how much of what the agents sent their models was read back from the
// prompt cache, by the model a run used most. Only reports that name their run
// count, for only they state input without its cached part, and a run that
// reported twice counts once. A count nobody stated is left out, never zero.
// Work whose repositories are not all known counts for nobody, and the answer
// names the repositories it rests on, for the reader to be checked against.
import { MAX_CACHING_MODELS, type ModelCaching } from "@jig/protocol/cache-use";
import { sql } from "drizzle-orm/sql";
import { type Queries, storedInteger } from "../connection.ts";
import type { WorkReadRows } from "../work-read-rows.ts";
import { boundaryReader, union } from "./boundary.ts";
import { isPurged, purgedSince } from "./erased.ts";
import { countedSql, newestSql, storedBoundary } from "./model.ts";
import { DAY_MS } from "./periods.ts";

const WINDOW_MS = 7 * DAY_MS;

interface LineRow {
  readonly work_id: string;
  readonly attempt_no: bigint;
  readonly is_terminal: bigint;
  readonly at_ms: bigint;
  readonly boundary: string | null;
  readonly calls: bigint | null;
  readonly misses: bigint | null;
  readonly provider: string;
  readonly model: string;
  readonly input_tokens: bigint;
  readonly cache_read: bigint | null;
  readonly cache_write: bigint | null;
}

const reportedLines = (readRows: WorkReadRows, sinceMs: number) =>
  readRows<LineRow>(sql`SELECT o.work_id,o.attempt_no,
      json_extract(o.event_id,'$[3]')='terminal' AS is_terminal,${countedSql} AS at_ms,o.boundary,
      json_extract(o.details,'$.usage.modelCalls') AS calls,
      json_extract(o.details,'$.usage.cacheMisses') AS misses,
      t.provider,t.model,t.input_tokens,t.cache_read,t.cache_write
    FROM observation AS o CROSS JOIN token_line AS t USING(p,source,event_id,revision)
    WHERE o.p='work' AND ${countedSql}>=${sinceMs} AND o.run_id IS NOT NULL
      AND o.work_id IS NOT NULL AND o.attempt_no IS NOT NULL
      AND substr(o.event_id,1,10)='["result",' AND o.parent_id IS NULL
      AND json_extract(o.details,'$.disputedBy') IS NULL AND ${newestSql}`);

/** The lines that count each run: those of its terminal report, unless only
 * its proposal states tokens. */
function linesOfRuns(rows: readonly LineRow[]): readonly LineRow[][] {
  const runs = Map.groupBy(
    rows,
    (row) => `${row.work_id} ${row.attempt_no}`,
  ).values();
  return [...runs].map((lines) => {
    const ended = lines.filter(({ is_terminal }) => Number(is_terminal) === 1);
    return ended.length > 0 ? ended : lines;
  });
}

const count = (value: bigint | null, field: string) =>
  value === null ? 0 : storedInteger(value, field);
const readOf = (line: LineRow) => count(line.cache_read, "cache_read");
const freshOf = (line: LineRow) =>
  storedInteger(line.input_tokens, "input_tokens") +
  count(line.cache_write, "cache_write");

const totalOf = (lines: readonly LineRow[], pick: (line: LineRow) => number) =>
  lines.reduce((total, line) => total + pick(line), 0);
const inputOfLines = (lines: readonly LineRow[]) =>
  totalOf(lines, readOf) + totalOf(lines, freshOf);

/** One run, under the model that got most of its input. A report may state one
 * model in several lines. */
function runOf(lines: readonly LineRow[]) {
  const sum = (pick: (line: LineRow) => number) => totalOf(lines, pick);
  const [first, ...others] = Map.groupBy(lines, ({ provider, model }) =>
    JSON.stringify([provider, model]),
  ).values();
  const [most] = others.reduce(
    (best, one) => (inputOfLines(one) > inputOfLines(best) ? one : best),
    first as LineRow[],
  ) as [LineRow];
  return {
    provider: most.provider,
    model: most.model,
    isStated: lines.every((line) => line.cache_read !== null),
    cached: sum(readOf),
    fresh: sum(freshOf),
    calls: most.calls,
    misses: most.misses,
  };
}

function figuresOf(runs: readonly ReturnType<typeof runOf>[]): ModelCaching {
  const [{ provider, model }] = runs as [ReturnType<typeof runOf>];
  const stated = runs.filter(({ isStated }) => isStated);
  const called = stated.filter(({ calls }) => calls !== null);
  const watched = stated.filter(({ misses }) => misses !== null);
  const total = (
    of: typeof stated,
    pick: (run: (typeof stated)[number]) => number,
  ) => of.reduce((sum, run) => sum + pick(run), 0);
  const missesOf = ({ misses }: (typeof stated)[number]) =>
    count(misses, "cacheMisses");
  return {
    provider,
    model,
    runs: runs.length,
    statedRuns: stated.length,
    cachedTokens: total(stated, ({ cached }) => cached),
    freshTokens: total(stated, ({ fresh }) => fresh),
    calledRuns: called.length,
    calls: total(called, ({ calls }) => count(calls, "modelCalls")),
    calledFreshTokens: total(called, ({ fresh }) => fresh),
    watchedRuns: watched.length,
    losingRuns: watched.filter((run) => missesOf(run) > 0).length,
    losses: total(watched, missesOf),
  };
}

const inputOf = ({ cachedTokens, freshTokens }: ModelCaching) =>
  cachedTokens + freshTokens;

/** Gives way after each row and each run, so a busy week never holds the Hub's
 * loop. */
export function* readCacheUse(
  tx: Queries,
  readRows: WorkReadRows,
  nowMs: number,
) {
  const sinceMs = Math.max(0, nowMs - WINDOW_MS);
  const boundaries = boundaryReader(tx);
  const hasPurges = purgedSince(tx, sinceMs);
  /** As the work had them when the line was recorded, and as they are now. */
  const restsOn = ({ work_id: workId, boundary }: LineRow) =>
    union([
      boundaries.ofWork({ workId, boundary: storedBoundary(boundary) }),
      boundaries.qualifiedInputs(workId),
    ]);
  const lines: LineRow[] = [];
  const repositories = new Set<string>();
  for (const line of reportedLines(readRows, sinceMs)) {
    const boundary = restsOn(line);
    const isCounted =
      boundary.length > 0 &&
      !(hasPurges && isPurged(tx, boundary, Number(line.at_ms)));
    if (isCounted) {
      lines.push(line);
      for (const name of boundary) repositories.add(name);
    }
    yield;
  }
  const runs: ReturnType<typeof runOf>[] = [];
  for (const run of linesOfRuns(lines)) {
    runs.push(runOf(run));
    yield;
  }
  const models = [
    ...Map.groupBy(runs, ({ provider, model }) =>
      JSON.stringify([provider, model]),
    ).values(),
  ]
    .map(figuresOf)
    .sort((a, b) => inputOf(b) - inputOf(a));
  return {
    repositories: [...repositories],
    sinceMs,
    models: models.slice(0, MAX_CACHING_MODELS),
    modelsLeftOut: Math.max(0, models.length - MAX_CACHING_MODELS),
  };
}
