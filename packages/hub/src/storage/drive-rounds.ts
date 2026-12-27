import { itemFacts, lacks } from "./item-facts.ts";
import { configuredReviewer } from "../core/reviewer-health.ts";
import { reviewerHold } from "./reviewer-health.ts";
// Scope: what the database knows of the repair rounds of one pull request that
// the Hub's own work opened or that an owner handed over. A round is an attempt
// on the pull request itself, so its attempt number is the number of the round.
import type {
  PullReadinessFacts,
  ReviewPoint,
} from "../core/pull-readiness.ts";
import {
  conflictBase,
  type DriveRound,
  nextRound,
  REPAIR_READ_BOUND_MS,
  repairedItself,
  type RepairPlace,
  repairPlace,
  reviewEvidenceAt,
  type RoundDecision,
  type RoundFacts,
  type RoundWait,
  roundsLike,
} from "../drives/round.ts";
import { type SQL, sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";
import { publisherBasePending } from "./base-mergeability.ts";
import { stageOfRound } from "./host-stages.ts";
import type { RepairServing } from "./host-load.ts";
import { holdsWork } from "./lapse.ts";
import {
  type Opening,
  answeredPoints,
  madeEffect,
  matchesOpeningBase,
  openedPullEffect,
  openedPullNumber,
  opensPull,
  opensPullInRepo,
  type SharedPullOpenings,
} from "./publication.ts";
import {
  lastReadAtMs,
  readinessFacts,
  recordedVerdict,
  wasSeenStoppedSince,
} from "./pull-readiness.ts";
import { failedCommitChecks } from "./source-checks.ts";
import {
  earlierLineHold,
  takenNumbers,
  type Takeover,
  takeoverOf,
  takeoverOfWork,
} from "./pull-takeover.ts";
import { canonicalJson, parseStoredJson, repoPartition } from "./records.ts";
import {
  lastSourceIneligibleAt,
  pullRepositoryId,
  repoHoldLabels,
  SOURCE_INELIGIBLE_COOLDOWN_MS,
} from "./repo-hold-labels.ts";
import { sourceItemOperations } from "./source-items.ts";
import type { SourceItemRef, SourceItemView } from "./source-model.ts";
import { RELEASED_BEFORE_START } from "./unstarted.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";
import {
  type HeldBack,
  heldBackAt,
  type Holding,
  hasHoldLabel,
  holdOf,
  recordHeldBack,
} from "./held-back.ts";
import {
  type AskedRoundView,
  askedOneMoreRoundAt,
  newestAskedRound,
  oneMoreRoundId,
} from "./one-more-round.ts";
import {
  clearedConflict,
  observedPlaceWait,
  recordPlaceWait,
  roundWaitHandoff,
} from "./round-waits.ts";
import { recordStandingWait, standingHandoff } from "./standing-waits.ts";

/** How long a row says what came of a request for one more round. */
const DAY_MS = 86_400_000;

/** An effect that may still act, or whose end only a person can say. */
const UNSETTLED = sql.raw(
  "status IN ('possibly-started','running','possibly-sent','escalated')",
);

/** How many rounds in a row may be released before their agent started
 * without counting. A cause that stays, such as a workspace that cannot be set
 * up, would else offer the pull request without end; past this the run counts
 * as started rounds do and reaches a person at the round limits. */
const FREE_UNSTARTED_ROUNDS = 3;

/** The rounds that count. A release before its agent started is free, unless
 * it belongs to a run of such releases that grew too long. One because GitHub
 * showed the pull held or closed never counts here: `refusedAtSource` bounds
 * those by themselves. */
function countedRounds(
  rounds: readonly EarlierRound[],
): readonly EarlierRound[] {
  const counted: EarlierRound[] = [];
  let run: EarlierRound[] = [];
  const endRun = () => {
    if (run.length >= FREE_UNSTARTED_ROUNDS) counted.push(...run);
    run = [];
  };
  for (const round of rounds) {
    if (round.ineligible || isFreeRound(round)) continue;
    if (round.releasedBeforeStart) {
      run.push(round);
      continue;
    }
    endRun();
    counted.push(round);
  }
  endRun();
  return counted;
}

/** How many rounds in a row a host may refuse because GitHub showed it the
 * pull held or closed while the Hub's own reads did not. */
const MAX_SOURCE_REFUSALS = 3;

/** Whether hosts keep refusing this head for a hold or an end that the Hub
 * does not see. The Hub agrees with them once a read of its own shows the pull
 * held or closed, and an agent that started shows that a host saw neither: the
 * count begins again after both, so a hold that ended keeps nothing back. */
function refusedAtSource(
  db: Queries,
  ref: SourceItemRef,
  rounds: readonly EarlierRound[],
  headSha: string,
): boolean {
  const refusals = rounds
    .slice(rounds.findLastIndex((round) => !round.releasedBeforeStart) + 1)
    .filter(({ ineligible, round }) => ineligible && round.headSha === headSha);
  const earliest = refusals.at(-MAX_SOURCE_REFUSALS);
  return !!earliest && !wasSeenStoppedSince(db, ref, earliest.grantedAtMs);
}

/** The attempts that a request for one more round may name and still stand: the
 * newest, and each one after which every round was released before its agent
 * started. Such releases after the request end it at the bounds that hold for
 * other rounds. What came before the request does not count against it. */
function attemptsAskedAfter(
  rounds: readonly EarlierRound[],
): readonly number[] {
  const attempts = [newestAttemptOf(rounds)];
  let unstarted = 0;
  let refused = 0;
  for (const [index, round] of [...rounds.entries()].reverse()) {
    if (!round.releasedBeforeStart) break;
    if (round.ineligible) refused += 1;
    else if (!isFreeRound(round)) unstarted += 1;
    if (unstarted >= FREE_UNSTARTED_ROUNDS || refused >= MAX_SOURCE_REFUSALS)
      break;
    attempts.push(rounds[index - 1]?.attempt ?? 0);
  }
  return attempts;
}

const isFreeRound = (r: EarlierRound) => r.unfunded || r.conflictGone;

interface EarlierRound {
  readonly attempt: number;
  readonly grantedAtMs: number;
  readonly round: DriveRound;
  readonly unrelatedChecks: readonly string[];
  readonly comparisonRefused: boolean;
  /** Pre-launch merge-tree confirmed the reported conflict is gone. */
  readonly conflictGone: boolean;
  /** A release before its agent started, so it was no round at all. */
  readonly releasedBeforeStart: boolean;
  /** Such a release because GitHub showed the pull held or closed. */
  readonly ineligible: boolean;
  /** Such a release because the agent's account had no budget left. The hosts
   * pass over the account until it has, which bounds these. */
  readonly unfunded: boolean;
}

function storedUnrelatedChecks(value: unknown): readonly string[] {
  const parsed = typeof value === "string" ? parseStoredJson(value) : value;
  return Array.isArray(parsed)
    ? parsed
        .filter(
          (name): name is string =>
            typeof name === "string" && name.length > 0 && name.length <= 128,
        )
        .slice(0, 64)
    : [];
}

function earlierRounds(db: Queries, workId: string): readonly EarlierRound[] {
  if (lacks(db, workId, "attempt")) return [];
  return db
    .all<{
      attempt_no: bigint;
      granted_ms: bigint;
      round: string;
      moved: bigint | null;
      gone: bigint | null;
      unrelated: string | null;
      unstarted: bigint;
      ineligible: bigint;
      unfunded: bigint;
    }>(
      sql`SELECT r.attempt_no,a.granted_ms,json_extract(o.payload,'$.round') AS round,
        json_extract(a.proposal,'$.roundComparisonMoved') AS moved,
        json_extract(a.proposal,'$.roundConflictGone') AS gone,
        json_extract(a.proposal,'$.unrelatedChecks') AS unrelated,
        ${RELEASED_BEFORE_START} AS unstarted,
        (a.terminal='released:source-ineligible') AS ineligible,
        (a.terminal='released:runner-budget-exhausted') AS unfunded
        FROM attempt_recovery AS r
        JOIN attempt AS a ON a.p=r.p AND a.work_id=r.work_id AND a.attempt_no=r.attempt_no
        JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
        WHERE r.p='work' AND r.work_id=${workId} AND json_extract(o.payload,'$.round') IS NOT NULL
        ORDER BY r.attempt_no`,
    )
    .map((row) => ({
      attempt: Number(row.attempt_no),
      grantedAtMs: storedInteger(row.granted_ms, "attempt.granted_ms"),
      round: parseStoredJson(row.round) as DriveRound,
      unrelatedChecks: storedUnrelatedChecks(row.unrelated),
      comparisonRefused: Number(row.moved) === 1,
      conflictGone: row.unstarted === 1n && Number(row.gone) === 1,
      releasedBeforeStart: row.unstarted === 1n,
      ineligible: row.unstarted === 1n && row.ineligible === 1n,
      unfunded: row.unstarted === 1n && row.unfunded === 1n,
    }));
}

const openingFields = sql`e.work_id,lower(json_extract(e.target_body,'$.repo')) AS repo,
  json_extract(e.target_body,'$.headBranch') AS branch,
  json_extract(e.target_body,'$.baseBranch') AS baseBranch`;

/** Read the openings of a repository's open pulls together. A taken-over
 * pull may have no opening effect, and its own record takes precedence. */
export function openRoundCandidates(
  db: Queries,
  forge: string,
  repository: string,
) {
  const partition = repoPartition(forge, repository);
  const open = (number: SQL) => sql`i.p=${partition}
    AND i.item=json_array('pull',CAST(${number} AS INTEGER)) AND i.source_state='open'`;
  const result = new Map<string, Opening[]>();
  const id = (number: string) => `pull:${forge}:${repository}:${number}`;
  for (const { number, ...opening } of db.all<Opening & { number: string }>(
    sql`SELECT DISTINCT ${openedPullNumber} AS number,${openingFields}
      FROM effect AS e CROSS JOIN source_item AS i ON ${open(openedPullNumber)}
      WHERE ${openedPullEffect} AND ${opensPullInRepo(forge, repository)}`,
  )) {
    const key = id(number);
    const entries = result.get(key);
    if (entries) entries.push(opening);
    else result.set(key, [opening]);
  }
  for (const { number } of db.all<{ number: string }>(
    sql`SELECT t.number FROM (${takenNumbers(partition)}) AS t
      CROSS JOIN source_item AS i ON ${open(sql`t.number`)}`,
  )) {
    const key = id(number);
    if (!result.has(key)) result.set(key, []);
  }
  return result;
}

/** The work behind a pull request and the branches it was opened with. */
function openings(
  db: Queries,
  workId: string,
  assumed?: Takeover,
  found?: readonly Opening[],
) {
  const taken = takeoverOfWork(db, workId) ?? assumed;
  if (taken) return [{ ...taken, work_id: taken.issue }];
  return (
    found ??
    itemFacts(db)?.openings.get(workId)?.ways ??
    db.all<Opening>(
      sql`SELECT DISTINCT ${openingFields} FROM effect AS e WHERE ${opensPull(db, workId)}`,
    )
  );
}

/** Whether a round of this pull request began or acted after the last read of
 * it. What was read may then be what the round changed: the next one would
 * start from a head that Jig itself moved, or one that a push was just refused
 * for. One that could not even start would only fail again. */
function changedSince(
  db: Queries,
  workId: string,
  readAtMs: number,
  headSha: string,
  nowMs: number,
): boolean {
  const ineligibleAtMs = lastSourceIneligibleAt(db, workId);
  if (
    ineligibleAtMs !== undefined &&
    ineligibleAtMs >= readAtMs &&
    ineligibleAtMs + SOURCE_INELIGIBLE_COOLDOWN_MS > nowMs
  )
    return true;
  const rows = itemFacts(db)?.work.get(workId);
  if (rows && !rows.effect && !rows.attempt) return false;
  return !!first(
    db,
    sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${workId} AND (consumed_ms>=${readAtMs}
      OR (effect_kind='git.push' AND json_extract(target_body,'$.expectedHeadSha')=${headSha}
        AND ${madeEffect}))
      UNION ALL SELECT 1 FROM attempt AS a WHERE a.p='work' AND a.work_id=${workId} AND a.granted_ms>=${readAtMs}
        AND NOT (json_extract(a.proposal,'$.roundConflictGone') IS 1 AND ${RELEASED_BEFORE_START})
        AND NOT EXISTS (
          SELECT 1 FROM event_record e
          WHERE e.p='work' AND e.family='source-ineligible'
            AND e.entity=a.work_id AND e.revision=a.attempt_no
        ) LIMIT 1`,
  );
}

function managedComparison(
  db: Queries,
  workId: string,
  { partition, item: target }: { partition: string; item: string },
  assumed?: Takeover,
  found?: readonly Opening[],
) {
  const [opening, ...others] = openings(db, workId, assumed, found);
  const item = sourceItemOperations(db).sourceItem(partition, target);
  const { prNumber, headSha, baseSha } = item ?? {};
  if (!opening || others.length || !item || !prNumber || !headSha || !baseSha)
    return undefined;
  const { repo, branch, baseBranch, work_id: origin } = opening;
  if (item.approval?.baseRef !== baseBranch || branch === baseBranch)
    return undefined;
  return {
    item,
    origin,
    pull: { repo, prNumber, branch, headSha, baseSha, baseBranch },
  };
}

function reviewPermissionFields(
  read: Parameters<typeof reviewEvidenceAt>[0] | false | undefined,
  readiness: Parameters<typeof reviewEvidenceAt>[0] | undefined,
  nowMs: number,
) {
  let reviewExpiresAtMs: number | undefined;
  for (const { expiresAtMs } of (read || undefined)?.reviewPermissionPoints ??
    []) {
    if (
      expiresAtMs > nowMs &&
      (reviewExpiresAtMs === undefined || expiresAtMs < reviewExpiresAtMs)
    )
      reviewExpiresAtMs = expiresAtMs;
  }
  return {
    ...(reviewExpiresAtMs === undefined ? {} : { reviewExpiresAtMs }),
    ...(readiness?.reviewPermissionSkipped
      ? { reviewPermissionSkipped: true as const }
      : {}),
  };
}

function decideRound(
  db: Queries,
  ref: SourceItemRef,
  facts: RoundFacts,
  rounds: readonly EarlierRound[],
): RoundDecision {
  const next = nextRound(facts);
  if (next.kind !== "round") return next;
  const { pull, readiness } = facts;
  const refused = rounds.some(
    ({ comparisonRefused, round }) =>
      comparisonRefused &&
      round.headSha === pull.headSha &&
      round.baseSha === pull.baseSha &&
      (round.baseBranch === undefined || round.baseBranch === pull.baseBranch),
  );
  if (refused) return { kind: "wait", reason: "comparison-refused" };
  if (!facts.oneMore && refusedAtSource(db, ref, rounds, pull.headSha))
    return { kind: "person", reason: "refused-at-source" };
  const reviewer = configuredReviewer(readiness?.policy);
  if (
    next.round.task !== "conflict.resolve" &&
    reviewer &&
    reviewerHold(db, ref.partition, pull.baseBranch)?.key === reviewer.key
  )
    return { kind: "wait", reason: "reviewer-silent" };
  return next;
}

type Standing = ReturnType<typeof roundWaitHandoff> & {
  readonly oneMoreRound?: string;
  readonly waitSinceMs?: number;
};

/** When a person asked for the one more round that still stands. */
const standingRequestAt = (
  db: Queries,
  workId: string,
  { ref, facts, rounds }: FoundRound,
  nowMs: number,
): number | undefined =>
  askedOneMoreRoundAt(
    db,
    ref,
    workId,
    facts.pull.headSha,
    attemptsAskedAfter(rounds).map((attempt) =>
      oneMoreRoundId(workId, facts.pull.headSha, attempt),
    ),
    nowMs,
  );

/** The decision, and what a request for one more round names where a person can
 * ask for one: the rounds stopped, and one more could start. Such a request
 * waits for a read of the pull request that began after it. While reads fail no
 * card comes back for it, since a person cannot make up for them. A wait that
 * expired starts again with the request, and its card is back an hour later. */
function decideWithRequest(
  db: Queries,
  workId: string,
  found: FoundRound,
  nowMs: number,
): Standing {
  const { ref, managed, facts, rounds, looks, decision: decided } = found;
  const { headSha } = facts.pull;
  const standing = roundWaitHandoff(db, ref, headSha, decided, nowMs, looks);
  const { decision, since } = standing;
  if (decision.kind !== "person") return standing;
  const oneMoreRound = oneMoreRoundId(workId, headSha, newestAttemptOf(rounds));
  const askedAtMs = standingRequestAt(db, workId, found, nowMs);
  const readByMs =
    askedAtMs === undefined ? 0 : askedAtMs + REPAIR_READ_BOUND_MS;
  if (decision.reason === "wait-expired")
    return nowMs < readByMs
      ? { ...standing, decision: decided }
      : {
          decision: {
            ...decision,
            deadlineAtMs: Math.max(decision.deadlineAtMs, readByMs),
          },
          oneMoreRound,
          ...(since === undefined ? {} : { since, waitSinceMs: since }),
        };
  const beyond = { ...facts, oneMore: true };
  const more = decideRound(db, ref, beyond, rounds);
  if (more.kind !== "round") return standing;
  if (askedAtMs !== undefined) {
    if (lastReadAtMs(db, managed.item) > askedAtMs) return { decision: more };
    if (nowMs < readByMs)
      return {
        decision: { kind: "wait", reason: "evidence" },
        since: askedAtMs,
      };
  }
  return { ...standing, oneMoreRound };
}

const newestAttemptOf = (rounds: readonly EarlierRound[]): number =>
  rounds.at(-1)?.attempt ?? 0;

/** Whether any of these has such a row, or undefined when that isn't known of
 * each of them. */
function knownOfAny(
  db: Queries,
  works: readonly string[],
  row: "openAttempt" | "unsettled",
): boolean | undefined {
  const known = works.map((id) => itemFacts(db)?.work.get(id));
  return known.every((rows) => rows !== undefined)
    ? known.some((rows) => rows[row])
    : undefined;
}

const withoutEarlier = ({
  earlierComparison: _,
  ...tip
}: PullReadinessFacts): PullReadinessFacts => tip;

/** Where no host looks whether an older conflict is real, it says nothing. A
 * conflict round would be due if one looked. */
function afterLook(
  current: PullReadinessFacts | undefined,
  isConflict: boolean,
  looks: () => boolean,
) {
  return current?.earlierComparison && isConflict && !looks()
    ? { readiness: withoutEarlier(current), awaitsLook: !!current.policy }
    : { readiness: current, awaitsLook: false };
}

function roundFactsOf(
  db: Queries,
  workId: string,
  ref: SourceItemRef,
  managed: NonNullable<ReturnType<typeof managedComparison>>,
  counted: readonly EarlierRound[],
  looks: () => boolean,
  nowMs: number,
) {
  const { item, pull, origin } = managed;
  const { headSha } = pull;
  const works = [workId, origin];
  const among = sql`p='work' AND work_id IN (SELECT value FROM json_each(${JSON.stringify(works)}))`;
  const judgment = recordedVerdict(db, item, nowMs);
  const readAtMs = judgment?.checkedAtMs ?? 0;
  const { pullLabels, comparison } = item.families;
  // Without its labels nobody knows whether the pull request is held.
  const isWhole =
    !!pullLabels &&
    !!comparison &&
    pullLabels.revision >= comparison.revision &&
    !publisherBasePending(db, item.partition, item.approval?.baseRef) &&
    !changedSince(db, workId, readAtMs, headSha, nowMs);
  const read = isWhole && readinessFacts(db, item, nowMs);
  const current = read ? reviewEvidenceAt(read, nowMs) : undefined;
  const compared = conflictBase(current, pull.baseSha);
  const cleared = clearedConflict(db, workId, headSha, compared);
  const { readiness, awaitsLook } = afterLook(
    current,
    !!compared && !cleared,
    looks,
  );
  const bound = counted.map(({ round, unrelatedChecks }) => ({
    ...round,
    ...(unrelatedChecks.length ? { unrelatedChecks } : {}),
  }));
  let baseFailedChecks: ReturnType<typeof failedCommitChecks> | undefined;
  const hold = holdOf(
    db,
    workId,
    nowMs,
    judgment,
    readiness?.policy,
    item.labels,
  );
  const facts: RoundFacts = {
    pull,
    isOpen: item.state === "open",
    isDraft: item.isDraft === true,
    held: hold !== undefined,
    elsewhere: heldElsewhere(db, workId, item, nowMs, false),
    working:
      knownOfAny(db, works, "openAttempt") ??
      !!first(
        db,
        sql`SELECT 1 FROM attempt WHERE ${among} AND terminal IS NULL`,
      ),
    unsettled:
      knownOfAny(db, works, "unsettled") ??
      !!first(db, sql`SELECT 1 FROM effect WHERE ${among} AND ${holdsWork}`),
    ...(readiness ? { readiness } : {}),
    ...(cleared ? { conflictCleared: true as const } : {}),
    get baseFailedChecks() {
      baseFailedChecks ??= failedCommitChecks(db, ref.partition, pull.baseSha);
      return baseFailedChecks;
    },
    answered: answeredPoints(db, workId),
    rounds: bound,
  };
  return { facts, read, bound, hold, awaitsLook };
}

function placeOfRound(
  db: Queries,
  ref: SourceItemRef,
  facts: RoundFacts,
  { decision, since }: ReturnType<typeof roundWaitHandoff>,
  lastReadMs: number,
  nowMs: number,
  served: RepairServing,
) {
  const active = repairPlace(facts, decision, 0, nowMs, false);
  if (active) return active;
  if (decision.kind !== "round" && decision.kind !== "wait") return undefined;
  const stage =
    decision.kind === "round" ? stageOfRound(decision.round.task) : undefined;
  if (!served(db, facts.pull.repo, stage, nowMs)) return undefined;
  if (decision.kind === "round") return "round";
  if (lastReadMs <= nowMs - REPAIR_READ_BOUND_MS) return undefined;
  const prior = since === undefined ? observedPlaceWait(db, ref) : undefined;
  const waitSince =
    prior?.body.reason === decision.reason ? prior.occurredAtMs : nowMs;
  return repairPlace(facts, decision, since ?? waitSince, nowMs, true);
}

interface RoundStateOptions {
  readonly assumed?: Takeover;
  readonly openings?: readonly Opening[] | undefined;
  readonly opened?: SharedPullOpenings | undefined;
  readonly served?: RepairServing | undefined;
}

/** What the stored facts of a pull request that this Hub looks after ask for,
 * before any wait of it reaches a person. */
function roundOnFacts(
  db: Queries,
  workId: string,
  nowMs: number,
  { assumed, openings, served }: RoundStateOptions = {},
) {
  const ref = sourceItemOf(workId);
  if (!ref || !workId.startsWith("pull:")) return undefined;
  const managed = managedComparison(db, workId, ref, assumed, openings);
  if (!managed) return undefined;
  const rounds = earlierRounds(db, workId);
  const counted = countedRounds(rounds);
  const { repo } = managed.pull;
  const looks = () => served?.(db, repo, "repair", nowMs, true) ?? true;
  const found = roundFactsOf(db, workId, ref, managed, counted, looks, nowMs);
  const decision = decideRound(db, ref, found.facts, rounds);
  const hasOlderHost = () => served?.(db, repo, "repair", nowMs) ?? false;
  return {
    ref,
    managed,
    rounds,
    counted,
    looks,
    hasOlderHost,
    ...found,
    decision,
  };
}

type FoundRound = NonNullable<ReturnType<typeof roundOnFacts>>;

/** The decision once a wait of it may have reached a person. A wait that only
 * a change from outside ends takes no request for a round. */
function standingOf(
  db: Queries,
  workId: string,
  found: FoundRound,
  nowMs: number,
): Standing {
  const { ref, managed, decision } = found;
  const expired = standingHandoff(db, ref, managed.pull, decision, nowMs);
  return expired
    ? { decision: expired }
    : decideWithRequest(db, workId, found, nowMs);
}

const waitedFor = (decision: Extract<RoundDecision, { reason: string }>) =>
  decision.reason === "wait-expired" ? decision.waitingFor : decision.reason;

/** What holds a round back by this decision. */
function holdingOf(
  db: Queries,
  { ref, facts, rounds, hold, awaitsLook, hasOlderHost }: FoundRound,
  { decision, since, waitSinceMs }: Standing,
): Holding | undefined {
  if (!facts.isOpen) return undefined;
  const at = {
    headSha: facts.pull.headSha,
    attempt: newestAttemptOf(rounds),
  };
  if (hold) {
    const free = decideRound(db, ref, { ...facts, held: false }, rounds);
    if (free.kind === "none") return undefined;
    const isUnread =
      free.kind === "wait" && free.reason === "evidence" && !awaitsLook;
    return { ...at, reason: hold, ...(isUnread ? { isUnread } : {}) };
  }
  if (decision.kind === "none") return undefined;
  if (decision.kind === "round") return { ...at, reason: "due" };
  if (awaitsLook && waitedFor(decision) === "evidence")
    return hasOlderHost()
      ? { ...at, reason: "machines-outdated" }
      : { ...at, reason: "due", isWithoutHost: true };
  return decision.reason === "wait-expired"
    ? {
        ...at,
        reason: decision.waitingFor,
        sinceMs: waitSinceMs ?? decision.deadlineAtMs - REPAIR_READ_BOUND_MS,
      }
    : { ...at, reason: decision.reason, sinceMs: since };
}

/** What holds the rounds back of a pull request that now targets another base
 * branch than the one it was opened or taken over for. */
function otherBase(
  db: Queries,
  workId: string,
  ref: SourceItemRef,
  opened?: SharedPullOpenings,
): Holding | undefined {
  const item = sourceItemOperations(db).sourceItem(ref.partition, ref.item);
  const base = item?.approval?.baseRef;
  return item?.state === "open" &&
    item.headSha &&
    base &&
    !matchesOpeningBase(db, ref, base, opened)
    ? {
        reason: "other-base",
        headSha: item.headSha,
        attempt: newestAttemptOf(earlierRounds(db, workId)),
      }
    : undefined;
}

/** Where the rounds of a pull request stand, or undefined when it is not one
 * that this Hub looks after. With `assumed`, as if it had been taken over. */
export function roundState(
  db: Queries,
  workId: string,
  nowMs: number,
  options: RoundStateOptions = {},
) {
  const found = roundOnFacts(db, workId, nowMs, options);
  return found && stateOfRounds(db, workId, nowMs, options, found);
}

function stateOfRounds(
  db: Queries,
  workId: string,
  nowMs: number,
  { served }: RoundStateOptions,
  found: FoundRound,
  waiting = standingOf(db, workId, found, nowMs),
) {
  const { ref, managed, rounds, counted, facts, read, bound } = found;
  const { decision, since, ...asks } = waiting;
  const task = counted.at(-1)?.round.task;
  const newest = task && { task, number: roundsLike(task, bound) };
  const place =
    served && takeoverOfWork(db, workId)
      ? placeOfRound(
          db,
          ref,
          facts,
          waiting,
          lastReadAtMs(db, managed.item),
          nowMs,
          served,
        )
      : undefined;
  const waitToRecord: RoundWait | null =
    since === undefined &&
    decision.kind === "wait" &&
    decision.reason !== "working"
      ? decision.reason
      : null;
  return {
    ref,
    rounds: rounds.length,
    newestAttempt: newestAttemptOf(rounds),
    ...asks,
    ...reviewPermissionFields(read, facts.readiness, nowMs),
    decision,
    waitToRecord,
    ...(place ? { place } : {}),
    ...(newest ? { newest } : {}),
  };
}

/** Record the decision on a whole pull read, including a wait that began or ended
 * between adoption looks. The repository transaction already owns this item. */
export function observePlaceAfterRead(
  db: Queries,
  ref: SourceItemRef,
  nowMs: number,
  served?: RepairServing,
): void {
  const workId = workIdOf(ref);
  if (!workId) return;
  const found = roundOnFacts(db, workId, nowMs, { served });
  recordStandingWait(db, ref, found, nowMs);
  const waiting = found && standingOf(db, workId, found, nowMs);
  const holding =
    found && waiting
      ? holdingOf(db, found, waiting)
      : otherBase(db, workId, ref);
  recordHeldBack(db, ref, holding, nowMs);
  if (!takeoverOf(db, ref)) return;
  const state = found && stateOfRounds(db, workId, nowMs, {}, found, waiting);
  recordPlaceWait(db, ref, state?.waitToRecord ?? null, nowMs);
}

export interface RoundView {
  /** How many rounds were started. */
  readonly rounds: number;
  readonly decision: RoundDecision;
  /** What a request for one more round names, where a person can ask for it. */
  readonly oneMoreRound?: string;
  /** Since when a wait that expired goes on. */
  readonly waitSinceMs?: number;
  readonly reviewPermissionSkipped?: true;
  readonly reviewExpiresAtMs?: number;
  /** Why a taken-over pull request holds one of the bounded repair places. */
  readonly place?: RepairPlace;
  readonly asked?: AskedRoundView;
  /** What the newest of them does, and its number among those of its kind. */
  readonly newest?: {
    readonly task: DriveRound["task"];
    readonly number: number;
  };
}

export interface PullRounds {
  /** Only for a pull request that the Hub's own work opened. */
  readonly repair?: RoundView;
  /** What has held its next repair round back for an hour or more. */
  readonly heldBack?: HeldBack;
}

/** What keeps a request for one more round of the present commit waiting, or
 * that it ended without a start. */
function waitingRequest(
  db: Queries,
  workId: string,
  found: FoundRound,
  { decision }: Standing,
  askedAtMs: number,
  nowMs: number,
): AskedRoundView["state"] {
  const { managed, facts, hold } = found;
  if (standingRequestAt(db, workId, found, nowMs) === undefined)
    return "unstarted";
  if (hold) return "held";
  if (facts.working) return "other-attempt";
  if (lastReadAtMs(db, managed.item) <= askedAtMs) return "read";
  if (decision.kind === "round") return "machine";
  return decision.kind === "none" ? "not-needed" : "waits";
}

/** What came of the newest request for one more round, for a day. */
function askedRoundOf(
  db: Queries,
  workId: string,
  found: FoundRound,
  waiting: Standing,
  nowMs: number,
): AskedRoundView | undefined {
  const { facts, rounds } = found;
  const asked = newestAskedRound(db, workId);
  if (!asked || !facts.isOpen || nowMs - asked.atMs >= DAY_MS) return undefined;
  const { atMs } = asked;
  const isFor = (headSha: string) =>
    asked.named === oneMoreRoundId(workId, headSha, asked.attempt);
  const first = rounds.find(
    ({ attempt, releasedBeforeStart }) =>
      attempt > asked.attempt && !releasedBeforeStart,
  );
  if (first && isFor(first.round.headSha))
    return first === rounds.at(-1)
      ? { atMs, state: facts.working ? "started" : "ended" }
      : undefined;
  if (asked.isStopped) return { atMs, state: "stopped" };
  return {
    atMs,
    state: isFor(facts.pull.headSha)
      ? waitingRequest(db, workId, found, waiting, atMs, nowMs)
      : "new-commit",
  };
}

/** What Work says of the rounds of a pull request. The takeover still owns its
 * open attempt when the comparison changes. */
export function roundView(
  db: Queries,
  workId: string,
  nowMs: number,
  options: RoundStateOptions,
  newest:
    | { readonly attempt: { number: number; terminal: unknown } }
    | undefined,
): PullRounds {
  const found = roundOnFacts(db, workId, nowMs, options);
  if (found) {
    const waiting = standingOf(db, workId, found, nowMs);
    const {
      ref,
      waitToRecord: _waitToRecord,
      newestAttempt: _newestAttempt,
      ...view
    } = stateOfRounds(db, workId, nowMs, options, found, waiting);
    const heldBack = heldBackAt(db, ref, holdingOf(db, found, waiting), nowMs);
    const asked = askedRoundOf(db, workId, found, waiting, nowMs);
    return {
      repair: { ...view, ...(asked ? { asked } : {}) },
      ...(heldBack ? { heldBack } : {}),
    };
  }
  if (newest?.attempt.terminal === null)
    return takeoverOfWork(db, workId)
      ? {
          repair: {
            rounds: newest.attempt.number,
            decision: { kind: "wait", reason: "working" },
            place: "attempt",
          },
        }
      : {};
  const ref = workId.startsWith("pull:") ? sourceItemOf(workId) : undefined;
  const heldBack =
    ref &&
    heldBackAt(db, ref, otherBase(db, workId, ref, options.opened), nowMs);
  return heldBack ? { heldBack } : {};
}

/** Whether the earlier line keeps the Hub from a pull request that was taken
 * over. Its own ones carry no record of that line. */
export function heldElsewhere(
  db: Queries,
  workId: string,
  item: SourceItemView,
  nowMs: number,
  mayBeOlder: boolean,
): boolean {
  if (!takeoverOfWork(db, workId)) return false;
  const facts = readinessFacts(db, item, nowMs, mayBeOlder);
  // Without a current read the work waits for that anyway. Without any read
  // nobody knows, and a round that runs must not push.
  return facts ? !!earlierLineHold(facts, item.labels, nowMs) : mayBeOlder;
}

/** Whether an offered round is still exactly the next one. */
export function roundStands(
  db: Queries,
  workId: string,
  round: DriveRound,
  nowMs: number,
): boolean {
  const decision = roundState(db, workId, nowMs)?.decision;
  return (
    decision?.kind === "round" &&
    canonicalJson(decision.round) === canonicalJson(round)
  );
}

/**
 * Whether a round that has started may go on. It needs no fresh read: the push
 * itself is refused when the branch moved. It ends once a read shows a head
 * that is neither the round's nor its own push, a closed pull request, or that
 * the checks it repairs passed without it. A conflict round keeps its merge
 * against the base commit it was offered for after the base advanced; the
 * publisher rechecks that the base still contains that commit. New threads
 * wait for the next round. */
export function roundRuns(
  db: Queries,
  {
    workId,
    attempt,
    round,
  }: {
    readonly workId: string;
    readonly attempt: number;
    readonly round: DriveRound;
  },
): boolean {
  const ref = sourceItemOf(workId);
  const item =
    ref && sourceItemOperations(db).sourceItem(ref.partition, ref.item);
  if (
    !ref ||
    item?.state !== "open" ||
    !matchesOpeningBase(db, ref, item.approval?.baseRef)
  )
    return false;
  const hasMoved = item.headSha !== round.headSha;
  // A push that is on its way or arrived lets the round end its work.
  if (hasMoved)
    return !!first(
      db,
      sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
        AND effect_kind='git.push' AND invocation IS NOT NULL AND (${UNSETTLED} OR ${madeEffect})
        AND ${item.headSha} IN (${round.headSha},json_extract(target_body,'$.expectedNewHeadSha'))`,
    );
  const readiness = readinessFacts(db, item, 0, true);
  return !readiness || !repairedItself(round, readiness);
}

/** Whether the pull request carries a label that holds it, or the earlier line
 * works on it. The round waits then, as it does for a hold in Work, and goes on
 * once that is over. Without a clock a drive of that line does not end. */
export function roundHeld(
  db: Queries,
  workId: string,
  nowMs?: number,
): boolean {
  if (repoHoldLabels(db, pullRepositoryId(workId)) === null) return true;
  const ref = sourceItemOf(workId);
  const item =
    ref && sourceItemOperations(db).sourceItem(ref.partition, ref.item);
  if (!item) return false;
  const policy = readinessFacts(db, item, 0, true)?.policy;
  return (
    hasHoldLabel(policy, item.labels) ||
    heldElsewhere(db, workId, item, nowMs ?? 0, true)
  );
}

export interface RunningRound {
  readonly round: DriveRound;
  readonly evidenceRevision: number;
}

/** The round that an attempt carries out, if it is one. */
export function roundOfAttempt(
  db: Queries,
  workId: string,
  attempt: number,
): DriveRound | undefined {
  return earlierRounds(db, workId).find((one) => one.attempt === attempt)
    ?.round;
}

export const assigned = (
  { points }: DriveRound,
  id: string | undefined,
  revision: number | undefined,
): ReviewPoint | undefined =>
  points.find((point) => point.id === id && point.revision === revision);
