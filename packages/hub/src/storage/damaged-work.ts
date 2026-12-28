// Scope: work items with a damaged record: how a list shows one, and which ones
// this Hub has told of, so that each is told of once and not at every read.
import { sql } from "drizzle-orm/sql";
import {
  first,
  isForLists,
  isUnreadableRecord,
  type Queries,
} from "./connection.ts";
import {
  decodeItem,
  type FacetedRow,
  sourceItemFields,
} from "./source-items.ts";
import type { SourceItemRef } from "./source-model.ts";
import type { WorkItem } from "./work-items.ts";

export interface UnreadableWork {
  readonly workId: string;
  /** Its newest attempt, if it has one. */
  readonly attempt?: number;
  /** True once a read succeeds again. */
  readonly readable: boolean;
}

export type DamagedWork = ReturnType<typeof damagedWork>;

export function damagedWork(tell?: (found: UnreadableWork) => void) {
  const known = new Map<
    string,
    { readonly by: string; readonly attempt?: number }
  >();
  return {
    found(by: string, workId: string, attempt?: number) {
      const last = known.get(workId);
      if (last && last.attempt === attempt) return;
      const named = attempt === undefined ? {} : { attempt };
      known.set(workId, { by, ...named });
      tell?.({ workId, ...named, readable: false });
    },
    /** Another kind of read may not need the damaged record, so only the kind
     * that found it can say that it is gone. */
    read(by: string, workId: string) {
      const last = known.size ? known.get(workId) : undefined;
      if (last?.by !== by) return;
      known.delete(workId);
      const { by: _by, ...named } = last;
      tell?.({ workId, ...named, readable: true });
    },
  };
}

/** Read records of one item. Only a list, and only for a record that can't be
 * decoded, gives `instead`: a failure of the store ends the whole read. */
export function readable<T>(
  db: Queries,
  read: () => T,
  instead: (error: unknown) => T,
): T {
  try {
    return read();
  } catch (error) {
    if (!isForLists(db) || !isUnreadableRecord(error)) throw error;
    db.passOver?.();
    return instead(error);
  }
}

/** What is known of an item before any of its records is decoded. */
export interface ListedRef {
  readonly workId: string;
  readonly ref: SourceItemRef;
  readonly changedAtMs: number;
  readonly sourceOpen: boolean;
}

/** What the plain columns say of an item with a damaged record. */
function unreadableItem(
  db: Queries,
  { workId, ref, changedAtMs, sourceOpen }: ListedRef,
): { readonly work: WorkItem; readonly attempt?: number } | undefined {
  const row = first<FacetedRow>(
    db,
    sql`SELECT ${sourceItemFields} FROM source_item AS i
      WHERE i.p=${ref.partition} AND i.item=${ref.item}`,
  );
  if (!row) return undefined;
  const newest = first<{
    attempt_no: bigint;
    granted_ms: bigint;
    terminal: string | null;
  }>(
    db,
    sql`SELECT attempt_no,granted_ms,terminal FROM attempt
      WHERE p='work' AND work_id=${workId} ORDER BY attempt_no DESC LIMIT 1`,
  );
  return {
    ...(newest ? { attempt: Number(newest.attempt_no) } : {}),
    work: {
      workId,
      item: decodeItem({
        ...row,
        family_revision: "{}",
        presence: "{}",
        facets: "[]",
      }),
      unreadable: true,
      open: sourceOpen || newest?.terminal === null,
      changedAtMs: Math.max(changedAtMs, Number(newest?.granted_ms ?? 0)),
      controls: [],
    },
  };
}

/** Reads an item as a list shows it, also when one of its records is damaged. */
export const listedReads =
  (db: Queries, damaged: DamagedWork) =>
  (
    by: "list" | "item",
    listed: ListedRef,
    read: () => WorkItem | undefined,
  ): WorkItem | undefined =>
    readable(
      db,
      () => {
        const work = read();
        damaged.read(by, listed.workId);
        return work;
      },
      () => {
        const found = unreadableItem(db, listed);
        if (found) damaged.found(by, listed.workId, found.attempt);
        return found?.work;
      },
    );
