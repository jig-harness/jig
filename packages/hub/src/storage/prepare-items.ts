// Scope: read what loading the items of a list asks for, for many items at
// once. `item-facts.ts` keeps the answers, and the single reads find them
// there. A list on a database server costs one round trip for each statement,
// so the number of statements must not follow the number of items.
import { sql } from "drizzle-orm/sql";
import type { Queries } from "./connection.ts";
import {
  addFacts,
  eventKey,
  FACTS,
  type ItemFacts,
  itemFacts,
  sourceKey,
  keepFacts,
  noFacts,
  type PullOpenings,
  runKey,
  type WorkRows,
} from "./item-facts.ts";
import { ROUND_HELD_BACK } from "./held-back.ts";
import { holdsWork } from "./lapse.ts";
import {
  agentRunFields,
  type AgentRunRow,
  type OpenedPull,
  openedByWork,
  readPullOpenings,
} from "./publication.ts";
import { pastDamage, triedInSteps } from "./past-damage.ts";
import { SETTLEMENT_FAMILY } from "./pull-settlement.ts";
import { AWAITED_ISSUE } from "./awaited-issue.ts";
import { TAKEOVER_FAMILY, takenPullIds } from "./pull-takeover.ts";
import { SOURCE_INELIGIBLE_FAMILY } from "./repo-hold-labels.ts";
import { PULL_READINESS } from "./round-waits.ts";
import { changeField, changeReader } from "./source-change.ts";
import type { SourceEventFamily, StoredEvent } from "./source-events.ts";
import { type FacetedRow, sourceItemFields } from "./source-items.ts";
import type { AssertedEdge } from "./source-links.ts";
import type { SourceItemRef } from "./source-model.ts";
import { STANDING_WAIT } from "./standing-waits.ts";
import { isOpen } from "./work-groups.ts";
import { sourceItemOf } from "./work-id.ts";

/** The records whose newest entry loading an item reads. */
const FAMILIES: readonly SourceEventFamily[] = [
  PULL_READINESS,
  "readiness-attempt",
  "coverage-gap",
  SETTLEMENT_FAMILY,
  ROUND_HELD_BACK,
  STANDING_WAIT,
  TAKEOVER_FAMILY,
  AWAITED_ISSUE,
];

/** How many items are read together. More would hold the loop for longer. */
const PREPARED_ITEMS = 200;

/** Of how many items one read keeps the facts. The lists of a page show mostly
 * the same ones. A longer list starts again, so that they stay few. Items
 * beyond that in one call are read one by one. */
const KEPT_ITEMS = 2_000;

const listed = (values: readonly unknown[]) =>
  sql`json_each(${JSON.stringify(values)})`;

/** The pairs of a list as columns `p` and `item` of `k`, in their order. */
const keyed = (refs: readonly SourceItemRef[]) =>
  sql`(SELECT key AS n,json_extract(value,'$[0]') AS p,json_extract(value,'$[1]') AS item
    FROM ${listed(refs.map(({ partition, item }) => [partition, item]))}) AS k`;

function* readItems(
  db: Queries,
  facts: ItemFacts,
  refs: readonly SourceItemRef[],
  isListed: boolean,
): Generator<void, void> {
  const asked = refs.filter(({ partition, item }) => {
    const found = facts.items.get(sourceKey(partition, item));
    // One that another item led to has not all that a list shows of its own.
    return found === undefined || (isListed && found?.isListed === false);
  });
  if (!asked.length) return;
  const rows = db.all<
    FacetedRow & {
      open: bigint;
      changed: bigint | null;
    }
  >(
    sql`SELECT ${sourceItemFields},${isOpen} AS open,
        ${isListed ? changeField(db, undefined) : sql`NULL AS changed`}
      FROM ${keyed(asked)} CROSS JOIN source_item AS i ON i.p=k.p AND i.item=k.item`,
  );
  const changeOf = isListed
    ? yield* changeReader(db, undefined, rows)
    : undefined;
  for (const { partition, item } of asked)
    facts.items.set(sourceKey(partition, item), null);
  for (const { open, changed, ...row } of rows)
    facts.items.set(sourceKey(row.p, row.item), {
      row: row as unknown as FacetedRow,
      open,
      isListed,
      changed: changeOf ? changeOf(row.p, row.item) : changed,
    });
}

function readEvents(
  db: Queries,
  facts: ItemFacts,
  refs: readonly SourceItemRef[],
) {
  const asked = refs.filter(
    ({ partition, item }) =>
      !facts.events.has(eventKey(partition, TAKEOVER_FAMILY, item)),
  );
  if (!asked.length) return;
  const rows = db.all<
    StoredEvent & { p: string; family: string; entity: string }
  >(
    sql`SELECT e.p,e.family,e.entity,e.revision,e.occurred_ms,e.body
      FROM ${keyed(asked)} CROSS JOIN ${listed(FAMILIES)} AS f CROSS JOIN event_record AS e
      WHERE e.p=k.p AND e.family=f.value AND e.entity=k.item
        AND e.revision=(SELECT MAX(n.revision) FROM event_record AS n
          WHERE n.p=k.p AND n.family=f.value AND n.entity=k.item)`,
  );
  for (const { partition, item } of asked)
    for (const family of FAMILIES)
      facts.events.set(eventKey(partition, family, item), null);
  for (const { p, family, entity, ...row } of rows)
    facts.events.set(eventKey(p, family, entity), { row });
}

function readEdges(
  db: Queries,
  facts: ItemFacts,
  refs: readonly SourceItemRef[],
) {
  const found = new Map(refs.map((_, n) => [n, [] as AssertedEdge[]]));
  for (const { n, ...edge } of db.all<AssertedEdge & { n: bigint }>(
    sql`SELECT n,relation,0 AS incoming,peer_p AS partition,peer AS item,assertion_source,source_rev
        FROM ${keyed(refs)} CROSS JOIN item_edge AS e ON e.p=k.p AND e.item=k.item
      UNION ALL
      SELECT n,relation,1,e.p,e.item,assertion_source,source_rev
        FROM ${keyed(refs)} CROSS JOIN item_edge AS e ON e.peer_p=k.p AND e.peer=k.item
      ORDER BY 1,2,3,4,5,6`,
  ))
    found.get(Number(n))?.push(edge);
  for (const [n, { partition, item }] of refs.entries())
    facts.edges.set(sourceKey(partition, item), found.get(n) ?? []);
}

/** Which rows each piece of work has. Most have few, so the reads of the rows
 * themselves are left to those that do. */
function readWork(db: Queries, facts: ItemFacts, ids: readonly string[]) {
  const asked = [...new Set(ids)].filter((id) => !facts.work.has(id));
  if (!asked.length) return;
  const has = (rows: ReturnType<typeof sql>) =>
    sql`EXISTS (SELECT 1 FROM ${rows})`;
  for (const { id, ...row } of db.all<
    { id: string } & Record<keyof WorkRows, bigint>
  >(
    sql`SELECT k.value AS id,
        ${has(sql`work_order WHERE p='work' AND work_id=k.value`)} AS "order",
        ${has(sql`offer WHERE p='work' AND work_id=k.value`)} AS offer,
        ${has(sql`attempt WHERE p='work' AND work_id=k.value`)} AS attempt,
        ${has(sql`attempt WHERE p='work' AND work_id=k.value AND terminal IS NULL`)} AS "openAttempt",
        ${has(sql`effect WHERE p='work' AND work_id=k.value`)} AS effect,
        ${has(sql`effect WHERE p='work' AND work_id=k.value AND ${holdsWork}`)} AS unsettled,
        ${has(sql`control_request WHERE p='work' AND target=k.value AND action='hold'
          AND actor='hub' AND request_id LIKE 'refused:%' AND disposition IS NULL`)} AS "refusalHold",
        ${has(sql`event_record WHERE p='work' AND family=${SOURCE_INELIGIBLE_FAMILY}
          AND entity=k.value`)} AS ineligible,
        ${has(sql`offer WHERE p='work' AND work_id=k.value AND status='pending'`)} AS "pendingOffer",
        ${has(sql`event_record WHERE p='work' AND family='offer-decline' AND binding=k.value`)} AS decline,
        ${has(sql`control_request WHERE p='work' AND target=k.value AND action='retry'
          AND disposition IS NULL`)} AS retry,
        ${has(sql`effect WHERE p='work' AND work_id=k.value AND effect_kind='forge.write'`)} AS "forgeWrite"
      FROM ${listed(asked)} AS k`,
  ))
    facts.work.set(
      id,
      Object.fromEntries(
        Object.entries(row).map(([name, found]) => [name, found === 1n]),
      ) as unknown as WorkRows,
    );
}

function readWishes(db: Queries, facts: ItemFacts, pulls: readonly string[]) {
  for (const id of pulls) facts.wishes.set(id, null);
  if (!pulls.length) return;
  for (const { id, body } of db.all<{ id: string; body: string }>(
    sql`SELECT pull_id AS id,body FROM merge_wish
      WHERE p='work' AND pull_id IN (SELECT value FROM ${listed(pulls)})`,
  ))
    facts.wishes.set(id, body);
}

/** The runs of the attempts that opened pull requests, as `agentRunOf` finds
 * the one of a single attempt. */
function readRuns(
  db: Queries,
  facts: ItemFacts,
  opened: readonly OpenedPull[],
) {
  if (!opened.length) return;
  for (const { workId, attempt } of opened)
    facts.runs.set(runKey(workId, attempt), null);
  for (const row of db.all<
    AgentRunRow & { work_id: string; attempt_no: bigint }
  >(
    sql`SELECT work_id,attempt_no,${agentRunFields},
        json_extract(target_body,'$.route.account') AS account
      FROM (SELECT (SELECT rowid FROM effect WHERE p='work'
            AND work_id=json_extract(k.value,'$[0]') AND attempt_no=json_extract(k.value,'$[1]')
            AND effect_kind='launch' AND json_extract(evidence,'$.startedAtMs') IS NOT NULL
          ORDER BY json_extract(evidence,'$.startedAtMs') DESC,consumed_ms DESC,reservation DESC
          LIMIT 1) AS launch
        FROM ${listed(opened.map(({ workId, attempt }) => [workId, attempt]))} AS k) AS r
      CROSS JOIN effect ON effect.rowid=r.launch`,
  ))
    facts.runs.set(runKey(row.work_id, Number(row.attempt_no)), row);
}

const originsOf = ({ pulls, ways }: PullOpenings) => [
  ...pulls.map(({ workId }) => workId),
  ...ways.map(({ work_id }) => work_id),
];

/** The items and the work that these items lead to: the other end of their
 * links, and the pull requests or issues behind them. */
function related(
  db: Queries,
  facts: ItemFacts,
  ids: readonly string[],
  own: readonly SourceItemRef[],
) {
  const work = ids.flatMap((id) => [
    ...(facts.opened.get(id) ?? []).map(({ pullId }) => pullId),
    ...(facts.openings.has(id)
      ? originsOf(facts.openings.get(id) as PullOpenings)
      : []),
    ...takenPullIds(db, id),
  ]);
  const peers = own.flatMap(({ partition, item }) =>
    (facts.edges.get(sourceKey(partition, item)) ?? []).map((edge) => ({
      partition: edge.partition,
      item: edge.item,
    })),
  );
  const refs = new Map(
    [...peers, ...work.flatMap((id) => sourceItemOf(id) ?? [])].map(
      (ref) => [sourceKey(ref.partition, ref.item), ref] as const,
    ),
  );
  return { work, refs: [...refs.values()] };
}

/** Read the facts of those of these items that this read has not prepared yet.
 * It pauses after each statement. A connection that may write keeps none. */
export function* prepareItems(
  db: Queries,
  workIds: readonly string[],
): Generator<void, void> {
  if (!db.pinned) return;
  if (pastDamage(db)) yield* preparePast(db, workIds);
  else yield* prepareAll(db, workIds);
}

/** One damaged record ends the read of all its neighbours too, so halves are
 * read until it is alone. That item then has no prepared facts: its own reads
 * find the damage. */
function* preparePast(
  db: Queries,
  workIds: readonly string[],
): Generator<void, void> {
  const kept = itemFacts(db);
  db.pinned?.delete(FACTS);
  const isRead = yield* triedInSteps(db, prepareAll(db, workIds));
  const added = isRead ? itemFacts(db) : undefined;
  const isFull = (kept?.prepared.size ?? 0) + workIds.length > KEPT_ITEMS;
  if (kept && !(added && isFull)) {
    keepFacts(db, kept);
    if (added) addFacts(kept, added);
  }
  if (isRead || workIds.length < 2) return;
  const half = Math.ceil(workIds.length / 2);
  yield* preparePast(db, workIds.slice(0, half));
  yield* preparePast(db, workIds.slice(half));
}

function* prepareAll(
  db: Queries,
  workIds: readonly string[],
): Generator<void, void> {
  const kept = itemFacts(db);
  const ids = workIds
    .filter((id) => !kept?.prepared.has(id) && sourceItemOf(id))
    .slice(0, KEPT_ITEMS);
  if (!ids.length) return;
  const facts =
    kept && kept.prepared.size + ids.length <= KEPT_ITEMS ? kept : noFacts();
  const refs = ids.flatMap((id) => sourceItemOf(id) ?? []);
  const pulls = ids.filter((id) => id.startsWith("pull:"));
  const issues = ids.filter((id) => !id.startsWith("pull:"));
  yield* readItems(db, facts, refs, true);
  yield;
  readEvents(db, facts, refs);
  yield;
  readEdges(db, facts, refs);
  yield;
  for (const [id, openings] of readPullOpenings(db, pulls))
    facts.openings.set(id, openings);
  yield;
  const opened = Map.groupBy(
    issues.length ? openedByWork(db, issues) : [],
    ({ workId }) => workId,
  );
  for (const id of issues) facts.opened.set(id, opened.get(id) ?? []);
  yield;
  readWishes(db, facts, pulls);
  yield;
  const { work, refs: others } = related(db, facts, ids, refs);
  yield* readItems(db, facts, others, false);
  yield;
  readEvents(
    db,
    facts,
    others.filter(({ item }) => item.startsWith('["pull",')),
  );
  yield;
  readWork(db, facts, [...ids, ...work]);
  yield;
  readRuns(
    db,
    facts,
    ids.flatMap((id) => [
      ...(facts.openings.get(id)?.pulls ?? []),
      ...(facts.opened.get(id) ?? []),
    ]),
  );
  for (const id of ids) facts.prepared.add(id);
  keepFacts(db, facts);
}

/** Read ahead for a loop that has reached `index` of these items: the facts of
 * the next ones, each time those before them are used up. */
export function* prepareFrom(
  storage: { prepareItems(ids: readonly string[]): Generator<void, void> },
  ids: readonly string[],
  index: number,
): Generator<void, void> {
  if (index % PREPARED_ITEMS === 0)
    yield* storage.prepareItems(ids.slice(index, index + PREPARED_ITEMS));
}
