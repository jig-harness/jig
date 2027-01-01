// Scope: `item_edge`: one row per assertion, replaced only by the producer
// that made it, with every change of a producer's set kept as a link event.
import { itemFacts, sourceKey } from "./item-facts.ts";
import { sql } from "drizzle-orm/sql";
import {
  HubStorageError,
  type Queries,
  storedIdentifier,
  storedInteger,
} from "./connection.ts";
import { pastDamage, readable } from "./past-damage.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import { appendEvent } from "./source-events.ts";
import type {
  LinkAssertion,
  LinkProducer,
  LinkRelation,
  SourceItemRef,
  SourceLink,
} from "./source-model.ts";

const RELATIONS: readonly LinkRelation[] = ["blocked-by", "closes", "links"];

export function isLinkRelation(value: unknown): value is LinkRelation {
  return RELATIONS.some((relation) => relation === value);
}

interface Edge {
  readonly relation: LinkRelation;
  readonly partition: string;
  readonly item: string;
}

interface AssertionSet {
  readonly producer: string;
  readonly scope: string;
  readonly factFamily: string;
  readonly edges: Map<string, Edge>;
}

/** What one observation of an item decided. */
interface LinkOrigin extends SourceItemRef {
  readonly sourceRevision: number;
  readonly observedAtMs: number;
  /** The source's answer had gaps, so a link it does not name may still hold. */
  readonly partial?: boolean;
}

/** One producer can assert several relations in a family; together they are its
 * complete set for that family. */
function assertionSets(assertions: readonly LinkAssertion[]) {
  const sets = new Map<string, AssertionSet>();
  for (const assertion of assertions) {
    const { producer, scope, factFamily, relation } = assertion;
    const source = canonicalJson([producer, scope, factFamily]);
    const set = sets.get(source) ?? {
      producer,
      scope,
      factFamily,
      edges: new Map<string, Edge>(),
    };
    for (const { partition, item } of assertion.peers)
      set.edges.set(canonicalJson([relation, partition, item]), {
        relation,
        partition,
        item,
      });
    sets.set(source, set);
  }
  return sets;
}

interface StoredEdge {
  readonly relation: string;
  readonly peer_p: string;
  readonly peer: string;
}

function relationOf(value: string): LinkRelation {
  if (!isLinkRelation(value))
    throw new HubStorageError("invalid-database", "invalid stored Hub link");
  return value;
}

function replaceSet(
  tx: Queries,
  origin: LinkOrigin,
  source: string,
  set: AssertionSet,
) {
  const { partition, item, sourceRevision, observedAtMs } = origin;
  const stored = new Map(
    tx
      .all<StoredEdge>(
        sql`SELECT relation,peer_p,peer FROM item_edge
          WHERE p=${partition} AND item=${item} AND assertion_source=${source}`,
      )
      .map((row): [string, Edge] => [
        canonicalJson([row.relation, row.peer_p, row.peer]),
        {
          relation: relationOf(row.relation),
          partition: row.peer_p,
          item: row.peer,
        },
      ]),
  );
  const kept = origin.partial ? new Map([...stored, ...set.edges]) : set.edges;
  const retracted = [...stored].filter(([key]) => !kept.has(key));
  for (const [, edge] of retracted)
    tx.run(sql`DELETE FROM item_edge WHERE p=${partition} AND item=${item}
      AND relation=${edge.relation} AND peer_p=${edge.partition} AND peer=${edge.item}
      AND assertion_source=${source}`);
  for (const edge of set.edges.values())
    tx.run(sql`INSERT INTO item_edge (p,item,relation,peer_p,peer,assertion_source,source_rev)
      VALUES (${partition},${item},${edge.relation},${edge.partition},${edge.item},${source},${String(sourceRevision)})
      ON CONFLICT(p,item,relation,peer_p,peer,assertion_source) DO UPDATE SET source_rev=excluded.source_rev`);
  const unchanged = retracted.length === 0 && stored.size === kept.size;
  if (unchanged) return;
  const { producer, scope, factFamily } = set;
  appendEvent(tx, {
    partition,
    family: "link",
    entity: canonicalJson([item, producer, scope, factFamily]),
    binding: item,
    occurredAtMs: observedAtMs,
    body: {
      producer,
      scope,
      factFamily,
      sourceRevision,
      asserted: [...kept.values()].map((edge) => ({ ...edge })),
      retracted: retracted.map(([, edge]) => ({ ...edge })),
    },
  });
}

export function replaceAssertions(
  tx: Queries,
  origin: LinkOrigin,
  assertions: readonly LinkAssertion[],
) {
  for (const [source, set] of assertionSets(assertions))
    replaceSet(tx, origin, source, set);
}

/** Retract every assertion made from an item that no longer exists. Links
 * other items assert to it stay theirs to retract. */
export function retractItemLinks(tx: Queries, origin: LinkOrigin) {
  const sources = tx.all<{ assertion_source: string }>(
    sql`SELECT DISTINCT assertion_source FROM item_edge
      WHERE p=${origin.partition} AND item=${origin.item} ORDER BY assertion_source`,
  );
  for (const { assertion_source: source } of sources)
    replaceSet(tx, origin, source, {
      ...assertionSource(source),
      edges: new Map(),
    });
}

function assertionSource(source: string) {
  const value = parseStoredJson(source);
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    !value.every((part) => typeof part === "string")
  )
    throw new HubStorageError("invalid-database", "invalid stored Hub link");
  const [producer = "", scope = "", factFamily = ""] = value as string[];
  return { producer, scope, factFamily };
}

export interface AssertedEdge {
  readonly relation: string;
  readonly incoming: bigint;
  readonly partition: string;
  readonly item: string;
  readonly assertion_source: string;
  readonly source_rev: string;
}

type StatedEdge = Omit<AssertedEdge, "incoming">;

function linkProducer(edge: StatedEdge): LinkProducer {
  return {
    ...assertionSource(edge.assertion_source),
    sourceRevision: storedInteger(
      Number(edge.source_rev),
      "item_edge.source_rev",
      1,
    ),
  };
}

const decodeEdge = (edge: StatedEdge) => ({
  relation: relationOf(edge.relation),
  peer: {
    partition: storedIdentifier(edge.partition),
    item: storedIdentifier(edge.item),
  },
  producer: linkProducer(edge),
});

type Direction = SourceLink["direction"];

/** `links` joins two items without a direction; the others point one way. */
function collapse(prior: Direction | undefined, next: Direction): Direction {
  return prior === undefined || prior === next ? next : "both";
}

/** Refuse a link of this item's own that can't be read. The other end only lacks
 * it, because it isn't that item's record. */
export function checkOwnLinks(db: Queries, partition: string, item: string) {
  const rows = db.all<StatedEdge>(
    sql`SELECT relation,peer_p AS partition,peer AS item,assertion_source,source_rev
      FROM item_edge WHERE p=${partition} AND item=${item}`,
  );
  rows.forEach(decodeEdge);
}

/** The links that a read past damage can use. */
export const readableEdges = (
  db: Queries,
  rows: readonly AssertedEdge[],
): readonly AssertedEdge[] =>
  pastDamage(db)
    ? rows.filter((row) => readable(() => decodeEdge(row)) !== undefined)
    : rows;

/** Every surviving relationship of an item, read from both ends and collapsed
 * over the producers that assert it. */
export function itemLinks(
  db: Queries,
  partition: string,
  item: string,
): readonly SourceLink[] {
  const known = itemFacts(db)?.edges.get(sourceKey(partition, item));
  if (known) return collapseItemLinks(readableEdges(db, known));
  const rows = db.all<AssertedEdge>(
    sql`SELECT relation,0 AS incoming,peer_p AS partition,peer AS item,assertion_source,source_rev
        FROM item_edge WHERE p=${partition} AND item=${item}
      UNION ALL
      SELECT relation,1,p,item,assertion_source,source_rev
        FROM item_edge WHERE peer_p=${partition} AND peer=${item}
      ORDER BY 1,2,3,4,5`,
  );
  return collapseItemLinks(readableEdges(db, rows));
}

export function collapseItemLinks(
  rows: readonly AssertedEdge[],
): readonly SourceLink[] {
  const links = new Map<
    string,
    Omit<SourceLink, "producers"> & { readonly producers: LinkProducer[] }
  >();
  for (const row of rows) {
    const { relation, peer, producer } = decodeEdge(row);
    const next = row.incoming === 0n ? "outgoing" : "incoming";
    const key = canonicalJson([
      relation,
      relation === "links" ? null : next,
      peer.partition,
      peer.item,
    ]);
    const prior = links.get(key);
    links.set(key, {
      relation,
      direction: collapse(prior?.direction, next),
      peer,
      producers: [...(prior?.producers ?? []), producer],
    });
  }
  return [...links.values()].map((link) => ({
    ...link,
    producers: link.producers.sort((a, b) =>
      a.producer < b.producer ? -1 : Number(a.producer > b.producer),
    ),
  }));
}
