// Scope: what the Hub last learned of an issue that a merge names and Jira has
// not proven, so a restart keeps it and a person gets it after seven days.
import { sql } from "drizzle-orm/sql";
import {
  changed,
  HubStorageError,
  type Queries,
  readQuery,
  safeInteger,
  unchanged,
} from "./connection.ts";
import { MERGE_LOOKBACK_MS } from "./merge-author-policy.ts";
import { takenNumbers } from "./pull-takeover.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { repoPartition } from "./records.ts";
import { type HeldSources, sourceId } from "./source-bindings.ts";
import { appendEvent, latestEvent } from "./source-events.ts";
import { pullItem } from "./source-facts.ts";
import type { SourceItemRef } from "./source-model.ts";

export const AWAITED_ISSUE = "awaited-issue";

/** Jira shows no such issue, gave no usable answer, no longer confirms the
 * issue that once had the key, or has it outside this repository. */
const RESULTS = ["absent", "unanswered", "unconfirmed", "elsewhere"] as const;
export type AwaitedResult = (typeof RESULTS)[number];

export interface AwaitedRecord {
  readonly key: string;
  readonly result: AwaitedResult;
  /** Null once the Hub asks no more and a person follows the merge up. */
  readonly againAtMs: number | null;
}

export function awaitedRecord(
  db: Queries,
  { partition, item }: SourceItemRef,
): AwaitedRecord | undefined {
  const body = latestEvent(db, partition, AWAITED_ISSUE, item)?.body;
  if (!body) return undefined;
  const { key, againAtMs } = body;
  const result = RESULTS.find((known) => known === body.result);
  if (
    typeof key !== "string" ||
    !result ||
    (againAtMs !== null && typeof againAtMs !== "number")
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid stored awaited issue",
    );
  return { key, result, againAtMs };
}

/** Only the newest record of a merge is kept. */
function keep(
  tx: Queries,
  { partition, item }: SourceItemRef,
  { key, result, againAtMs }: AwaitedRecord,
  nowMs: number,
) {
  tx.run(sql`DELETE FROM event_record WHERE p=${partition}
    AND family=${AWAITED_ISSUE} AND entity=${item}`);
  appendEvent(tx, {
    partition,
    family: AWAITED_ISSUE,
    entity: item,
    binding: item,
    occurredAtMs: nowMs,
    body: { key, result, againAtMs },
  });
}

export function awaitedRecordOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
  held: HeldSources,
) {
  /** The merges that still waited when their seven days were over. */
  const over = (db: Queries, partition: string) =>
    db
      .all<{ item: string }>(
        sql`SELECT DISTINCT e.entity AS item FROM event_record AS e
          JOIN source_item AS i ON i.p=e.p AND i.item=e.entity
          WHERE e.p=${partition} AND e.family=${AWAITED_ISSUE}
            AND json_extract(e.body,'$.againAtMs') IS NOT NULL
            AND i.source_state='merged' AND i.closed_ms<${now() - MERGE_LOOKBACK_MS}
            AND CAST(i.pr_number AS TEXT) NOT IN (SELECT t.number FROM (${takenNumbers(partition)}) AS t)
          ORDER BY e.entity`,
      )
      .map(({ item }) => item);
  return {
    recordAwaitedIssue(
      forgeId: string,
      repositoryId: string,
      number: number,
      record: AwaitedRecord,
    ) {
      const partition = repoPartition(forgeId, repositoryId);
      return mutate(partition, ["directory", "work"], (tx) => {
        if (held(tx, [sourceId(forgeId, repositoryId)])) return unchanged;
        const ref = { partition, item: pullItem(number) };
        keep(tx, ref, record, safeInteger(now(), "Hub clock"));
        return changed;
      });
    },

    /** Hand the merges whose seven days are over to a person. */
    async endAwaitedIssues(forgeId: string, repositoryId: string) {
      const partition = repoPartition(forgeId, repositoryId);
      if (!readQuery(() => over(read, partition)).length) return;
      await mutate(partition, ["directory", "work"], (tx) => {
        if (held(tx, [sourceId(forgeId, repositoryId)])) return unchanged;
        const nowMs = safeInteger(now(), "Hub clock");
        const ended = over(tx, partition);
        for (const item of ended) {
          const ref = { partition, item };
          const record = awaitedRecord(tx, ref);
          if (record) keep(tx, ref, { ...record, againAtMs: null }, nowMs);
        }
        return ended.length ? changed : unchanged;
      });
    },
  };
}
