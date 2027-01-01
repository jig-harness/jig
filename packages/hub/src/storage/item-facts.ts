// Scope: what a list knows of its items before it loads them one by one.
// Loading one item asks some thirty questions, most of them again and again for
// the same rows. A reader that is pinned to one position reads the answers for
// many items at once (`prepare-items.ts`) and keeps them here; each single read
// looks here first. Such a reader sees no write, so an answer cannot go stale.
// Any other connection has no facts and reads every time.
import type { Queries } from "./connection.ts";
import { sharedRead } from "./past-damage.ts";
import type { AgentRunRow, OpenedPull } from "./publication.ts";
import type { SourceEvent, StoredEvent } from "./source-events.ts";
import type { FacetedRow } from "./source-items.ts";
import type { AssertedEdge } from "./source-links.ts";
import type { SourceItemView } from "./source-model.ts";

/** A row that is decoded when it is first asked for, so a damaged one fails
 * the item that needs it and no other. */
export interface Kept<Row, Value> {
  readonly row: Row;
  value?: Value;
}

/** Which rows the work partition has for one piece of work. */
export interface WorkRows {
  readonly order: boolean;
  readonly offer: boolean;
  readonly attempt: boolean;
  readonly openAttempt: boolean;
  readonly effect: boolean;
  /** An effect that may still act, as `holdsWork` says. */
  readonly unsettled: boolean;
  /** A refusal hold that the Hub placed and nobody has lifted. */
  readonly refusalHold: boolean;
  readonly ineligible: boolean;
  readonly pendingOffer: boolean;
  /** A host declined an offer of it. */
  readonly decline: boolean;
  /** A retry that no decision has settled. */
  readonly retry: boolean;
  /** A write to its pull request, such as a reply to a review thread. */
  readonly forgeWrite: boolean;
}

/** The effects that opened a pull request. */
export interface PullOpenings {
  readonly pulls: readonly OpenedPull[];
  readonly bases: readonly (string | number | bigint | null)[];
  /** Each different way it was opened. */
  readonly ways: readonly {
    readonly work_id: string;
    readonly repo: string;
    readonly branch: string;
    readonly baseBranch: string;
  }[];
}

export interface FoundItem extends Kept<FacetedRow, SourceItemView> {
  readonly open: bigint;
  /** Only for an item of the list itself. */
  readonly changed: bigint | null;
  readonly isListed: boolean;
}

/** For each key that was asked about: what there is, or null for nothing. A
 * key that is missing was not asked about. */
export interface ItemFacts {
  /** The listed items whose facts are all here, by work ID. */
  readonly prepared: Set<string>;
  /** By `sourceKey`. */
  readonly items: Map<string, FoundItem | null>;
  /** By `eventKey`. */
  readonly events: Map<string, Kept<StoredEvent, SourceEvent> | null>;
  /** By `sourceKey`. */
  readonly edges: Map<string, readonly AssertedEdge[]>;
  /** By work ID. */
  readonly work: Map<string, WorkRows>;
  /** By the work ID of a pull request. */
  readonly openings: Map<string, PullOpenings>;
  /** The pull requests that an issue's attempts opened, by its work ID. */
  readonly opened: Map<string, readonly OpenedPull[]>;
  /** By `runKey`. */
  readonly runs: Map<string, AgentRunRow | null>;
  /** The body of the merge wish, by the work ID of a pull request. */
  readonly wishes: Map<string, string | null>;
}

export const sourceKey = (partition: string, item: string) =>
  `${partition}\n${item}`;
export const eventKey = (partition: string, family: string, entity: string) =>
  `${family}\n${partition}\n${entity}`;
export const runKey = (workId: string, attempt: number) =>
  `${workId}\n${attempt}`;

export const FACTS = "item-facts";

/** The facts of the items a pinned reader has prepared. */
export const itemFacts = (db: Queries): ItemFacts | undefined =>
  db.pinned?.get(FACTS) as ItemFacts | undefined;

/** True when the facts say that this work has no such row, so nobody needs to
 * look for one. */
export const lacks = (db: Queries, workId: string, row: keyof WorkRows) =>
  itemFacts(db)?.work.get(workId)?.[row] === false;

export const noFacts = (): ItemFacts => ({
  prepared: new Set(),
  items: new Map(),
  events: new Map(),
  edges: new Map(),
  work: new Map(),
  openings: new Map(),
  opened: new Map(),
  runs: new Map(),
  wishes: new Map(),
});

/** Add what a read of other items found. */
export function addFacts(facts: ItemFacts, added: ItemFacts) {
  for (const id of added.prepared) facts.prepared.add(id);
  for (const name of Object.keys(added) as (keyof ItemFacts)[])
    if (name !== "prepared")
      for (const [key, value] of added[name])
        (facts[name] as Map<string, unknown>).set(key, value);
}

/** Keep these facts, in place of any others. */
export const keepFacts = (db: Queries, facts: ItemFacts) =>
  db.pinned?.set(FACTS, facts);

/** Decode a kept row once. */
export function decoded<Row, Value extends object>(
  kept: Kept<Row, Value>,
  decode: (row: Row) => Value,
): Value {
  kept.value ??= decode(kept.row);
  return kept.value;
}

/** An answer that is the same for every item, such as a repository's policy.
 * A pinned reader asks once for each key. */
export function once<Value>(
  db: Queries,
  key: readonly (string | number)[],
  read: () => Value,
): Value {
  const { pinned } = db;
  if (!pinned) return read();
  const name = JSON.stringify(key);
  if (!pinned.has(name)) pinned.set(name, sharedRead(db, read));
  return pinned.get(name) as Value;
}
