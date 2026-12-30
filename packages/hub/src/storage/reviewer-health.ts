import { once } from "./item-facts.ts";
import { sql } from "drizzle-orm/sql";
import { headChecks, type PullReadinessFacts } from "../core/pull-readiness.ts";
import {
  configuredReviewer,
  reviewHealth,
  type ReviewerHealth,
} from "../core/reviewer-health.ts";
import {
  changed,
  type Queries,
  storedInteger,
  unchanged,
} from "./connection.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { canonicalJson, decidedNow, repoPartition } from "./records.ts";
import { fenceOnly } from "./repo-hold-labels.ts";
import { readQuery } from "./connection.ts";
import { appendEvent, latestEvent } from "./source-events.ts";
import type { TrustedRead } from "./source-model.ts";

const FAMILY = "reviewer-health";
const ENTITY = "managed-base";

type Pull = Extract<TrustedRead, { kind: "forge" }>["observation"];
type Reviewer = NonNullable<ReturnType<typeof configuredReviewer>>;

interface Waiting {
  readonly key: string;
  readonly since: number;
}

interface StoredReviewerHealth extends ReviewerHealth {
  readonly key: string;
  readonly reviewer: string;
  readonly base: string;
  readonly threshold: number;
}

function storedReviewerHealth(db: Queries, partition: string) {
  return once(
    db,
    [FAMILY, partition],
    () =>
      (latestEvent(db, partition, FAMILY, ENTITY)?.body.health as
        | StoredReviewerHealth
        | null
        | undefined) ?? undefined,
  );
}

export function reviewerHold(db: Queries, partition: string, base?: string) {
  const health = storedReviewerHealth(db, partition);
  return health &&
    health.silentSinceMs !== null &&
    (base === undefined || base === health.base)
    ? health
    : undefined;
}

export const reviewerHoldMessage = (reviewer: string) =>
  `Waiting for reviewer ${reviewer} to report again.`;

function awaitingReviewer(pull: Pull, facts: PullReadinessFacts): boolean {
  const head = headChecks(facts);
  return (
    !!head &&
    pull.state === "open" &&
    (pull.isDraft === false ||
      (pull.isDraft === true &&
        (facts.policy?.reviewerReviewsDrafts === true ||
          head.reviewers.some(({ status }) => status === "pending")))) &&
    facts.mergeable === "MERGEABLE" &&
    facts.reviewerWitnessComplete === true &&
    !head.reviewers.some(({ reviewSkipped }) => reviewSkipped) &&
    (!facts.reviewedHead ||
      !head.reviewers.length ||
      head.reviewers.some(({ status }) => status === "pending"))
  );
}

/** Keep the beginning of a continuous wait, fenced to the commit and reviewer. */
function reviewerWaiting(
  db: Queries,
  partition: string,
  target: string,
  pull: Pull,
  facts: PullReadinessFacts,
  complete: boolean,
): Waiting | undefined {
  const reviewer = configuredReviewer(facts.policy);
  if (!reviewer || facts.managedBase !== pull.approvalEvidence?.baseRef)
    return undefined;
  const previous = latestEvent(db, partition, "pull-readiness", target)?.body;
  const waiting = previous?.reviewerWaiting as Waiting | undefined;
  const continues =
    waiting?.key === reviewer.key && previous?.headSha === pull.headSha;
  if (
    !complete ||
    facts.checks === null ||
    facts.mergeable === "UNKNOWN" ||
    facts.mergeable === null ||
    facts.reviewerWitnessComplete !== true
  )
    return continues ? waiting : undefined;
  if (!awaitingReviewer(pull, facts)) return undefined;
  return {
    key: reviewer.key,
    since: continues ? waiting.since : pull.observedAtMs,
  };
}

export function reviewerReadFields(
  db: Queries,
  partition: string,
  target: string,
  pull: Pull,
  facts: PullReadinessFacts,
  complete: boolean,
) {
  const waiting = reviewerWaiting(db, partition, target, pull, facts, complete);
  return waiting
    ? {
        reviewerWaiting: waiting,
        reviewerReadComplete:
          complete &&
          facts.checks !== null &&
          facts.mergeable === "MERGEABLE" &&
          facts.reviewerWitnessComplete === true,
      }
    : {};
}

function waitingHeads(
  db: Queries,
  partition: string,
  base: string,
  key: string,
  now: number,
) {
  return db
    .all<{ head: string; since: bigint; fresh: bigint }>(sql`
    SELECT i.head_sha AS head, json_extract(r.body,'$.reviewerWaiting.since') AS since,
      (COALESCE(i.readiness_expires,0)>${now}
        AND i.evidence_rev=json_extract(r.body,'$.evidenceRevision')
        AND json_extract(r.body,'$.reviewerReadComplete')=1) AS fresh
    FROM source_item AS i CROSS JOIN event_record AS r
      ON r.p=i.p AND r.family='pull-readiness' AND r.entity=i.item
      AND r.revision=(SELECT max(revision) FROM event_record
        WHERE p=i.p AND family='pull-readiness' AND entity=i.item)
    WHERE i.p=${partition} AND i.source_kind='pull' AND i.source_state='open'
      AND i.head_sha=json_extract(r.body,'$.headSha')
      AND json_extract(r.body,'$.baseRef')=${base}
      AND json_extract(r.body,'$.reviewerWaiting.key')=${key}
  `)
    .map(({ head, since, fresh }) => ({
      head,
      since: storedInteger(since, "reviewer wait time"),
      fresh: fresh === 1n,
    }));
}

function lastReport(facts: PullReadinessFacts, now: number) {
  const checks = headChecks(facts)?.reviewers ?? [];
  const times = [
    facts.reviewerReportedAtMs,
    ...checks.map(
      ({ completedAtMs, startedAtMs }) => completedAtMs ?? startedAtMs,
    ),
  ];
  return (
    times.reduce<number>(
      (latest, at) =>
        at !== undefined && at !== null && at <= now
          ? Math.max(at, latest)
          : latest,
      0,
    ) || null
  );
}

function matchesPolicy(
  previous: StoredReviewerHealth | undefined,
  base: string | undefined,
  reviewer: Reviewer | undefined,
) {
  return (
    previous?.key === reviewer?.key &&
    previous?.base === base &&
    previous?.threshold === reviewer?.threshold
  );
}

function previousReading(
  previous: StoredReviewerHealth | undefined,
  base: string,
  key: string,
  threshold: number,
) {
  if (!previous || previous.key !== key || previous.base !== base) return null;
  return previous.threshold === threshold
    ? previous
    : { ...previous, silentSinceMs: null };
}

function readHealth(
  db: Queries,
  partition: string,
  base: string,
  report: number | null,
  { key, reviewer, threshold }: Reviewer,
  now: number,
  previous: StoredReviewerHealth | undefined,
): StoredReviewerHealth {
  return {
    key,
    reviewer,
    base,
    threshold,
    ...reviewHealth(
      previousReading(previous, base, key, threshold),
      waitingHeads(db, partition, base, key, now),
      report,
      now,
      threshold,
    ),
  };
}

function keepHealth(
  db: Queries,
  partition: string,
  health: StoredReviewerHealth | null,
  now: number,
  policyObservedAtMs: number,
) {
  const event = latestEvent(db, partition, FAMILY, ENTITY);
  const same =
    canonicalJson(health) === canonicalJson(event?.body.health ?? null);
  if (same && policyObservedAtMs === (event?.body.policyObservedAtMs ?? 0))
    return unchanged;
  if (same && event) {
    db.run(sql`UPDATE event_record SET body=${canonicalJson({ ...event.body, policyObservedAtMs })}
      WHERE p=${partition} AND family=${FAMILY} AND entity=${ENTITY} AND revision=${event.revision}`);
    return fenceOnly;
  }
  appendEvent(db, {
    partition,
    family: FAMILY,
    entity: ENTITY,
    binding: ENTITY,
    occurredAtMs: now,
    body: { health, policyObservedAtMs },
  });
  return same ? fenceOnly : changed;
}

function policyFence(db: Queries, partition: string): number {
  const time = latestEvent(db, partition, FAMILY, ENTITY)?.body
    .policyObservedAtMs;
  return typeof time === "number" ? time : 0;
}

/** Fold the activity and demand observed in a pull read. */
export function recordReviewerHealth(
  db: Queries,
  partition: string,
  pull: Pull,
  facts: PullReadinessFacts,
  now: number,
  complete: boolean,
) {
  const fence = policyFence(db, partition);
  const prev = storedReviewerHealth(db, partition);
  const base = facts.managedBase;
  const reviewer = configuredReviewer(facts.policy);
  if (pull.observedAtMs < fence && !matchesPolicy(prev, base, reviewer)) return;
  if (
    base &&
    base === pull.approvalEvidence?.baseRef &&
    complete &&
    facts.policy
  ) {
    const health = reviewer
      ? readHealth(
          db,
          partition,
          base,
          lastReport(facts, now),
          reviewer,
          now,
          prev,
        )
      : null;
    keepHealth(db, partition, health, now, Math.max(fence, pull.observedAtMs));
  } else if (prev) {
    // A closure or retargeting can remove demand without reporting a review.
    keepHealth(
      db,
      partition,
      readHealth(db, partition, prev.base, null, prev, now, prev),
      now,
      fence,
    );
  }
}

export function reviewerHealthOperations(
  db: Queries,
  mutate: RecoveryMutation,
  now: () => number,
) {
  return {
    reviewerHealth: (forge: string, repository: string) =>
      readQuery(() =>
        storedReviewerHealth(db, repoPartition(forge, repository)),
      ),
    recordReviewerBase(
      forge: string,
      repository: string,
      base: string,
      policy: Reviewer | null,
      observedAtMs: number,
    ) {
      const partition = repoPartition(forge, repository);
      return mutate(partition, [], (tx) => {
        const fence = policyFence(tx, partition);
        if (observedAtMs < fence) return unchanged;
        const prior = storedReviewerHealth(tx, partition);
        const { nowMs } = decidedNow({ nowMs: observedAtMs }, now);
        const health = policy
          ? readHealth(tx, partition, base, null, policy, nowMs, prior)
          : null;
        return keepHealth(tx, partition, health, nowMs, observedAtMs);
      });
    },
  };
}
