// Scope: which repositories have a source with a fact that the Hub still owes
// itself: a read that was refused, put off or left half done, and not made good.
import { sql } from "drizzle-orm/sql";
import { first, type Queries, readQuery, storedInteger } from "./connection.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import type { InventoryScope } from "./source-model.ts";
import { openGap } from "./source-reads.ts";

export type GappedSource =
  | {
      /** `forge` for the repository and the issues it keeps itself. */
      readonly source: "forge";
      readonly trackerInstanceId: null;
      readonly repositoryId: string | null;
      readonly namespace: string | null;
    }
  | {
      /** A separate tracker whose instance ID names its kind. */
      readonly source: "tracker";
      readonly trackerInstanceId: string;
      /** The repository's ID, or the tracker's own name for where an issue is when
       * nobody has read yet which repository it belongs to. */
      readonly repositoryId: string | null;
      readonly namespace: string | null;
    };

function names(key: string): readonly unknown[] {
  const stored = parseStoredJson(key);
  return Array.isArray(stored) ? stored : [];
}

const text = (name: unknown) => (typeof name === "string" ? name : null);

/** Where the tracker keeps an issue, or the issues that a scan lists. */
function namespaceOf(item: string): string | null {
  const [head, , scanned] = names(item);
  return text(head === "inventory" ? scanned : head);
}

const REPOSITORY = "repo:";
const TRACKER = "tracker:";

function gappedSourceOf(
  { p, item, repo }: { p: string; item: string; repo: string | null },
  forgeId: string,
): GappedSource | undefined {
  const isRepository = p.startsWith(REPOSITORY);
  if (!isRepository && !p.startsWith(TRACKER)) return undefined;
  const isForge = isRepository || p === `${TRACKER}${forgeId}`;
  const namespace = isRepository
    ? text(names(p.slice(REPOSITORY.length))[1])
    : namespaceOf(item);
  const repositoryId = repo ?? (isForge ? namespace : null);
  if (isForge)
    return {
      source: "forge",
      trackerInstanceId: null,
      repositoryId,
      namespace,
    };
  const trackerInstanceId = p.slice(TRACKER.length);
  if (!trackerInstanceId) return undefined;
  return { source: "tracker", trackerInstanceId, repositoryId, namespace };
}

export function sourceGapOperations(db: Queries) {
  return {
    /** Whether any scan ever listed this scope to its end. */
    everScanned: (partition: string, scope: InventoryScope): boolean =>
      readQuery(
        () =>
          !!first(
            db,
            sql`SELECT 1 FROM event_record WHERE p=${partition} AND family='inventory-scan'
              AND binding=${canonicalJson({ ...scope })}
              AND json_extract(body,'$.completedAtMs') IS NOT NULL LIMIT 1`,
          ),
      ),

    /** When this scope was last listed to its end, if it ever was. */
    lastScannedAtMs: (
      partition: string,
      scope: InventoryScope,
    ): number | undefined =>
      readQuery(() => {
        const last = first<{ at: number | bigint | null }>(
          db,
          sql`SELECT MAX(json_extract(body,'$.completedAtMs')) AS at FROM event_record
            WHERE p=${partition} AND family='inventory-scan'
              AND binding=${canonicalJson({ ...scope })}`,
        )?.at;
        return last == null ? undefined : storedInteger(last, "scan end");
      }),

    /** Each source with an open gap, once per tracker instance, repository and namespace. */
    gappedSources: (forgeId: string): GappedSource[] =>
      readQuery(() => {
        const rows = db.all<{ p: string; item: string; repo: string | null }>(
          sql`SELECT e.p,e.entity AS item,i.repo FROM partition_head AS h
            CROSS JOIN event_record AS e ON e.p=h.p
            LEFT JOIN source_item AS i ON i.p=e.p AND i.item=e.entity
            WHERE h.kind IN ('repo','tracker') AND ${openGap("e")}`,
        );
        const found = new Map<string, GappedSource>();
        for (const row of rows) {
          const entry = gappedSourceOf(row, forgeId);
          if (!entry) continue;
          found.set(
            JSON.stringify([
              entry.source,
              entry.trackerInstanceId,
              entry.repositoryId,
              entry.namespace,
            ]),
            entry,
          );
        }
        return [...found.values()];
      }),

    /** Open coverage gaps on issues, counted by partition and namespace. */
    unreadIssues: (): ReadonlyMap<string, number> =>
      readQuery(() => {
        const rows = db.all<{ p: string; item: string }>(
          sql`SELECT e.p,e.entity AS item FROM partition_head AS h
            CROSS JOIN event_record AS e ON e.p=h.p
            WHERE h.kind='tracker' AND ${openGap("e")}`,
        );
        const counts = new Map<string, number>();
        for (const { p, item } of rows) {
          const parts = names(item);
          if (parts.length !== 2) continue;
          const [namespace, itemId] = parts;
          if (typeof namespace !== "string" || typeof itemId !== "string")
            continue;
          const key = canonicalJson([p, namespace]);
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        return counts;
      }),
  };
}
