// Scope: since when a managed pull waits for something that no read of its own
// ends: a check that is red on the base, a check that an agent found outside
// the change, or a comparison that a machine refused. The hour counts for one
// head, one base commit and one run of the check, and then a person is told.
import { isDeepStrictEqual } from "node:util";
import { sql } from "drizzle-orm/sql";
import {
  type DriveRound,
  REPAIR_READ_BOUND_MS,
  type RoundDecision,
  type RoundFacts,
  type StandingCheck,
  type StandingWait,
  standingChecks,
} from "../drives/round.ts";
import { first, type Queries, storedInteger } from "./connection.ts";
import { goesOn } from "./ended-waits.ts";
import type { WaitsBefore } from "./pull-waits.ts";
import { openPullsWithLatest } from "./readiness-attempt.ts";
import { readSpeaksUntil } from "./round-waits.ts";
import { canonicalJson, jsonOrNone } from "./records.ts";
import { appendEvent, latestEvent } from "./source-events.ts";
import type { SourceItemRef } from "./source-model.ts";

export const STANDING_WAIT = "round-standing-wait";

/** One run that the pull waits for, or the refused comparison itself. */
interface Waiting {
  readonly check: StandingCheck | null;
  readonly since: number;
  /** Since when the first of the pulls that wait for this check of the base
   * waits. They share it, so one card speaks for all of them. */
  readonly episode: number;
}

interface Standing {
  readonly reason: StandingWait;
  readonly headSha: string;
  readonly baseSha: string;
  readonly baseBranch: string | null;
  readonly waits: readonly Waiting[];
  /** Since when the pull waits for this without a break, where none of these
   * waits says so: another commit or run begins those anew. */
  readonly began?: number;
}

const REASONS: Readonly<Record<StandingWait, true>> = {
  "base-red": true,
  "unrelated-check": true,
  "comparison-refused": true,
  "conflict-gone": true,
};
const isStanding = (reason: string): reason is StandingWait =>
  Object.hasOwn(REASONS, reason);
const isWholeComparison = (reason: StandingWait) =>
  reason === "comparison-refused" || reason === "conflict-gone";

function standingOf(db: Queries, ref: SourceItemRef) {
  const event = latestEvent(db, ref.partition, STANDING_WAIT, ref.item);
  if (!event) return undefined;
  const { version: _version, ...body } = event.body;
  return { revision: event.revision, body: body as unknown as Standing };
}

/** What the kept record of a wait calls these. A refused comparison has none. */
const KEPT_REASON = {
  "base-red": "base-red",
  "unrelated-check": "checks",
} as const;
const keptReason = (reason: StandingWait) =>
  reason === "base-red" || reason === "unrelated-check"
    ? KEPT_REASON[reason]
    : undefined;

const startOf = ({ began, waits }: Standing) =>
  began ?? Math.min(...waits.map(({ since }) => since));

/** Since when the pull waits for a check that no change of its own repairs. */
export function standingStretch(db: Queries, ref: SourceItemRef) {
  const known = standingOf(db, ref)?.body;
  const reason = known && keptReason(known.reason);
  const sinceMs = known && startOf(known);
  return reason && Number.isSafeInteger(sinceMs)
    ? { reason, sinceMs: Number(sinceMs) }
    : undefined;
}

/** The same wait with its start before this comparison and these runs. */
function withStart(
  now: Standing | undefined,
  known: Standing | undefined,
  { open, atMs }: WaitsBefore,
): Standing | undefined {
  const reason = now && keptReason(now.reason);
  if (!reason) return now;
  const { began: _began, ...rest } = now;
  const wait = open[reason];
  const isSameRun =
    known?.reason === now.reason &&
    now.waits.some(({ check, since }) =>
      known.waits.some(
        (one) => one.since === since && isDeepStrictEqual(one.check, check),
      ),
    );
  return wait &&
    (isSameRun || goesOn(wait, atMs)) &&
    wait.sinceMs !== startOf(rest)
    ? { ...rest, began: wait.sinceMs }
    : rest;
}

/** The facts of a read and what they ask for. */
interface Decided {
  readonly facts: RoundFacts;
  readonly decision: RoundDecision;
}

type Comparison = Pick<DriveRound, "headSha" | "baseSha" | "baseBranch">;

const isSameComparison = (known: Standing, pull: Comparison) =>
  known.headSha === pull.headSha &&
  known.baseSha === pull.baseSha &&
  known.baseBranch === (pull.baseBranch ?? null);

/** Since when another open pull of the repository waits for this check of the
 * same base branch. */
function sharedEpisode(
  db: Queries,
  ref: SourceItemRef,
  pull: Comparison,
  { name, app }: StandingCheck,
): number | undefined {
  const episode = first<{ at: bigint | null }>(
    db,
    sql`SELECT min(CAST(json_extract(w.value,'$.episode') AS INTEGER)) AS at
      FROM ${openPullsWithLatest(STANDING_WAIT)}
      CROSS JOIN json_each(e.body,'$.waits') AS w
      WHERE h.p=${ref.partition} AND i.source_state='open' AND i.item<>${ref.item}
        AND json_extract(e.body,'$.reason')='base-red'
        AND json_extract(e.body,'$.baseBranch')=${pull.baseBranch ?? null}
        AND json_extract(w.value,'$.check.name')=${name}
        AND coalesce(json_extract(w.value,'$.check.app'),'')=${app ?? ""}`,
  )?.at;
  return episode == null
    ? undefined
    : storedInteger(episode, "start of a red base");
}

/** What still holds of a wait after a read that decided something else first,
 * such as a review to answer. The hour and the card stay those of one run. */
function stillWaiting(
  facts: RoundFacts,
  prior: Standing | undefined,
): Standing | undefined {
  if (!prior || isWholeComparison(prior.reason)) return prior;
  const checks = standingChecks(facts, prior.reason);
  if (!checks) return prior;
  const waits = prior.waits.filter(({ check }) =>
    checks.some((one) => isDeepStrictEqual(one, check)),
  );
  return waits.length ? { ...prior, waits } : undefined;
}

/** The wait of one run that begins with this read. */
function beginning(
  db: Queries,
  ref: SourceItemRef,
  pull: Comparison,
  reason: StandingWait,
  check: StandingCheck | null,
  nowMs: number,
): Waiting {
  const shared =
    reason === "base-red" && check
      ? sharedEpisode(db, ref, pull, check)
      : undefined;
  return { check, since: nowMs, episode: shared ?? nowMs };
}

/** What the pull waits for after this read. */
function waitingNow(
  db: Queries,
  ref: SourceItemRef,
  { facts, decision }: Decided,
  known: Standing | undefined,
  nowMs: number,
): Standing | undefined {
  const { pull } = facts;
  if (!facts.isOpen) return undefined;
  const prior = known && isSameComparison(known, pull) ? known : undefined;
  if (decision.kind !== "wait" || !isStanding(decision.reason))
    return stillWaiting(facts, prior);
  const { reason } = decision;
  const checks = isWholeComparison(reason)
    ? [null]
    : (standingChecks(facts, reason) ?? []);
  const before = prior?.reason === reason ? prior.waits : [];
  return {
    reason,
    headSha: pull.headSha,
    baseSha: pull.baseSha,
    baseBranch: pull.baseBranch ?? null,
    waits: checks.map(
      (check) =>
        before.find((one) => isDeepStrictEqual(one.check, check)) ??
        beginning(db, ref, pull, reason, check, nowMs),
    ),
  };
}

/** Keep what a whole read of the pull shows it to wait for. Only a change of it
 * is written, and only the current wait is kept. */
export function recordStandingWait(
  db: Queries,
  ref: SourceItemRef,
  read: Decided | undefined,
  nowMs: number,
  /** What the pull waited for until this read. */
  before: WaitsBefore,
): void {
  const known = standingOf(db, ref);
  const now = withStart(
    read && waitingNow(db, ref, read, known?.body, nowMs),
    known?.body,
    before,
  );
  if (isDeepStrictEqual(now, known?.body)) return;
  if (now)
    appendEvent(db, {
      partition: ref.partition,
      family: STANDING_WAIT,
      entity: ref.item,
      binding: ref.item,
      occurredAtMs: nowMs,
      body: { ...now },
    });
  if (known) dropUntil(db, ref, known.revision);
}

const dropUntil = (db: Queries, ref: SourceItemRef, revision: number) =>
  db.run(sql`DELETE FROM event_record WHERE p=${ref.partition}
    AND family=${STANDING_WAIT} AND entity=${ref.item}
    AND revision<=${revision}`);

/** The pull is closed or merged, so it waits for nothing. */
export function endStandingWait(db: Queries, ref: SourceItemRef): void {
  const known = latestEvent(db, ref.partition, STANDING_WAIT, ref.item);
  if (known) dropUntil(db, ref, known.revision);
}

/** The stored wait that this decision goes on with, for the same comparison. A
 * gap between two reads keeps it in view. */
function standingFor(
  db: Queries,
  ref: SourceItemRef,
  pull: Comparison,
  decision: RoundDecision,
): Standing | undefined {
  if (decision.kind !== "wait") return undefined;
  const { reason } = decision;
  if (reason !== "evidence" && !isStanding(reason)) return undefined;
  const known = standingOf(db, ref)?.body;
  return known &&
    isSameComparison(known, pull) &&
    (reason === "evidence" || reason === known.reason)
    ? known
    : undefined;
}

/** The hand-over to a person of a wait that stood for its hour while the Hub
 * read the pull. */
export function standingHandoff(
  db: Queries,
  ref: SourceItemRef,
  pull: Comparison,
  decision: RoundDecision,
  nowMs: number,
): RoundDecision | undefined {
  const known = standingFor(db, ref, pull, decision);
  if (!known) return undefined;
  const readUntilMs = readSpeaksUntil(db, ref, pull.headSha) ?? 0;
  const due = known.waits.filter(
    ({ since }) => since + REPAIR_READ_BOUND_MS <= Math.min(nowMs, readUntilMs),
  );
  if (!due.length) return undefined;
  return {
    kind: "person",
    reason: "wait-expired",
    waitingFor: known.reason,
    deadlineAtMs:
      Math.min(...due.map(({ since }) => since)) + REPAIR_READ_BOUND_MS,
    baseBranch: known.baseBranch,
    checks: due.flatMap(({ check, episode }) => {
      if (!check) return [];
      const { name, app } = check;
      return [
        { name, app, sharedDeadlineAtMs: episode + REPAIR_READ_BOUND_MS },
      ];
    }),
  };
}

/** When these waits reach a person, for Work and Inbox to wake without another
 * read of the forge. */
export function standingWaitDeadlinesAfter(fromMs: number) {
  const since = sql`CAST(json_extract(w.value,'$.since') AS INTEGER)`;
  const body = jsonOrNone(sql`e.body`);
  return sql`
    SELECT i.p AS partition,i.item,${since}+${REPAIR_READ_BOUND_MS} AS at
    FROM ${openPullsWithLatest(STANDING_WAIT)}
    CROSS JOIN json_each(${body},'$.waits') AS w
    WHERE h.p>='repo:' AND h.p<'repo;' AND i.source_state='open'
      AND ${since}>${fromMs - REPAIR_READ_BOUND_MS}
      AND i.head_sha=json_extract(${body},'$.headSha')
  `;
}

/** What makes the card about a check of the base branch the same one for every
 * pull that waits for it. */
export const sharedCheckKey = (
  repoId: string,
  baseBranch: string | null,
  check: { name: string; app: string | null; sharedDeadlineAtMs: number },
): string =>
  canonicalJson([
    repoId,
    baseBranch,
    check.app,
    check.name,
    check.sharedDeadlineAtMs,
  ]);
