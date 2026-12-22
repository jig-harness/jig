// The position at which the Hub can resume each Linear team's listing.
import { sql } from "drizzle-orm/sql";
import {
  changed,
  HubStorageError,
  identifier,
  type Mutate,
  type Queries,
  readQuery,
  safeInteger,
  storedInteger,
} from "./connection.ts";
import { appendEvent, latestEvent } from "./source-events.ts";
import { checkSourcePartition } from "./source.ts";

const FAMILY = "linear-listing";

export interface LinearBackfill {
  readonly cursor: string | null;
  readonly authorityGeneration: number;
  readonly since: number;
  readonly presentIds: readonly string[];
}

export interface LinearChanges {
  readonly cursor: string | null;
  readonly authorityGeneration: number;
  readonly sinceMs: number;
  readonly throughMs: number;
}

export interface LinearListingProgress {
  readonly backfill?: LinearBackfill;
  readonly changes?: LinearChanges;
}

function position(value: unknown) {
  if (
    typeof value !== "object" ||
    value === null ||
    !("cursor" in value) ||
    (value.cursor !== null && typeof value.cursor !== "string") ||
    !("authorityGeneration" in value)
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid Linear listing position",
    );
  return {
    ...value,
    cursor: value.cursor,
    authorityGeneration: storedInteger(
      value.authorityGeneration,
      "listing authority",
      1,
    ),
  };
}

function backfillOf(value: unknown): LinearBackfill {
  const saved = position(value);
  const { presentIds, since } = saved as typeof saved & {
    presentIds?: unknown;
    since?: unknown;
  };
  if (
    !Array.isArray(presentIds) ||
    !presentIds.every((id): id is string => typeof id === "string")
  )
    throw new HubStorageError("invalid-database", "invalid Linear listing IDs");
  return {
    cursor: saved.cursor,
    authorityGeneration: saved.authorityGeneration,
    since: storedInteger(since, "listing start"),
    presentIds,
  };
}

function changesOf(value: unknown): LinearChanges {
  const saved = position(value);
  const { sinceMs, throughMs } = saved as typeof saved & {
    sinceMs?: unknown;
    throughMs?: unknown;
  };
  return {
    cursor: saved.cursor,
    authorityGeneration: saved.authorityGeneration,
    sinceMs: storedInteger(sinceMs, "change listing start"),
    throughMs: storedInteger(throughMs, "change listing end"),
  };
}

export function linearListingOperations<Result>(
  db: Queries,
  mutate: Mutate<Result>,
) {
  return {
    linearListingProgress(
      partition: string,
      teamId: string,
    ): LinearListingProgress {
      const p = checkSourcePartition(partition);
      const entity = identifier(teamId);
      return readQuery(() => {
        const body = latestEvent(db, p, FAMILY, entity)?.body;
        return {
          ...(body?.backfill === undefined
            ? {}
            : { backfill: backfillOf(body.backfill) }),
          ...(body?.changes === undefined
            ? {}
            : { changes: changesOf(body.changes) }),
        };
      });
    },
    recordLinearListingProgress(
      partition: string,
      teamId: string,
      progress: LinearListingProgress,
      nowMs: number,
    ): Result {
      const p = checkSourcePartition(partition);
      const entity = identifier(teamId);
      const occurredAtMs = safeInteger(nowMs, "nowMs");
      return mutate(p, [], (tx) => {
        const prior = latestEvent(tx, p, FAMILY, entity);
        appendEvent(tx, {
          partition: p,
          family: FAMILY,
          entity,
          binding: entity,
          occurredAtMs,
          body: { ...progress },
        });
        if (prior)
          tx.run(sql`DELETE FROM event_record WHERE p=${p} AND family=${FAMILY}
            AND entity=${entity} AND revision<=${prior.revision}`);
        return changed;
      });
    },
  };
}
