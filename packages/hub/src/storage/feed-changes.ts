// Scope: which work a decision changed, read from the rows it wrote. One entry
// is kept for all viewers. It names work and carries none of its text, so a
// deleted item leaves nothing behind here and each reader's scope applies when
// the feed is read. Replaying a decision writes the same entry again.
import { sql } from "drizzle-orm/sql";
import type { Queries } from "./connection.ts";
import { canonicalJson } from "./records.ts";
import type { RowWrite, StoredCells } from "./row-changes.ts";
import { workIdOf } from "./work-id.ts";

export interface FeedChange {
  /** Work whose source facts or links changed. */
  readonly items: readonly string[];
  /** Work whose order, offer or attempt changed. */
  readonly work: readonly string[];
  /** What a hold or a stop names: work, or the target of some. */
  readonly targets: readonly string[];
  /** The repository some work belonged to before and does not any more. */
  readonly left: Readonly<Record<string, string>>;
}

/** Decisions a feed position stays valid for. */
export const FEED_DECISIONS = 20_000;

/** The columns a work row shows. A new evaluation of the same facts is none. */
const ORDER_COLUMNS = ["target", "evidence_rev", "remaining"];

const moved = ({ before, after }: RowWrite, columns: readonly string[]) =>
  !before ||
  !after ||
  columns.some((column) => before[column] !== after[column]);

export function feedChangeOf(
  writes: readonly RowWrite[],
): FeedChange | undefined {
  const items = new Set<string>();
  const work = new Set<string>();
  const targets = new Set<string>();
  const left = new Map<string, string>();

  function touch(partition: unknown, item: unknown) {
    const workId = workIdOf({
      partition: String(partition),
      item: String(item),
    });
    if (workId !== undefined) items.add(workId);
    return workId;
  }

  function source({ before, after }: RowWrite, row: StoredCells) {
    const workId = touch(row.p, row.item);
    if (workId === undefined || typeof before?.repo !== "string") return;
    if (before.repo !== after?.repo) left.set(workId, before.repo);
  }

  for (const write of writes) {
    const row = write.after ?? write.before;
    if (!row) continue;
    switch (write.table) {
      case "source_item":
        source(write, row);
        break;
      case "item_facet":
        touch(row.p, row.item);
        break;
      case "item_edge":
        touch(row.p, row.item);
        touch(row.peer_p, row.peer);
        break;
      case "work_order":
        if (moved(write, ORDER_COLUMNS)) work.add(String(row.work_id));
        break;
      case "offer":
      case "attempt":
        work.add(String(row.work_id));
        break;
      case "control_request":
        targets.add(String(row.target));
    }
  }
  if (!items.size && !work.size && !targets.size) return undefined;
  return {
    items: [...items],
    work: [...work],
    targets: [...targets],
    left: Object.fromEntries(left),
  };
}

/** Store what the decision with this serial changed, in its own commit. These
 * rows are not in the recovery log, because they follow from what is. */
export function recordFeedChange(
  db: Queries,
  serial: number,
  change: FeedChange | undefined,
) {
  if (!change) return;
  db.run(sql`INSERT INTO stream_delta (p,audience,stream_seq,part,revision,binding,delta)
    VALUES ('work','viewer',${serial},0,${serial},'',${canonicalJson({ ...change, left: { ...change.left } })})`);
  db.run(sql`DELETE FROM stream_delta WHERE p='work' AND audience='viewer'
    AND stream_seq<=${serial - FEED_DECISIONS}`);
  // Copied rows may carry the details of an item that was deleted or moved to
  // another repository, also inside the rows of work it is linked to.
  if (Object.keys(change.left).length)
    db.run(sql`DELETE FROM query_snapshot WHERE p='work'`);
}
