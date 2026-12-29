// Scope: durable repository hold labels (derived via `@jig/protocol/hold-labels`)
// and cooldown records for pre-launch `source-ineligible` lease releases.
import { once, lacks } from "./item-facts.ts";
import { DEFAULT_HOLD_LABELS } from "@jig/protocol/hold-labels";
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  identifier,
  type Queries,
  readQuery,
  safeInteger,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import type { SourceItemRef } from "./source-model.ts";

const HOLD_LABELS_FAMILY = "repo-hold-labels";
export const SOURCE_INELIGIBLE_FAMILY = "source-ineligible";

/** The writer commits this outcome without waking work. Its identity is local. */
export const holdFenceWrite = { ...changed };

/** How long a work item waits after a host saw it held or closed at its source,
 * unless a newer Hub read of that source item arrives sooner. */
export const SOURCE_INELIGIBLE_COOLDOWN_MS = 300_000;

/** Hold labels configured for a repository, or `null` when `.config/jig.yaml`
 * was observed as invalid or truncated (fail closed until a valid read). */
export type RepoHoldLabels = readonly string[] | null;

function sameHoldLabels(one: RepoHoldLabels, other: RepoHoldLabels): boolean {
  if (one === null || other === null) return one === other;
  return (
    one.length === other.length &&
    one.every((label, index) => label === other[index])
  );
}

function decodeHoldLabels(body: string): RepoHoldLabels {
  const parsed = parseStoredJson(body);
  if (typeof parsed === "object" && parsed !== null && "holdLabels" in parsed) {
    if (parsed.holdLabels === null) return null;
    if (
      Array.isArray(parsed.holdLabels) &&
      parsed.holdLabels.every(
        (label): label is string => typeof label === "string",
      )
    )
      return parsed.holdLabels;
  }
  return DEFAULT_HOLD_LABELS;
}

function latestHoldLabelsRecord(db: Queries, repositoryId: string) {
  return first<{ revision: bigint; occurred_ms: bigint; body: string }>(
    db,
    sql`SELECT revision,occurred_ms,body FROM event_record
      WHERE p='work' AND family=${HOLD_LABELS_FAMILY} AND entity=${repositoryId}
      ORDER BY revision DESC LIMIT 1`,
  );
}

/** The hold labels configured for `repositoryId`, `null` when `.config/jig.yaml`
 * was observed invalid, or `DEFAULT_HOLD_LABELS` when none have been stored. */
export function repoHoldLabels(
  db: Queries,
  repositoryId: string | null | undefined,
): RepoHoldLabels {
  if (!repositoryId) return DEFAULT_HOLD_LABELS;
  return once(db, [HOLD_LABELS_FAMILY, repositoryId], () => {
    const row = latestHoldLabelsRecord(db, repositoryId);
    return row ? decodeHoldLabels(row.body) : DEFAULT_HOLD_LABELS;
  });
}

/** Whether storing `holdLabels` for `repositoryId` at `observedAtMs` should write.
 * Older observations (`observedAtMs < prior.occurred_ms`) are fenced out so a
 * slow concurrent read cannot overwrite a newer policy or invalid-policy state.
 * Newer observations with unchanged labels still advance the stored fence. */
function needsHoldLabelsWrite(
  db: Queries,
  repositoryId: string,
  holdLabels: RepoHoldLabels,
  observedAtMs: number,
): boolean {
  const prior = latestHoldLabelsRecord(db, repositoryId);
  if (!prior) return true;
  const priorAtMs = storedInteger(prior.occurred_ms, "repo-hold-labels time");
  if (observedAtMs < priorAtMs) return false;
  if (observedAtMs > priorAtMs) return true;
  return !sameHoldLabels(decodeHoldLabels(prior.body), holdLabels);
}

/** Record `holdLabels` for `repositoryId` in the work partition when newer,
 * advancing the durable observation fence even when the labels are unchanged. */
function saveRepoHoldLabels(
  tx: Queries,
  repositoryId: string,
  holdLabels: RepoHoldLabels,
  observedAtMs: number,
) {
  const repo = identifier(repositoryId);
  const atMs = safeInteger(observedAtMs, "hold labels observation time");
  const prior = latestHoldLabelsRecord(tx, repo);
  if (prior) {
    const priorAtMs = storedInteger(prior.occurred_ms, "repo-hold-labels time");
    if (atMs < priorAtMs) return unchanged;
    if (sameHoldLabels(decodeHoldLabels(prior.body), holdLabels)) {
      if (atMs === priorAtMs) return unchanged;
      tx.run(sql`UPDATE event_record SET occurred_ms=${atMs}
        WHERE p='work' AND family=${HOLD_LABELS_FAMILY} AND entity=${repo}
          AND revision=${prior.revision}`);
      return holdFenceWrite;
    }
  }
  const next =
    (prior
      ? storedInteger(prior.revision, "repo-hold-labels revision", 1)
      : 0) + 1;
  tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('work',${HOLD_LABELS_FAMILY},${repo},${next},${repo},${atMs},${canonicalJson({ version: 1, holdLabels })})`);
  return changed;
}

/** Repository ID encoded in a `pull:<forge>:<repositoryId>:<number>` work ID. */
export function pullRepositoryId(workId: string): string | undefined {
  if (!workId.startsWith("pull:")) return undefined;
  const [, , repositoryId] = workId.split(":");
  return repositoryId || undefined;
}

/** Record an unlaunched `source-ineligible` release so re-offers wait for a
 * newer Hub read or the cooldown window instead of spinning. */
export function recordSourceIneligible(
  tx: Queries,
  workId: string,
  attempt: number,
  leaseId: string,
  nowMs: number,
): void {
  tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('work',${SOURCE_INELIGIBLE_FAMILY},${workId},${attempt},${workId},${nowMs},${canonicalJson({ version: 1, attempt, leaseId })})`);
}

/** Clock boundaries that can change the displayed refusal without a write. */
export const sourceIneligibleDeadlinesAfter = (nowMs: number) =>
  sql`SELECT entity AS id,occurred_ms+${SOURCE_INELIGIBLE_COOLDOWN_MS} AS at
    FROM event_record WHERE p='work' AND family=${SOURCE_INELIGIBLE_FAMILY}
      AND occurred_ms>${nowMs - SOURCE_INELIGIBLE_COOLDOWN_MS}`;

/** When the newest unlaunched `source-ineligible` release of `workId` landed. */
export function lastSourceIneligibleAt(
  db: Queries,
  workId: string,
): number | undefined {
  if (lacks(db, workId, "ineligible")) return undefined;
  const row = first<{ occurred_ms: bigint }>(
    db,
    sql`SELECT occurred_ms FROM event_record
      WHERE p='work' AND family=${SOURCE_INELIGIBLE_FAMILY} AND entity=${workId}
      ORDER BY revision DESC LIMIT 1`,
  );
  return row
    ? storedInteger(row.occurred_ms, "source-ineligible time")
    : undefined;
}

/** Until when `workId` cools down after a host found `source` ineligible, or
 * undefined once a newer trusted read of `source` arrived or the window ended. */
export function sourceIneligibleUntil(
  db: Queries,
  workId: string,
  source: SourceItemRef,
  nowMs: number,
): number | undefined {
  const atMs = lastSourceIneligibleAt(db, workId);
  if (atMs === undefined) return undefined;
  const confirmed = first<{ at: bigint | null }>(
    db,
    sql`SELECT MAX(occurred_ms) AS at FROM event_record
      WHERE p=${source.partition} AND family='trusted-confirmation' AND entity=${source.item}`,
  );
  if (confirmed?.at != null && Number(confirmed.at) > atMs) return undefined;
  const untilMs = atMs + SOURCE_INELIGIBLE_COOLDOWN_MS;
  return untilMs > nowMs ? untilMs : undefined;
}

export function repoHoldLabelOperations(
  mutate: RecoveryMutation,
  read: Queries,
) {
  return {
    repoHoldLabels(repositoryId: string): RepoHoldLabels {
      return readQuery(() => repoHoldLabels(read, repositoryId));
    },

    recordRepoHoldLabels(
      repositoryId: string,
      holdLabels: RepoHoldLabels,
      observedAtMs: number,
    ) {
      const repo = identifier(repositoryId);
      const atMs = safeInteger(observedAtMs, "hold labels observation time");
      if (readQuery(() => !needsHoldLabelsWrite(read, repo, holdLabels, atMs)))
        return Promise.resolve(unchanged);
      return mutate("work", [], (tx) =>
        saveRepoHoldLabels(tx, repo, holdLabels, atMs),
      );
    },
  };
}
