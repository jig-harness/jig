// Scope: keeping the row of each merged change. Upkeep finds the changes by the
// time of their merge and looks again at one that a later decision told something
// of. What is left to do is held in memory: a Hub that starts again looks at every
// change that still has its time, and so also at what an older Hub took in.
import { sql } from "drizzle-orm/sql";
import { CLAIM_FACTS } from "../claim-facts.ts";
import { first, type Queries } from "../connection.ts";
import { openedByIndex } from "../publication.ts";
import { TAKEOVER_FAMILY, takenPullIds } from "../pull-takeover.ts";
import { PULL_READINESS } from "../round-waits.ts";
import type { RowWrite, StoredCells } from "../row-changes.ts";
import { sourceItemOf, workIdOf } from "../work-id.ts";
import { CHANGE_RECORD, withoutRuns } from "./change-record.ts";
import {
  type BuiltChange,
  buildChange,
  type Merged,
  sizesOf,
  writeChange,
} from "./change-row.ts";
import { issuesOfPull } from "./change-runs.ts";
import type { SizesSoFar } from "./change-sizes.ts";
import { readable } from "./kept-names.ts";
import { dayOf, keptAfter } from "./periods.ts";
import { RUN_RECORD } from "./run-record.ts";
import type { Openings } from "./samples.ts";

/** How many changes one decision looks at. */
const LOOKS = 8;
/** How many merged pull requests one decision finds. */
const PAGE = 200;
/** How many rows one decision reads whole. */
const ROWS = 20;
/** With more to look at again than this, all are. */
const MAX_MARKED = 500;

interface Sweep {
  /** The last merge that was found, or undefined after all of them. */
  after: readonly [closedMs: number, item: string] | undefined;
  /** The items to look at. */
  readonly queue: Set<string>;
  /** The reads of the first item, as far as they were gone through. */
  reading?: { readonly item: string; readonly sizes: SizesSoFar };
  /** The day on which the runs were last looked at for their age, and the last
   * row of a look that goes on. */
  agedDay: number;
  agedAfter: string;
}

const isEnded = (state: unknown) => state === "merged" || state === "closed";
const pullIdOf = (row: StoredCells) =>
  workIdOf({ partition: String(row.p), item: String(row.item) });

/** The merged pull requests of a partition that still have their time, by the
 * index of their end. */
function findMerged(
  tx: Queries,
  partition: string,
  [closedMs, item]: readonly [number, string],
) {
  return tx.all<{ item: string; closed_ms: bigint }>(
    sql`SELECT item,closed_ms FROM source_item WHERE p=${partition}
      AND closed_ms>=${closedMs} AND (closed_ms,item)>(${closedMs},${item})
      AND source_kind='pull' AND source_state='merged'
      ORDER BY closed_ms,item LIMIT ${PAGE}`,
  );
}

function mergedPull(
  tx: Queries,
  partition: string,
  item: string,
): Merged | undefined {
  const row = first<{
    closed_ms: bigint | null;
    head_sha: string | null;
    base_sha: string | null;
  }>(
    tx,
    sql`SELECT closed_ms,head_sha,base_sha FROM source_item WHERE p=${partition}
      AND item=${item} AND source_kind='pull' AND source_state='merged'`,
  );
  return row?.closed_ms === undefined || row.closed_ms === null
    ? undefined
    : {
        ref: { partition, item },
        endMs: Number(row.closed_ms),
        head: row.head_sha,
        base: row.base_sha,
      };
}

/** Take the runs that have had their time out of the changes that have not. A run
 * goes at the start of a day, so one look on each is enough. */
function forgetOldRuns(
  tx: Queries,
  partition: string,
  sweep: Sweep,
  nowMs: number,
): "wrote" | "more" | "done" {
  const today = dayOf(nowMs);
  if (sweep.agedDay === today) return "done";
  const cutMs = keptAfter(nowMs);
  const page = tx.all<{ entity: string; revision: bigint; body: string }>(
    sql`SELECT entity,revision,body FROM event_record WHERE p=${partition}
      AND family=${CHANGE_RECORD} AND entity>${sweep.agedAfter}
      ORDER BY entity LIMIT ${ROWS}`,
  );
  let hasWritten = false;
  for (const { entity, revision, body } of page) {
    const left = readable(() =>
      withoutRuns(body, ({ dayMs }) => dayMs <= cutMs),
    );
    if (left === undefined) continue;
    tx.run(sql`UPDATE event_record SET body=${left} WHERE p=${partition}
      AND family=${CHANGE_RECORD} AND entity=${entity} AND revision=${revision}`);
    hasWritten = true;
  }
  // The next step reads this page again, since the decision may be undone.
  if (hasWritten) return "wrote";
  const last = page.length === ROWS ? page.at(-1) : undefined;
  sweep.agedAfter = last?.entity ?? "";
  if (last) return "more";
  sweep.agedDay = today;
  return "done";
}

/** What the row of an ended pull request takes from its item. */
const ENDED_CELLS = ["source_state", "closed_ms", "head_sha", "base_sha"];

export function changeUpkeep(openingsFor: (tx: Queries) => Openings) {
  const sweeps = new Map<string, Sweep>();
  /** Work whose runs a decision told something of. */
  const worked = new Set<string>();
  /** The items with a new governed read, by their partition. */
  const read = new Map<string, Set<string>>();
  /** Pull requests that ended or opened again, which can move the runs of others. */
  const ended = new Set<string>();

  function reset() {
    sweeps.clear();
    worked.clear();
    read.clear();
    ended.clear();
  }

  function markRecord(row: StoredCells) {
    if (row.family === PULL_READINESS) {
      const items = read.get(String(row.p)) ?? new Set();
      read.set(String(row.p), items.add(String(row.entity)));
    }
    if (row.family === RUN_RECORD || row.family === CLAIM_FACTS)
      worked.add(String(row.entity));
    if (row.family !== TAKEOVER_FAMILY) return;
    const id = workIdOf({
      partition: String(row.p),
      item: String(row.entity),
    });
    if (id) ended.add(id);
  }

  function markItem({ before, after }: RowWrite) {
    if (
      !after ||
      !String(after.p).startsWith("repo:") ||
      !(isEnded(after.source_state) || isEnded(before?.source_state)) ||
      ENDED_CELLS.every((cell) => before?.[cell] === after[cell])
    )
      return;
    const id = pullIdOf(after);
    if (id) ended.add(id);
  }

  function markEffect({ before, after }: RowWrite) {
    if (
      after &&
      (before?.status !== after.status || before?.evidence !== after.evidence)
    )
      worked.add(String(after.work_id));
  }

  function committed(writes: readonly RowWrite[]) {
    // Nobody looks yet, and the first look finds everything.
    if (sweeps.size === 0) return;
    for (const write of writes) {
      if (write.table === "source_item") markItem(write);
      else if (write.table === "effect") markEffect(write);
      else if (write.table === "event_record" && write.after)
        markRecord(write.after);
    }
    if (worked.size + ended.size > MAX_MARKED) reset();
  }

  /** The pull requests that the marked work can count for: all that its issues led
   * to, and those of the other issues of each. */
  function pullsOfMarked(tx: Queries): ReadonlySet<string> {
    const pulls = new Set<string>();
    const works = new Set([...worked, ...ended]);
    // The set takes in what is added while it is walked.
    for (const workId of works) {
      if (!workId.startsWith("pull:")) {
        for (const { pullId } of openedByIndex(tx, [workId])) works.add(pullId);
        for (const pullId of takenPullIds(tx, workId)) works.add(pullId);
        continue;
      }
      pulls.add(workId);
      for (const issue of issuesOfPull(tx, workId, openingsFor(tx)))
        works.add(issue);
    }
    return pulls;
  }

  function queueMarked(tx: Queries) {
    for (const pullId of pullsOfMarked(tx)) {
      const ref = sourceItemOf(pullId);
      if (ref) sweeps.get(ref.partition)?.queue.add(ref.item);
    }
    worked.clear();
    ended.clear();
  }

  /** Look again at the merged ones that a read came in for. Most reads are of open
   * pull requests. */
  function queueRead(tx: Queries, partition: string, { queue }: Sweep) {
    const items = read.get(partition);
    if (!items) return;
    read.delete(partition);
    for (const { item } of tx.all<{ item: string }>(
      sql`SELECT item FROM source_item WHERE p=${partition} AND source_state='merged'
        AND item IN (SELECT value FROM json_each(${JSON.stringify([...items])}))`,
    ))
      queue.add(item);
  }

  /** Look at one change. A change that can't be read is passed over, so it stops
   * no upkeep. */
  function look(
    tx: Queries,
    partition: string,
    sweep: Sweep,
    item: string,
    nowMs: number,
  ): "wrote" | "reads" | "same" {
    const merged = mergedPull(tx, partition, item);
    if (!merged) return "same";
    const built = readable((): BuiltChange | undefined =>
      buildChange(tx, merged, openingsFor(tx), nowMs),
    );
    if (!built) return "same";
    const so = sweep.reading?.item === item ? sweep.reading.sizes : undefined;
    const { sizes, isDone } = sizesOf(tx, merged, built, so);
    if (!isDone) {
      sweep.reading = { item, sizes };
      return "reads";
    }
    if (writeChange(tx, merged, built, sizes)) return "wrote";
    return "same";
  }

  /** Look at the first of the queue. One stays in it until its row is known to be
   * written, or until all of its reads were gone through. */
  function lookAtPage(
    tx: Queries,
    partition: string,
    sweep: Sweep,
    nowMs: number,
  ) {
    for (const item of [...sweep.queue].slice(0, LOOKS)) {
      const outcome = look(tx, partition, sweep, item, nowMs);
      if (outcome === "reads") return;
      if (sweep.reading?.item === item) delete sweep.reading;
      if (outcome === "same") sweep.queue.delete(item);
    }
  }

  /** Keep the next changes that have something new, and answer true while there may
   * be more to look at. */
  function advance(tx: Queries, partition: string, nowMs: number): boolean {
    if (!partition.startsWith("repo:")) return false;
    const sweep: Sweep = sweeps.get(partition) ?? {
      after: [keptAfter(nowMs), ""],
      queue: new Set(),
      agedDay: -1,
      agedAfter: "",
    };
    sweeps.set(partition, sweep);
    if (worked.size + ended.size > 0) queueMarked(tx);
    queueRead(tx, partition, sweep);
    const aged = forgetOldRuns(tx, partition, sweep, nowMs);
    if (aged !== "done") return true;
    lookAtPage(tx, partition, sweep, nowMs);
    if (sweep.queue.size > 0) return true;
    if (!sweep.after) return false;
    const found = findMerged(tx, partition, sweep.after);
    for (const { item } of found) sweep.queue.add(item);
    const last = found.length === PAGE ? found.at(-1) : undefined;
    sweep.after = last && [Number(last.closed_ms), last.item];
    return found.length > 0;
  }

  return { advance, committed, reset };
}
