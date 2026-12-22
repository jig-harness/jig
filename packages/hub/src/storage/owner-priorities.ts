// Scope: the priorities that the Hub's owner handed over: the individual record
// and the lane weights, as one versioned setting. What the texts mean is decided
// where they are read. An older Hub does not read the setting and offers work by
// tracker priority.
import { sql } from "drizzle-orm/sql";
import {
  changed,
  HubStorageError,
  identifier,
  type Queries,
  readQuery,
  refuse,
  safeInteger,
  unchanged,
} from "./connection.ts";
import type { RecoveryMutation } from "./recovered.ts";
import {
  appendEvent,
  decodeEvent,
  latestEvent,
  type StoredEvent,
} from "./source-events.ts";

const PARTITION = "directory";
const FAMILY = "owner-priorities";
const ENTITY = "individual";

export interface OwnerPriorities {
  /** The revision that the record states. */
  readonly revision: number;
  /** The record and the weights as JSON. Without weights the defaults hold. */
  readonly record: string;
  readonly weights: string | null;
  readonly actor: string;
  readonly keptAtMs: number;
}

export interface OwnerPrioritiesTerms
  extends Pick<OwnerPriorities, "revision" | "record" | "actor"> {
  /** Left out, the stored ones stay. */
  readonly weights?: string;
}

/** Weights as they were from one moment on, null for the defaults. */
export interface WeightsFrom {
  readonly fromMs: number;
  readonly weights: string | null;
}

function current(db: Queries): OwnerPriorities | undefined {
  const event = latestEvent(db, PARTITION, FAMILY, ENTITY);
  if (!event || event.body.record === null) return undefined;
  const { revision, record, weights, actor } = event.body;
  if (
    typeof revision !== "number" ||
    typeof record !== "string" ||
    (weights !== null && typeof weights !== "string") ||
    typeof actor !== "string"
  )
    throw new HubStorageError("invalid-database", "invalid stored priorities");
  return { revision, record, weights, actor, keptAtMs: event.occurredAtMs };
}

/** Why a record may not take the stored one's place. */
function obstacle(
  stored: OwnerPriorities | undefined,
  { revision, record }: OwnerPrioritiesTerms,
) {
  if (!stored || stored.revision < revision) return undefined;
  if (stored.revision > revision) return "stale-revision";
  return stored.record === record ? undefined : "revision-conflict";
}

export function ownerPrioritiesOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
) {
  const append = (
    db: Queries,
    body: Omit<OwnerPriorities, "keptAtMs"> | { record: null; actor: string },
  ) =>
    appendEvent(db, {
      partition: PARTITION,
      family: FAMILY,
      entity: ENTITY,
      binding: ENTITY,
      occurredAtMs: safeInteger(now(), "Hub clock"),
      body: { ...body },
    });

  return {
    ownerPriorities: () => readQuery(() => current(read)),

    /** The weights that were in force, the oldest first. The defaults were
     * before them. */
    ownerWeights: (): readonly WeightsFrom[] =>
      readQuery(() =>
        read
          .all<StoredEvent>(
            sql`SELECT revision,occurred_ms,body FROM event_record
              WHERE p=${PARTITION} AND family=${FAMILY} AND entity=${ENTITY}
              ORDER BY revision`,
          )
          .map(decodeEvent)
          .map(({ occurredAtMs, body: { weights } }) => ({
            fromMs: occurredAtMs,
            weights: typeof weights === "string" ? weights : null,
          })),
      ),

    /** Keep a record. An older revision than the stored one is refused, and so
     * is another record under the same revision. */
    keepOwnerPriorities(terms: OwnerPrioritiesTerms) {
      const { revision, record, actor } = terms;
      identifier(actor);
      safeInteger(revision, "priorities revision", 1);
      return mutate(PARTITION, [], (tx) => {
        const stored = current(tx);
        const refused = obstacle(stored, terms);
        if (refused) return refuse(refused);
        const weights = terms.weights ?? stored?.weights ?? null;
        if (stored?.revision === revision && stored.weights === weights)
          return unchanged;
        append(tx, { revision, record, weights, actor });
        return changed;
      });
    },

    /** Go back to the repositories' own records and the default weights. */
    removeOwnerPriorities(actor: string) {
      identifier(actor);
      return mutate(PARTITION, [], (tx) => {
        if (!current(tx)) return unchanged;
        append(tx, { record: null, actor });
        return changed;
      });
    },
  };
}
