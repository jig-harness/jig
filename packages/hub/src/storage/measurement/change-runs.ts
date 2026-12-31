// Scope: which attempts a merged pull request took, and what is known of each. An
// attempt counts for one change alone: an issue's own for the pull request that
// it led to, and for a later one when that was closed without a merge.
import { sql } from "drizzle-orm/sql";
import { TOOL_IDS } from "@jig/protocol/agent-tools";
import { byCodeUnit } from "../../core/source-bindings/checkpoint.ts";
import { CLAIM_FACTS, HOST_PACKAGES } from "../claim-facts.ts";
import { first, type Queries } from "../connection.ts";
import { type OpenedPull, openedByIndex } from "../publication.ts";
import {
  CONFIGURED_MERGE_ACTOR,
  TAKEOVER_FAMILY,
  takenFor,
} from "../pull-takeover.ts";
import { parseStoredJson } from "../records.ts";
import { latestEvent } from "../source-events.ts";
import { sourceItemOf } from "../work-id.ts";
import type { ChangeRun, Purpose } from "./change-record.ts";
import { type Fields, fields, nonNegative } from "./model.ts";
import { dayOf } from "./periods.ts";
import { RUN_RECORD, runRecordIn } from "./run-record.ts";
import { keptModel } from "./run-words.ts";

export interface Attempt {
  readonly workId: string;
  readonly attempt: number;
}
interface Granted extends Attempt {
  readonly grantedAtMs: number;
}

const listed = (values: readonly string[]) =>
  sql`(SELECT value FROM json_each(${JSON.stringify(values)}))`;

/** How each of these pull requests stands, as far as its item says. */
function statesOf(tx: Queries, pullIds: readonly string[]) {
  const states = new Map<string, string | null>();
  for (const pullId of new Set(pullIds)) {
    const ref = sourceItemOf(pullId);
    const row =
      ref &&
      first<{ source_state: string | null }>(
        tx,
        sql`SELECT source_state FROM source_item WHERE p=${ref.partition} AND item=${ref.item}`,
      );
    states.set(pullId, row?.source_state ?? null);
  }
  return states;
}

/** When a pull request was handed over for the work that it stands for now. */
function takenAt(tx: Queries, pullId: string): number {
  const ref = sourceItemOf(pullId);
  const event =
    ref && latestEvent(tx, ref.partition, TAKEOVER_FAMILY, ref.item);
  return event?.occurredAtMs ?? 0;
}

/** The pull requests that the attempts of one issue led to. */
function pullsOfIssue(tx: Queries, issue: string) {
  const opened = openedByIndex(tx, [issue]).toSorted(
    (a, b) => a.attempt - b.attempt,
  );
  const taken = takenFor(tx, issue)
    .filter(({ actor }) => actor !== CONFIGURED_MERGE_ACTOR)
    .map(({ pullId }) => ({ pullId, atMs: takenAt(tx, pullId) }))
    .sort((a, b) => a.atMs - b.atMs || byCodeUnit(a.pullId, b.pullId));
  const states = statesOf(
    tx,
    [...opened, ...taken].map(({ pullId }) => pullId),
  );
  const isClosed = (pullId: string) => states.get(pullId) === "closed";
  return {
    opened,
    isClosed,
    /** In the order in which they were handed over. */
    taken: taken.filter(({ pullId }) => !isClosed(pullId)),
  };
}

/** The pull request that an attempt counts for: the next one that wasn't closed
 * without a merge. After the last opening it is the next one that was handed over
 * for the issue, or else the last. */
function ownerOf(
  { attempt, grantedAtMs }: Granted,
  { opened, isClosed, taken }: ReturnType<typeof pullsOfIssue>,
): string | undefined {
  const next =
    opened.find((pull) => pull.attempt >= attempt && !isClosed(pull.pullId)) ??
    taken.find(({ atMs }) => atMs >= grantedAtMs) ??
    taken.at(-1);
  return next?.pullId;
}

const attemptsOf = (tx: Queries, workIds: readonly string[]): Granted[] =>
  tx
    .all<{ work_id: string; attempt_no: bigint; granted_ms: bigint }>(
      sql`SELECT work_id,attempt_no,granted_ms FROM attempt WHERE p='work' AND work_id IN ${listed(workIds)}`,
    )
    .map(({ work_id: workId, attempt_no, granted_ms }) => ({
      workId,
      attempt: Number(attempt_no),
      grantedAtMs: Number(granted_ms),
    }))
    .sort((a, b) => byCodeUnit(a.workId, b.workId) || a.attempt - b.attempt);

/** The attempts of a merged pull request, also those of one that it replaced. */
export function attemptsOfChange(
  tx: Queries,
  pullId: string,
  issues: readonly string[],
): readonly Attempt[] {
  const pulls = new Set([pullId]);
  const own: Attempt[] = [];
  for (const issue of issues) {
    const all = pullsOfIssue(tx, issue);
    const mine = attemptsOf(tx, [issue]).filter(
      (one) => ownerOf(one, all) === pullId,
    );
    own.push(...mine);
    const numbers = new Set(mine.map(({ attempt }) => attempt));
    const isReplaced = ({ attempt, pullId: other }: OpenedPull) =>
      all.isClosed(other) && numbers.has(attempt);
    for (const pull of all.opened.filter(isReplaced)) pulls.add(pull.pullId);
  }
  return [...own, ...attemptsOf(tx, [...pulls])];
}

const keyOf = ({ workId, attempt }: Attempt) => `${attempt} ${workId}`;

interface Launch {
  readonly target: Fields | undefined;
  readonly startedAtMs: number | null;
  readonly exitedAtMs: number | null;
  readonly sentAtMs: number | null;
}

/** What the launches of each attempt say together: its first start, its last end
 * and the route of the last one. One that was never sent started nothing. */
function launchesOf(tx: Queries, workIds: readonly string[]) {
  const found = new Map<string, Launch>();
  for (const row of tx.all<{
    work_id: string;
    attempt_no: bigint;
    target_body: string;
    evidence: string | null;
    consumed_ms: bigint | null;
  }>(
    sql`SELECT work_id,attempt_no,target_body,evidence,consumed_ms FROM effect
      WHERE p='work' AND work_id IN ${listed(workIds)} AND effect_kind='launch'
        AND consumed_ms IS NOT NULL AND status<>'confirmed-absent'
      ORDER BY work_id,attempt_no,consumed_ms,reservation`,
  )) {
    const key = keyOf({ workId: row.work_id, attempt: Number(row.attempt_no) });
    const said = fields(parseStoredJson(row.evidence ?? "null"));
    const before = found.get(key);
    const starts = [
      before?.startedAtMs ?? null,
      nonNegative(said?.startedAtMs),
    ].filter((at) => at !== null);
    const exitedAtMs = nonNegative(fields(said?.appliedProof)?.exitedAtMs);
    found.set(key, {
      target: fields(parseStoredJson(row.target_body)),
      startedAtMs: starts.length > 0 ? Math.min(...starts) : null,
      // The end of an earlier launch says nothing while a later one has none.
      exitedAtMs,
      sentAtMs: before?.sentAtMs ?? Number(row.consumed_ms),
    });
  }
  return found;
}

/** The rounds of repair that the attempts were offered. */
function roundsOf(tx: Queries, workIds: readonly string[]) {
  return new Map(
    tx
      .all<{ work_id: string; attempt_no: bigint; round: string | null }>(
        sql`SELECT r.work_id,r.attempt_no,CASE WHEN json_valid(o.payload) THEN json_extract(o.payload,'$.round') END AS round
          FROM attempt_recovery AS r JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
          WHERE r.p='work' AND r.work_id IN ${listed(workIds)}`,
      )
      .map(({ work_id: workId, attempt_no, round }) => [
        keyOf({ workId, attempt: Number(attempt_no) }),
        fields(parseStoredJson(round ?? "null")),
      ]),
  );
}

const PURPOSES: Readonly<Record<string, Purpose>> = {
  pickup: "first-version",
  "conflict.resolve": "conflict",
  "review.respond": "review",
  "ci.repair": "checks",
  "followup.execute": "follow-up",
};
const hasSome = (value: unknown) => Array.isArray(value) && value.length > 0;

/** What a run was for. The launch names one task, while the offer has every
 * comment and check that the round was given. */
function purposeOf(
  workflow: unknown,
  round: Fields | undefined,
): Purpose | undefined {
  const task = round?.task ?? workflow;
  const purpose =
    typeof task === "string" && Object.hasOwn(PURPOSES, task)
      ? PURPOSES[task]
      : undefined;
  const isBoth =
    (purpose === "review" || purpose === "checks") &&
    hasSome(round?.points) &&
    hasSome(round?.checks);
  return isBoth ? "review-and-checks" : purpose;
}

const TIERS: readonly unknown[] = ["simple", "standard", "complex"];
const EFFORTS: readonly unknown[] = ["low", "medium", "high", "max"];
const oneOf = (known: readonly unknown[], value: unknown) =>
  known.includes(value) ? value : undefined;

/** The route without a name that somebody made up. */
function routeOf(target: Fields | undefined) {
  const { runner, tier, effort, metered } = fields(target?.route) ?? {};
  return {
    tool:
      typeof runner === "string"
        ? (TOOL_IDS.find((id) => id === runner) ?? "other")
        : undefined,
    model:
      typeof target?.model === "string" ? keptModel(target.model) : undefined,
    tier: oneOf(TIERS, tier),
    effort: oneOf(EFFORTS, effort),
    metered: metered === true ? true : undefined,
  };
}

/** What was in force at a claim, with the packages in place of the number of the
 * host's word, which leads nowhere once that word has gone. */
function startOf(tx: Queries, { workId, attempt }: Attempt) {
  const row = first<{ at: bigint; body: string; packages: string | null }>(
    tx,
    sql`SELECT c.occurred_ms AS at,c.body,(SELECT w.body FROM attempt AS a JOIN event_record AS w
        ON w.p='directory' AND w.family=${HOST_PACKAGES} AND w.entity=a.host_id
          AND w.revision=CASE WHEN json_valid(c.body) THEN json_extract(c.body,'$.hostPackages') END
        WHERE a.p='work' AND a.work_id=c.entity AND a.attempt_no=c.revision) AS packages
      FROM event_record AS c WHERE c.p='work' AND c.family=${CLAIM_FACTS}
        AND c.entity=${workId} AND c.revision=${attempt}`,
  );
  const body = fields(parseStoredJson(row?.body ?? "null"));
  if (!row || body?.version !== 1) return {};
  const {
    version: _version,
    hostPackages: _word,
    replaced: _mark,
    ...start
  } = body;
  const packages = fields(parseStoredJson(row.packages ?? "null"))?.packages;
  return {
    start: { ...start, ...(fields(packages) && { packages }) },
    startDayMs: dayOf(Number(row.at)),
  };
}

function reportsOf(tx: Queries, workIds: readonly string[]) {
  return new Map(
    tx
      .all<{
        entity: string;
        revision: bigint;
        binding: string;
        body: string;
        occurred_ms: bigint;
      }>(
        sql`SELECT entity,revision,binding,body,occurred_ms FROM event_record
          WHERE p='work' AND family=${RUN_RECORD} AND entity IN ${listed(workIds)}`,
      )
      .map((row) => [
        keyOf({ workId: row.entity, attempt: Number(row.revision) }),
        { atMs: Number(row.occurred_ms), kept: runRecordIn(row) },
      ]),
  );
}

/** The parts that somebody stated. */
const stated = (parts: Readonly<Record<string, unknown>>) =>
  Object.fromEntries(
    Object.entries(parts).filter(([, value]) => value !== undefined),
  );

/** The first attempt of each issue, or of the pull request when it has none. */
function firstStarts(all: readonly Attempt[]): ReadonlySet<string> {
  const issues = all.filter(({ workId }) => workId.startsWith("issue:"));
  const firsts = new Map<string, Attempt>();
  for (const one of issues.length > 0 ? issues : all)
    if (!firsts.has(one.workId)) firsts.set(one.workId, one);
  return new Set([...firsts.values()].map(keyOf));
}

export interface KnownRun {
  readonly run: ChangeRun;
  /** The repositories that its own row names. */
  readonly names: readonly string[];
}

type Report = NonNullable<ReturnType<ReturnType<typeof reportsOf>["get"]>>;

/** What its own row has of a run. */
function saidOf(report: Report | undefined) {
  if (!report) return {};
  const record = report.kept?.record;
  return {
    reports: record?.reports.map(({ atMs: _at, ...rest }) => rest),
    isLess:
      !record || record.more || record.lost || record.isPartial
        ? true
        : undefined,
  };
}

/** How long before the end of the change a run began, and how long it ran. */
function durationsOf(launch: Launch | undefined, endMs: number) {
  const { startedAtMs = null, exitedAtMs = null } = launch ?? {};
  if (startedAtMs === null) return {};
  return {
    beforeEndMs: endMs - startedAtMs,
    ranMs:
      exitedAtMs === null
        ? undefined
        : (nonNegative(exitedAtMs - startedAtMs) ?? undefined),
  };
}

/** What is known of each attempt that ran, or may have. */
export function runsOf(
  tx: Queries,
  attempts: readonly Attempt[],
  endMs: number,
): readonly KnownRun[] {
  const workIds = [...new Set(attempts.map(({ workId }) => workId))];
  if (workIds.length === 0) return [];
  const launches = launchesOf(tx, workIds);
  const rounds = roundsOf(tx, workIds);
  const reports = reportsOf(tx, workIds);
  const firsts = firstStarts(attempts);
  return attempts.flatMap((one) => {
    const key = keyOf(one);
    const launch = launches.get(key);
    const report = reports.get(key);
    const atMs = report?.atMs ?? launch?.startedAtMs ?? launch?.sentAtMs;
    if (atMs === undefined || atMs === null) return [];
    const run = {
      workId: one.workId,
      attempt: one.attempt,
      dayMs: dayOf(atMs),
      ...stated({
        ...durationsOf(launch, endMs),
        purpose: purposeOf(launch?.target?.workflow, rounds.get(key)),
        ...routeOf(launch?.target),
        ...saidOf(report),
        ...(firsts.has(key) ? startOf(tx, one) : {}),
      }),
    } as ChangeRun;
    return [{ run, names: report?.kept?.names ?? [] }];
  });
}

/** A run with what an earlier look knew of it, where this one can't say. */
export function withKnown(run: ChangeRun, held: ChangeRun | undefined) {
  if (!held) return run;
  const isKeptReport = !run.reports && held.reports !== undefined;
  return {
    ...held,
    ...run,
    ...(isKeptReport ? { dayMs: held.dayMs } : {}),
  };
}

export const isSameAttempt = (one: Attempt, other: Attempt) =>
  one.workId === other.workId && one.attempt === other.attempt;
