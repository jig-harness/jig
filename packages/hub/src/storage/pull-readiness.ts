// The evidence and verdict of a governed read belong to the same decision as
// the pull projection. Both replay through the existing durable tables.
import { sql } from "drizzle-orm/sql";
import {
  judgePull,
  MERGE_REASONS,
  type PullJudgment,
} from "../core/pull-readiness.ts";
import { first, type Queries, readQuery } from "./connection.ts";
import { decidedNow } from "./records.ts";
import { openedPullEffect, openedPullNumber } from "./publication.ts";
import { appendEvent, decidingRevision, latestEvent } from "./source-events.ts";
import { pullItem } from "./source-facts.ts";
import type {
  SourceItemView,
  SourceTarget,
  TrustedReadCommit,
} from "./source-model.ts";

const FAMILY = "pull-readiness";
const FRESH_MS = 120_000;

export function recordPullReadiness(
  db: Queries,
  input: TrustedReadCommit,
  now: (() => number) | undefined,
) {
  const {
    captured: { partition, target },
    pullReadiness,
    coverage,
    reads,
  } = input;
  const read = reads[0];
  if (!pullReadiness || read?.kind !== "forge") return;
  const pull = read.observation;
  const { observedAtMs, headSha, baseSha } = pull;
  const complete = coverage === "complete" && Boolean(headSha && baseSha);
  const verdict = judgePull(pull, pullReadiness, complete);
  const expiresAtMs = observedAtMs + FRESH_MS;
  const { nowMs } = decidedNow({ nowMs: observedAtMs }, now);
  const ready =
    complete &&
    pull.state === "open" &&
    verdict.reasons.length === 0 &&
    observedAtMs <= nowMs &&
    nowMs < expiresAtMs;
  appendEvent(db, {
    partition,
    family: FAMILY,
    entity: target,
    binding: target,
    occurredAtMs: observedAtMs,
    body: {
      evidenceRevision: decidingRevision(db, partition),
      expiresAtMs,
      facts: pullReadiness,
      verdict,
    },
  });
  db.run(sql`UPDATE source_item SET readiness_expires=${ready ? expiresAtMs : null}
    WHERE p=${partition} AND item=${target}`);
}

function recordedVerdict(
  db: Queries,
  item: SourceItemView,
  nowMs: number,
): (PullJudgment & { readonly checkedAtMs?: number }) | undefined {
  const { partition, item: target, evidenceRevision, verification } = item;
  const event = latestEvent(db, partition, FAMILY, target);
  if (!event) return undefined;
  const gap = latestEvent(db, partition, "coverage-gap", target);
  const { expiresAtMs, verdict } = event.body;
  if (
    event.body.evidenceRevision !== evidenceRevision ||
    verification !== "current" ||
    gap?.body.status === "open" ||
    typeof expiresAtMs !== "number" ||
    expiresAtMs <= nowMs ||
    event.occurredAtMs > nowMs ||
    !verdict ||
    typeof verdict !== "object"
  )
    return { reasons: ["evidence"], checks: null };
  const { reasons, checks } = verdict as PullJudgment;
  return {
    checkedAtMs: event.occurredAtMs,
    reasons: Array.isArray(reasons)
      ? MERGE_REASONS.filter((reason) => reasons.includes(reason))
      : ["evidence"],
    checks:
      checks === "failed" || checks === "queued" || checks === "passed"
        ? checks
        : null,
  };
}

export const pullJudgment = (
  db: Queries,
  item: SourceItemView,
  nowMs: number,
) => (item.kind === "pull" ? recordedVerdict(db, item, nowMs) : undefined);

/** The effect's settled proof names the number. The configured repository's
 * trusted reader still checks its stable repository and owner IDs. */
function openingWork(
  db: Queries,
  repo: string,
  number: number,
): readonly string[] {
  return db
    .all<{ work_id: string }>(sql`SELECT DISTINCT e.work_id FROM effect AS e
    WHERE ${openedPullEffect} AND ${openedPullNumber}=${String(number)}
      AND lower(json_extract(e.target_body,'$.repo'))=${repo.toLowerCase()}`)
    .map(({ work_id }) => work_id);
}

export function pullReadinessOperations(db: Queries) {
  return {
    tracksPullReadiness: (repo: string, number: number) =>
      readQuery(() => openingWork(db, repo, number).length > 0),
    pullsToRead(partition: string, repo: string, nowMs: number) {
      return readQuery(() =>
        db
          .all<{ number: string }>(sql`
        WITH opened AS (
          SELECT DISTINCT ${openedPullNumber} AS number FROM effect AS e
          WHERE ${openedPullEffect} AND lower(json_extract(e.target_body,'$.repo'))=${repo.toLowerCase()}
        )
        SELECT o.number FROM opened AS o
        LEFT JOIN source_item AS i ON i.p=${partition} AND i.pr_number=CAST(o.number AS INTEGER)
        WHERE i.source_state IS NULL OR i.source_state='open' OR
          (i.source_state='closed' AND COALESCE(
            (SELECT MAX(occurred_ms) FROM event_record
             WHERE p=i.p AND entity=i.item AND family=${FAMILY}),0
          )<=${nowMs - 3_600_000})
        ORDER BY COALESCE((SELECT MAX(occurred_ms) FROM event_record WHERE p=i.p AND entity=i.item
          AND family IN (${FAMILY},'coverage-gap')),0),o.number LIMIT 100`)
          .flatMap(({ number }) =>
            /^[1-9]\d{0,14}$/.test(number)
              ? [{ partition, target: pullItem(Number(number)) }]
              : [],
          ),
      );
    },
  };
}

export function withholdPullReadiness(
  db: Queries,
  { partition, target }: SourceTarget,
) {
  const kept = first(
    db,
    sql`SELECT 1 FROM source_item WHERE p=${partition} AND item=${target}
    AND (readiness_expires IS NOT NULL OR EXISTS (SELECT 1 FROM event_record
      WHERE p=${partition} AND family=${FAMILY} AND entity=${target}))`,
  );
  if (kept)
    db.run(sql`UPDATE source_item SET readiness_expires=NULL,
    evidence_rev=${decidingRevision(db, partition)} WHERE p=${partition} AND item=${target}`);
}
