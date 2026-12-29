// Scope: compare proved launches with the outcome of the pull they opened or
// worked on. The administrator receives only grouped measurements.
import type { LaunchTarget } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { type Queries, readQuery, storedInteger } from "../connection.ts";
import { allOpenedPulls, startedRepairRounds } from "../publication.ts";
import { settlementOf } from "../pull-settlement.ts";
import { parseStoredJson } from "../records.ts";
import { sourceItemOf } from "../work-id.ts";
import { boundaryReader } from "./boundary.ts";
import { isPurged, purgedSince } from "./erased.ts";
import { isFinishedAttempt } from "./finished-attempt.ts";

// Run minutes and observed model evidence have the same raw reporting window.
const WINDOW_MS = 28 * 86_400_000;
const MIN_SAMPLE = 30;
const MINUTE_MS = 60_000;

interface LaunchRow {
  readonly work_id: string;
  readonly attempt_no: bigint;
  readonly terminal: string | null;
  readonly target_body: string;
  readonly started: bigint;
  readonly ended: bigint | null;
  readonly pending_pull: bigint;
}

function launches(db: Queries, since: number) {
  return db.all<LaunchRow>(sql`SELECT e.work_id,e.attempt_no,a.terminal,e.target_body,
    json_extract(e.evidence,'$.startedAtMs') AS started,
    json_extract(e.evidence,'$.appliedProof.exitedAtMs') AS ended,
    EXISTS (SELECT 1 FROM effect AS p WHERE p.p=e.p AND p.work_id=e.work_id AND p.attempt_no=e.attempt_no
      AND p.effect_kind='forge.write' AND json_extract(p.target_body,'$.action')='pr-open'
      AND (p.status IN ('possibly-sent','escalated','confirmed-applied')
        OR (p.status='operator-resolved' AND json_extract(p.evidence,'$.operatorDecision.decision')='applied'))) AS pending_pull
    FROM effect AS e JOIN attempt AS a USING(p,work_id,attempt_no)
    WHERE e.p='work' AND e.effect_kind='launch' AND started>=${since}
    AND e.reservation=(SELECT n.reservation FROM effect AS n WHERE n.p=e.p AND n.work_id=e.work_id
      AND n.attempt_no=e.attempt_no AND n.effect_kind='launch' AND json_extract(n.evidence,'$.startedAtMs') IS NOT NULL
      ORDER BY n.consumed_ms DESC,n.reservation DESC LIMIT 1)
    ORDER BY e.work_id,e.attempt_no`);
}

/** Every opened pull, read once: a search for each pull of a long history would
 * hold the Hub up for minutes. */
function openedPullIndex(db: Queries) {
  const byAttempt = new Map<string, string>();
  const managed = new Set<string>();
  for (const { workId, attempt, pullId } of allOpenedPulls(db)) {
    const key = `${workId} ${attempt}`;
    if (!byAttempt.has(key)) byAttempt.set(key, pullId);
    managed.add(pullId);
  }
  return {
    /** The pull opened by this attempt, or the one the attempt itself targets. */
    pullOf: (workId: string, attempt: number) =>
      workId.startsWith("pull:")
        ? sourceItemOf(workId) && workId
        : byAttempt.get(`${workId} ${attempt}`),
    isManaged: (pullId: string) => managed.has(pullId),
  };
}

type OpenedPulls = ReturnType<typeof openedPullIndex>;

function pullResult(
  db: Queries,
  pullId: string,
  managed: boolean,
  purged: (workId: string, at: number) => boolean,
) {
  const ref = sourceItemOf(pullId);
  if (!ref) return { merged: null, rounds: null };
  const outcome = settlementOf(db, ref)?.outcome;
  const merged =
    outcome === "merged" ? true : outcome === "closed" ? false : null;
  // There is a measured zero only for pulls whose opening the Hub recorded.
  const rounds = managed ? startedRepairRounds(db, pullId) : undefined;
  return {
    merged,
    rounds:
      rounds && (rounds.firstAtMs === null || !purged(pullId, rounds.firstAtMs))
        ? rounds.count
        : null,
  };
}

const MODEL_ID =
  /^[a-z0-9][a-z0-9._:@+-]*(?:\/[a-z0-9][a-z0-9._:@+-]*)*(?:#[a-z0-9._:+-]+)?$/i;
const displayModel = (model: string) => (MODEL_ID.test(model) ? model : null);

function observedModels(db: Queries, row: LaunchRow) {
  // The token lines belong to accepted reports for this attempt. Multiple
  // models are kept together so the run never counts as several attempts. The
  // cross join makes SQLite start from the attempt, not from every token line.
  return db
    .all<{ model: string }>(sql`SELECT DISTINCT t.model FROM observation AS o
    CROSS JOIN token_line AS t USING(p,source,event_id,revision)
    WHERE o.p='work' AND o.work_id=${row.work_id} AND o.attempt_no=${row.attempt_no}
    AND o.parent_id IS NULL AND json_extract(o.details,'$.disputedBy') IS NULL
    AND NOT EXISTS (SELECT 1 FROM observation AS n WHERE n.p=o.p AND n.source=o.source
      AND n.event_id=o.event_id AND n.revision>o.revision)
    ORDER BY t.model`)
    .map(({ model }) => model);
}

function durations({ started, ended }: LaunchRow) {
  if (ended === null) return null;
  const duration =
    storedInteger(ended, "launch end") - storedInteger(started, "launch start");
  return duration >= 0 ? duration / MINUTE_MS : null;
}

function attemptOutcome(
  row: LaunchRow,
  workflow: LaunchTarget["workflow"],
  pullId: string | undefined,
  pull: (id: string) => ReturnType<typeof pullResult>,
) {
  if (pullId) {
    // A pass over an open pull that did not finish did nothing for how it ended.
    const isCutShort =
      pullId === row.work_id && !isFinishedAttempt(row.terminal);
    return { ...pull(pullId), ...(isCutShort ? { merged: null } : {}) };
  }
  const endedWithoutPull =
    workflow === "pickup" &&
    (isFinishedAttempt(row.terminal) || row.terminal === "failed") &&
    !Number(row.pending_pull);
  return { merged: endedWithoutPull ? false : null, rounds: null };
}

function attemptRecord(
  db: Queries,
  row: LaunchRow,
  pullOf: OpenedPulls["pullOf"],
  pull: (id: string) => ReturnType<typeof pullResult>,
) {
  const target = parseStoredJson(row.target_body) as LaunchTarget;
  const attempt = storedInteger(row.attempt_no, "attempt number", 1);
  const result = attemptOutcome(
    row,
    target.workflow,
    pullOf(row.work_id, attempt),
    pull,
  );
  const models = observedModels(db, row);
  const configured = displayModel(target.model);
  return {
    ...target.route,
    kind: target.workflow,
    model:
      models.length > 1
        ? null
        : models.length === 1
          ? displayModel(models[0] ?? "")
          : configured,
    modelEvidence:
      models.length > 1
        ? "mixed"
        : models.length === 1
          ? "reported"
          : "configured",
    minutes: durations(row),
    ...result,
  };
}

type Attempt = ReturnType<typeof attemptRecord>;

/** Null below the least sample, so that nobody reads a few runs as a result. */
function median(values: readonly (number | null)[]) {
  const sorted = values.filter((value) => value !== null).sort((a, b) => a - b);
  const upper = sorted[Math.floor(sorted.length / 2)];
  const lower = sorted[Math.floor((sorted.length - 1) / 2)];
  return sorted.length < MIN_SAMPLE ||
    upper === undefined ||
    lower === undefined
    ? null
    : (upper + lower) / 2;
}

function group(attempts: readonly Attempt[]) {
  const groups = new Map<string, { first: Attempt; attempts: Attempt[] }>();
  for (const attempt of attempts) {
    const key = JSON.stringify([
      attempt.model,
      attempt.kind,
      attempt.briefProfile ?? null,
    ]);
    const group = groups.get(key) ?? { first: attempt, attempts: [] };
    group.attempts.push(attempt);
    groups.set(key, group);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, { first, attempts }]) => summarize(first, attempts));
}

function summarize(first: Attempt, attempts: readonly Attempt[]) {
  const known = attempts.filter(({ merged }) => merged !== null);
  const isEnough = known.length >= MIN_SAMPLE;
  return {
    model: first.model,
    kind: first.kind,
    briefProfile: first.briefProfile ?? null,
    attempts: attempts.length,
    configuredModelAttempts: attempts.filter(
      ({ modelEvidence }) => modelEvidence === "configured",
    ).length,
    mixedModelAttempts: attempts.filter(
      ({ modelEvidence }) => modelEvidence === "mixed",
    ).length,
    knownOutcomes: known.length,
    mergedShare: isEnough
      ? known.filter(({ merged }) => merged).length / known.length
      : null,
    medianRounds: median(
      attempts.flatMap(({ rounds, merged }) =>
        merged === null ? [] : [rounds],
      ),
    ),
    medianMinutes: median(attempts.map(({ minutes }) => minutes)),
    sample: isEnough ? null : "too few",
  };
}

export function modelPerformanceOperations(
  db: Queries,
  decidedNow: () => number,
) {
  return {
    modelPerformance: () =>
      readQuery(() => {
        const since = Math.max(0, decidedNow() - WINDOW_MS);
        const boundaries = boundaryReader(db);
        const hasPurges = purgedSince(db, 0);
        const purged = (workId: string, at: number) => {
          if (!hasPurges) return false;
          const boundary = boundaries.ofInputs(workId);
          return boundary.length === 0 || isPurged(db, boundary, at);
        };
        const opened = openedPullIndex(db);
        const pulls = new Map<string, ReturnType<typeof pullResult>>();
        const readPull = (id: string) => {
          const found =
            pulls.get(id) ?? pullResult(db, id, opened.isManaged(id), purged);
          pulls.set(id, found);
          return found;
        };
        const rows = launches(db, since)
          .filter((row) => !purged(row.work_id, Number(row.started)))
          .map((row) => attemptRecord(db, row, opened.pullOf, readPull));
        return {
          schema: "jig-model-performance/v1",
          sinceMs: since,
          rows: group(rows),
        };
      }),
  };
}
