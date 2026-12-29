// Scope: the repositories each person chose to see, one `event_record` row for
// each person. A row that this release can't read, such as one that a later
// release wrote, counts as no choice, and the next save replaces it.
import { sql } from "drizzle-orm/sql";
import * as c from "./connection.ts";
import { insertEvent } from "./enrollment-records.ts";
import { canonicalJson, parseStoredJson, quarantined } from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";

export interface WorkingSetEntry {
  readonly repoId: string;
  /** The source's own ID, which a rename leaves as it is. */
  readonly repositoryId?: string;
}
export interface StoredWorkingSet {
  readonly revision: number;
  /** Null shows every repository, also those added later. */
  readonly entries: readonly WorkingSetEntry[] | null;
}

const FAMILY = "viewer-working-set";

const isEntry = (value: Partial<WorkingSetEntry> | null) =>
  typeof value?.repoId === "string" &&
  ["string", "undefined"].includes(typeof value.repositoryId);

function entriesOf(body: string): StoredWorkingSet["entries"] {
  const stored = parseStoredJson(body) as {
    readonly version?: unknown;
    readonly entries?: unknown;
  } | null;
  return stored?.version === 1 &&
    Array.isArray(stored.entries) &&
    stored.entries.every(isEntry)
    ? stored.entries
    : null;
}

function latest(db: c.Queries, principalId: string) {
  const row = c.first<{ revision: bigint; body: string }>(
    db,
    sql`SELECT revision,body FROM event_record WHERE p='directory' AND family=${FAMILY}
      AND entity=${principalId} ORDER BY revision DESC LIMIT 1`,
  );
  return (
    row && {
      revision: c.storedInteger(row.revision, "event_record.revision", 1),
      body: row.body,
    }
  );
}

export function viewerWorkingSetOperations(
  mutate: RecoveryMutation,
  read: c.Queries,
  now: () => number,
) {
  return {
    viewerWorkingSet(principalId: string): StoredWorkingSet {
      const row = c.readQuery(() => latest(read, principalId));
      return row
        ? { revision: row.revision, entries: entriesOf(row.body) }
        : { revision: 0, entries: null };
    },
    setViewerWorkingSet({
      principalId,
      entries,
      expectedRevision,
      verify,
    }: {
      readonly principalId: string;
      readonly entries: StoredWorkingSet["entries"];
      readonly expectedRevision: number;
      readonly verify: () => boolean;
    }) {
      const body = { version: 1, entries };
      return mutate("directory", [], (tx) => {
        const atMs = c.safeInteger(now(), "Hub clock");
        if (quarantined(tx, atMs)) return c.refuse("quarantine-active");
        if (!verify()) return c.refuse("grant-unavailable");
        const prior = latest(tx, principalId);
        const held = prior?.revision ?? 0;
        if (held !== expectedRevision) return c.refuse("stale-revision");
        if (prior?.body === canonicalJson(body))
          return { ...c.unchanged, revision: held };
        const revision = held + 1;
        insertEvent(tx, FAMILY, principalId, revision, principalId, atMs, body);
        tx.run(sql`DELETE FROM event_record WHERE p='directory' AND family=${FAMILY}
          AND entity=${principalId} AND revision<${revision}`);
        return { ...c.changed, revision };
      });
    },
  };
}
