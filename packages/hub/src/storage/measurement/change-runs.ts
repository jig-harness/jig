// Scope: which attempts a merged pull request took, and what is known of each. An
// attempt counts for one change alone: an issue's own for the pull request that
// it led to, and for a later one when that was closed without a merge.
import { sql } from "drizzle-orm/sql";
import { TOOL_IDS } from "@jig/protocol/agent-tools";
import { byCodeUnit } from "../../core/source-bindings/checkpoint.ts";
import { CLAIM_FACTS, HOST_PACKAGES } from "../claim-facts.ts";
import { first, type Queries } from "../connection.ts";
import { openedByIndex } from "../publication.ts";
import {
  CONFIGURED_MERGE_ACTOR,
  TAKEOVER_FAMILY,
  takenFor,
  takeoverOfWork,
} from "../pull-takeover.ts";
import { parseStoredJson } from "../records.ts";
import { latestEvent } from "../source-events.ts";
import { sourceItemOf } from "../work-id.ts";
import type { ChangeRun, Purpose } from "./change-record.ts";
import { type Fields, fields, nonNegative } from "./model.ts";
import { readable } from "./kept-names.ts";
import { dayOf } from "./periods.ts";
import { RUN_RECORD, runRecordIn } from "./run-record.ts";
import { keptModel } from "./run-words.ts";
import type { Openings } from "./samples.ts";

export interface Attempt {
  readonly workId: string;
  readonly attempt: number;
}
interface Granted extends Attempt {
  readonly grantedAtMs: number;
}

const listed = (values: readonly string[]) =>
  sql`(SELECT value FROM json_each(${JSON.stringify(values)}))`;

/** How each of these pull requests stands and when it ended, as far as its item
 * says. */
function endsOf(tx: Queries, pullIds: readonly string[]) {
  const ends = new Map<string, { state: string | null; atMs: number }>();
  for (const pullId of new Set(pullIds)) {
    const ref = sourceItemOf(pullId);
    const row =
      ref &&
      first<{ source_state: string | null; closed_ms: bigint | null }>(
        tx,
        sql`SELECT source_state,closed_ms FROM source_item WHERE p=${ref.partition} AND item=${ref.item}`,
      );
    ends.set(pullId, {
      state: row?.source_state ?? null,
      atMs: Number(row?.closed_ms ?? Number.POSITIVE_INFINITY),
    });
  }
  return ends;
}

/** When a pull request was handed over for the work that it stands for now. */
function takenAt(tx: Queries, pullId: string): number {
  const ref = sourceItemOf(pullId);
  const event =
    ref && latestEvent(tx, ref.partition, TAKEOVER_FAMILY, ref.item);
  return event?.occurredAtMs ?? 0;
}

/** The attempts of one issue and the pull requests that they led to. */
function pullsOfIssue(tx: Queries, issue: string) {
  const attempts = attemptsOf(tx, [issue]);
  const opened = openedByIndex(tx, [issue]).toSorted(
    (a, b) => a.attempt - b.attempt || byCodeUnit(a.pullId, b.pullId),
  );
  const taken = takenFor(tx, issue)
    .filter(({ actor }) => actor !== CONFIGURED_MERGE_ACTOR)
    .map(({ pullId }) => ({ pullId, atMs: takenAt(tx, pullId) }))
    .sort((a, b) => a.atMs - b.atMs || byCodeUnit(a.pullId, b.pullId));
  const ends = endsOf(
    tx,
    [...opened, ...taken].map(({ pullId }) => pullId),
  );
  return {
    attempts,
    opened,
    /** In the order in which they were handed over. */
    taken,
    isClosed: (pullId: string) => ends.get(pullId)?.state === "closed",
    isOverAt: (pullId: string, atMs: number) =>
      (ends.get(pullId)?.atMs ?? atMs) < atMs,
  };
}
type IssuePulls = ReturnType<typeof pullsOfIssue>;

/** The pull request that an attempt counts for: the next one that wasn't closed
 * without a merge. After the last opening it is the next one that was handed over
 * for the issue, or else the last, unless that was merged before. */
function ownerOf(
  { attempt, grantedAtMs }: Omit<Granted, "workId">,
  { opened, isClosed, isOverAt, taken }: IssuePulls,
): string | undefined {
  const isLeft = ({ pullId }: { readonly pullId: string }) => !isClosed(pullId);
  const handed = taken.filter(
    (one) => isLeft(one) && !isOverAt(one.pullId, grantedAtMs),
  );
  const next =
    opened.find((pull) => pull.attempt >= attempt && isLeft(pull)) ??
    handed.find(({ atMs }) => atMs >= grantedAtMs) ??
    handed.at(-1);
  return next?.pullId;
}

/** The pull request that took the place of one that was closed without a merge:
 * the owner of the attempt that opened it, or of the next one after it was handed
 * over. */
function successorOf(pullId: string, all: IssuePulls): string | undefined {
  const isIt = (one: { readonly pullId: string }) => one.pullId === pullId;
  const opening = all.opened.find(isIt);
  const atMs = all.taken.find(isIt)?.atMs;
  if (!opening && atMs === undefined) return undefined;
  const from = all.attempts.find((one) =>
    opening ? one.attempt === opening.attempt : one.grantedAtMs >= (atMs ?? 0),
  );
  return ownerOf(
    {
      attempt: opening?.attempt ?? from?.attempt ?? Number.POSITIVE_INFINITY,
      grantedAtMs: (opening ? from?.grantedAtMs : atMs) ?? 0,
    },
    all,
  );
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

/** The issues that a pull request stands for: those of the attempts that opened it
 * and the one that it was handed over for. */
export const issuesOfPull = (
  tx: Queries,
  pullId: string,
  openings: Openings,
): readonly string[] => {
  const issue = readable(() => takeoverOfWork(tx, pullId)?.issue);
  return [...new Set([...openings(pullId), ...(issue ? [issue] : [])])]
    .filter((workId) => !workId.startsWith("pull:"))
    .sort(byCodeUnit);
};

/** The attempts of a merged pull request, also those of one that it replaced. One
 * that was closed for several issues counts for the successor in the first.
 * `isShared` says that an attempt that opened it counts for another one. */
export function attemptsOfChange(
  tx: Queries,
  pullId: string,
  issues: readonly string[],
  openings: Openings,
): { readonly attempts: readonly Attempt[]; readonly isShared: boolean } {
  const known = new Map<string, IssuePulls>();
  const pullsOf = (issue: string) => {
    const all = known.get(issue) ?? pullsOfIssue(tx, issue);
    known.set(issue, all);
    return all;
  };
  const isReplaced = (closed: string) =>
    issuesOfPull(tx, closed, openings)
      .map((issue) => successorOf(closed, pullsOf(issue)))
      .find((successor) => successor !== undefined) === pullId;
  const pulls = new Set([pullId]);
  const own: Attempt[] = [];
  let isShared = false;
  for (const issue of issues) {
    const all = pullsOf(issue);
    const mine = all.attempts.filter((one) => ownerOf(one, all) === pullId);
    own.push(...mine);
    isShared ||= all.opened.some(
      (one) =>
        one.pullId === pullId &&
        !mine.some(({ attempt }) => attempt === one.attempt),
    );
    for (const { pullId: other } of [...all.opened, ...all.taken])
      if (all.isClosed(other) && isReplaced(other)) pulls.add(other);
  }
  return { attempts: [...own, ...attemptsOf(tx, [...pulls])], isShared };
}

const keyOf = ({ workId, attempt }: Attempt) => `${attempt} ${workId}`;

interface Launch {
  readonly target: Fields | undefined;
  readonly startedAtMs: number | null;
  readonly exitedAtMs: number | null;
  readonly sentAtMs: number;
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
export function firstStarts(all: readonly Attempt[]) {
  const issues = all.filter(({ workId }) => workId.startsWith("issue:"));
  const firsts = new Map<string, Attempt>();
  for (const one of issues.length > 0 ? issues : all)
    if (!firsts.has(one.workId)) firsts.set(one.workId, one);
  const keys = new Set([...firsts.values()].map(keyOf));
  return (one: Attempt): boolean => keys.has(keyOf(one));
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
  const isFirst = firstStarts(attempts);
  return attempts.flatMap((one) => {
    const key = keyOf(one);
    const launch = launches.get(key);
    const report = reports.get(key);
    // The Hub's own clock says when it was sent. A host's clock can be days ahead,
    // and a purge would then pass the run by.
    const atMs = report?.atMs ?? launch?.sentAtMs;
    if (atMs === undefined) return [];
    const run = {
      workId: one.workId,
      attempt: one.attempt,
      dayMs: dayOf(atMs),
      ...stated({
        ...durationsOf(launch, endMs),
        purpose: purposeOf(launch?.target?.workflow, rounds.get(key)),
        ...routeOf(launch?.target),
        ...saidOf(report),
        ...(isFirst(one) ? startOf(tx, one) : {}),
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
