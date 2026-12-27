// Scope: what the Web Push worker reads beside the viewer feed: the open pulls
// in pages, and the decision that first showed each transition.
import { sql } from "drizzle-orm/sql";
import { setImmediate } from "node:timers/promises";
import { type Queries, readQuery, storedInteger } from "./connection.ts";
import { type FeedChange, FEED_DECISIONS } from "./feed-changes.ts";
import type { SourceItemRef } from "./source-model.ts";
import { workIdOf } from "./work-id.ts";
import { type WorkRepository, within } from "./work-repositories.ts";

const AUDIENCE = "push";
/** Items one page looks at. Most pulls of an old repository are closed. */
const ITEMS_PER_PAGE = 64;
const WORK_PER_TURN = 4;

/** Expand control targets through the target_orders index, reading each page
 * in its own turn. */
async function* targetOrderPages(db: Queries, targets: readonly string[]) {
  for (const target of targets) {
    let after = "";
    while (true) {
      await setImmediate();
      const page = readQuery(() =>
        db.all<{ work_id: string }>(
          sql`SELECT work_id FROM work_order
              WHERE p='work' AND target=${target} AND work_id>${after}
              ORDER BY work_id LIMIT ${WORK_PER_TURN}`,
        ),
      );
      yield page;
      const last = page.at(-1);
      if (!last || page.length < WORK_PER_TURN) break;
      after = last.work_id;
    }
  }
}

/** Inspect the direct and target-expanded work of one decision in batches. */
export async function collectPushTransitions(
  db: Queries,
  change: FeedChange,
  keysOf: (workId: string) => readonly string[],
): Promise<readonly string[]> {
  const direct = new Set([
    ...change.items,
    ...(change.waiting ?? []),
    ...change.work,
    ...change.targets,
  ]);
  const keys = new Set<string>();
  const inspect = (id: string) => {
    for (const key of keysOf(id)) keys.add(key);
  };
  let inspected = 0;
  for (const id of direct) {
    if (inspected > 0 && inspected % WORK_PER_TURN === 0) await setImmediate();
    inspect(id);
    inspected += 1;
  }
  for await (const page of targetOrderPages(db, change.targets)) {
    for (const { work_id } of page) {
      if (!direct.has(work_id)) inspect(work_id);
    }
  }
  return [...keys];
}

/** Keep the transition keys that were active right after this decision, for as
 * long as the feed keeps the decision itself. The feed only says which work
 * changed last, so a later edit would otherwise hide when a key appeared. */
export function recordPushTransitions(
  db: Queries,
  serial: number,
  keys: readonly string[],
) {
  if (keys.length === 0) return;
  db.run(sql`INSERT INTO stream_delta (p,audience,stream_seq,part,revision,binding,delta)
    VALUES ('work',${AUDIENCE},${serial},0,${serial},'',${JSON.stringify(keys)})`);
  db.run(sql`DELETE FROM stream_delta WHERE p='work' AND audience=${AUDIENCE}
    AND stream_seq<=${serial - FEED_DECISIONS}`);
}

export function pushReadOperations(db: Queries) {
  return {
    /** One page of the open pulls used to seed the Web Push ready count. It
     * walks the primary key and ends after `limit` pulls or a fixed number of
     * items, so a page can be empty while `after` still names a next one. */
    openPullIds: (
      repositoryIds: readonly WorkRepository[],
      after: SourceItemRef | undefined,
      limit: number,
    ) =>
      readQuery(() => {
        const rows = db.all<SourceItemRef & { wanted: bigint }>(
          sql`SELECT p AS partition, item, source_kind='pull' AND closed_ms IS NULL
                AND ${within(repositoryIds, "source_item")} AS wanted
              FROM source_item
              WHERE (p,item)>(${after?.partition ?? "repo:"},${after?.item ?? ""}) AND p<'repo;'
              ORDER BY p,item LIMIT ${ITEMS_PER_PAGE}`,
        );
        const wanted = rows.filter((row) => Number(row.wanted) === 1);
        const page = wanted.slice(0, limit);
        const end = wanted.length > limit ? page.at(-1) : rows.at(-1);
        const more = wanted.length > limit || rows.length === ITEMS_PER_PAGE;
        return {
          workIds: page.map(workIdOf).filter((id) => id !== undefined),
          after:
            more && end
              ? { partition: end.partition, item: end.item }
              : undefined,
        };
      }),

    /** Every key that a decision after `afterSerial` left active, with the
     * first such decision. It reads those decisions only. */
    pushTransitionsAfter: (afterSerial: number) =>
      readQuery(() =>
        db
          .all<{ key: string; serial: bigint }>(
            sql`SELECT k.value AS key, MIN(d.stream_seq) AS serial
              FROM stream_delta AS d, json_each(d.delta) AS k
              WHERE d.p='work' AND d.audience=${AUDIENCE} AND d.stream_seq>${afterSerial}
              GROUP BY k.value`,
          )
          .map(({ key, serial }) => ({
            dedupKey: key,
            serial: storedInteger(serial, "stream_delta.stream_seq"),
          })),
      ),

    /** The first decision after `afterSerial` that left each key active. A key
     * is absent when no decision recorded it. */
    pushTransitionsSince: (
      afterSerial: number,
      keys: readonly string[],
    ): ReadonlyMap<string, number> =>
      readQuery(() => {
        if (keys.length === 0) return new Map();
        const rows = db.all<{ key: string; serial: bigint }>(
          sql`SELECT k.value AS key, MIN(d.stream_seq) AS serial
              FROM stream_delta AS d, json_each(d.delta) AS k
              WHERE d.p='work' AND d.audience=${AUDIENCE} AND d.stream_seq>${afterSerial}
                AND k.value IN (SELECT value FROM json_each(${JSON.stringify(keys)}))
              GROUP BY k.value`,
        );
        return new Map(
          rows.map(({ key, serial }) => [
            key,
            storedInteger(serial, "stream_delta.stream_seq"),
          ]),
        );
      }),
  };
}
