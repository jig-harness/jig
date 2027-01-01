// Scope: what the notices to devices read of one item: strictly first, and only
// where a damaged record ended that, once more and past it, as the Work page
// reads it. A failure that is no damage ends the read, as everywhere.
import { sql } from "drizzle-orm/sql";
import { dropped } from "../../../../plugin/shared/dropped.ts";
import { storageFailure } from "./connection.ts";
import { newestAttemptNo, noteDamaged } from "./damaged-work.ts";
import type { RepairServing } from "./host-load.ts";
import { observedQueries } from "./observed-queries.ts";
import {
  isUnreadableRecord,
  markPastDamage,
  type PastDamage,
  tried,
} from "./past-damage.ts";
import { openedByWork } from "./publication.ts";
import { type PushTransitionReads, pushTransitionReads } from "./push-seed.ts";
import type { RecoveryStore, StoreReader } from "./recovery-store.ts";

export type NoticeReads = Pick<
  PushTransitionReads,
  "workItem" | "escalatedEffectsOf" | "mergeWishOf"
>;

/** The reads of some items in one turn. They share one reader past damage,
 * which is opened for the first item that needs it. */
export interface PastNoticeReads extends Disposable {
  /** What `run` finds of this item with the strict reads. Where a damaged
   * record ends them, it is asked again past that: the item may only be linked
   * to the damaged one. An item that is damaged itself is `unreadable`. */
  read<T>(
    workId: string,
    strict: NoticeReads,
    run: (reads: NoticeReads) => T,
  ): T | "unreadable";
}

export const noticeReader =
  (
    openReader: RecoveryStore["openReader"],
    serves: RepairServing,
    report: (past: PastDamage) => void,
  ) =>
  (atMs: number): PastNoticeReads => {
    let reader: StoreReader | undefined;
    let opened: ReturnType<typeof open> | undefined;
    function open() {
      reader = openReader();
      reader.db.run(sql`BEGIN`);
      const pinned = new Map<string, unknown>();
      const past = markPastDamage(pinned);
      const db = observedQueries(reader.db, pinned);
      // Every item shares the writes that opened pull requests. Damage in one
      // ends the read here, before it could pass for that of an item.
      openedByWork(db, []);
      return { db, past, reads: pushTransitionReads(db, () => atMs, serves) };
    }
    function readPast<T>(workId: string, run: (reads: NoticeReads) => T) {
      opened ??= open();
      const { db, past, reads } = opened;
      let isDamaged = false;
      const found = tried<T | undefined>(
        db,
        () =>
          run({
            ...reads,
            workItem(...asked) {
              const work = reads.workItem(...asked);
              // No list can show one whose revision can't be read: damaged too.
              isDamaged =
                work?.unreadable === true || past.unlisted.has(workId);
              return isDamaged ? undefined : work;
            },
          }),
        () => {
          isDamaged = true;
          noteDamaged(db, workId, newestAttemptNo(db, workId));
          return undefined;
        },
      );
      report(past);
      return isDamaged ? "unreadable" : (found as T);
    }
    return {
      read(workId, strict, run) {
        try {
          return run(strict);
        } catch (error) {
          if (!isUnreadableRecord(error)) throw error;
          dropped(error, "the item is read again, past what is damaged");
        }
        try {
          return readPast(workId, run);
        } catch (error) {
          throw storageFailure(error);
        }
      },
      [Symbol.dispose]: () => reader?.close(),
    };
  };
