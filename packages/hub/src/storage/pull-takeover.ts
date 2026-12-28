// Scope: the record that an owner handed a pull request over to this Hub, which
// no attempt of it opened. From then on it counts as the Hub's own. An older
// Hub does not read the record and leaves the pull request alone.
import { once } from "./item-facts.ts";
import { type SQL, sql } from "drizzle-orm/sql";
import type { PullReadinessFacts } from "../core/pull-readiness.ts";
import { isDriven } from "@jig/protocol/earlier-line";
import { carriedLabel } from "../../../../plugin/shared/pr-labels/projection.ts";
import { first, HubStorageError, type Queries } from "./connection.ts";
import { appendEvent, eventBody, latestEvent } from "./source-events.ts";
import { itemLinks } from "./source-links.ts";
import type { SourceItemRef } from "./source-model.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";

export const TAKEOVER_FAMILY = "pull-takeover";
const FAMILY = TAKEOVER_FAMILY;
export const CONFIGURED_MERGE_ACTOR = "configured-author-merge";

/** What was handed over, as it was then. */
export interface Takeover {
  /** `owner/name` in lower case. */
  readonly repo: string;
  readonly branch: string;
  readonly baseBranch: string;
  /** The work behind it. A pull request without an issue stands for itself, as
   * the item with its own number. */
  readonly issue: string;
  readonly actor: string;
}

const FIELDS = ["repo", "branch", "baseBranch", "issue", "actor"] as const;

function takeoverIn(body: Readonly<Record<string, unknown>>): Takeover {
  if (FIELDS.some((field) => typeof body[field] !== "string"))
    throw new HubStorageError("invalid-database", "invalid stored takeover");
  const { repo, branch, baseBranch, issue, actor } =
    body as unknown as Takeover;
  return { repo, branch, baseBranch, issue, actor };
}

export function takeoverOf(
  db: Queries,
  { partition, item }: SourceItemRef,
): Takeover | undefined {
  const body = latestEvent(db, partition, FAMILY, item)?.body;
  return body && takeoverIn(body);
}

export function takeoverOfWork(
  db: Queries,
  workId: string,
): Takeover | undefined {
  const ref = workId.startsWith("pull:") ? sourceItemOf(workId) : undefined;
  return ref && takeoverOf(db, ref);
}

/** The numbers of the pull requests that were taken over in one repository. */
export const takenNumbers = (partition: string) =>
  sql`SELECT DISTINCT CAST(json_extract(entity,'$[1]') AS TEXT) AS number
    FROM event_record WHERE p=${partition} AND family=${FAMILY}`;

/** The pull requests that were taken over for this work, in any repository. A
 * corrected record names other work, so only the newest of each one counts. */
export const takenFor = (db: Queries, issue: string): readonly TakenPull[] =>
  takenRowsFor(db, issue).flatMap(takenPull);

/** The same pull requests by their work ID, also those with a damaged record. */
export const takenPullIds = (db: Queries, issue: string): readonly string[] =>
  takenRowsFor(db, issue).flatMap(
    ({ p: partition, entity: item }) => workIdOf({ partition, item }) ?? [],
  );

export type TakenPull = Takeover & {
  readonly pullId: string;
  /** The work that its record is found by. */
  readonly binding: string;
};

/** Every pull request that was taken over, in one read. */
export const allTaken = (db: Queries): readonly TakenPull[] =>
  allTakenRows(db).flatMap(takenPull);

/** The newest pull request that was taken over for each work, also one with a
 * damaged record, in one read. */
export const newestTaken = (db: Queries): ReadonlyMap<string, string> =>
  new Map(
    allTakenRows(db).flatMap(({ p: partition, entity: item, binding }) => {
      const pullId = workIdOf({ partition, item });
      return pullId ? [[binding, pullId] as const] : [];
    }),
  );

interface TakenRow {
  readonly p: string;
  readonly entity: string;
  readonly binding: string;
  readonly body: string;
}

const takenPull = ({
  p: partition,
  entity: item,
  binding,
  body,
}: TakenRow): readonly TakenPull[] => {
  const pullId = workIdOf({ partition, item });
  return pullId ? [{ ...takeoverIn(eventBody(body)), pullId, binding }] : [];
};

/** A pinned reader keeps the rows and not what they say, so a damaged one
 * fails the work that needs it and no other. */
const allTakenRows = (db: Queries) =>
  once(db, [FAMILY], () => takenRows(db, sql`1`));

function takenRowsFor(db: Queries, issue: string): readonly TakenRow[] {
  if (!db.pinned) return takenRows(db, sql`e.binding=${issue}`);
  return (
    once(db, [FAMILY, "by work"], () =>
      Map.groupBy(allTakenRows(db), ({ binding }) => binding),
    ).get(issue) ?? []
  );
}

const takenRows = (db: Queries, condition: SQL): readonly TakenRow[] =>
  db.all<TakenRow>(
    sql`SELECT e.p,e.entity,e.binding,e.body FROM partition_head AS h CROSS JOIN event_record AS e
      WHERE h.p>='repo:' AND h.p<'repo;' AND e.p=h.p AND e.family=${FAMILY} AND ${condition}
        AND e.revision=(SELECT MAX(n.revision) FROM event_record AS n
          WHERE n.p=e.p AND n.family=e.family AND n.entity=e.entity)
      ORDER BY e.p,CAST(json_extract(e.entity,'$[1]') AS INTEGER),e.entity`,
  );

/** All pull requests that were ever taken over and the work named for them, in
 * one read. */
export const everTaken = (db: Queries): ReadonlySet<string> =>
  new Set(
    db
      .all<{ p: string; entity: string; binding: string }>(
        sql`SELECT DISTINCT e.p,e.entity,e.binding FROM partition_head AS h CROSS JOIN event_record AS e
          WHERE h.p>='repo:' AND h.p<'repo;' AND e.p=h.p AND e.family=${FAMILY}`,
      )
      .flatMap(({ p: partition, entity: item, binding }) => [
        workIdOf({ partition, item }) ?? [],
        binding,
      ])
      .flat(),
  );

/** The pull requests that were taken over and close this issue, whatever issue
 * a person named for them. */
function takenThatClose(db: Queries, issue: string): readonly string[] {
  const ref = sourceItemOf(issue);
  if (!ref) return [];
  return itemLinks(db, ref.partition, ref.item)
    .filter(({ relation, direction, peer }) => {
      if (relation !== "closes" || direction === "outgoing") return false;
      const takeover = takeoverOf(db, peer);
      return (
        takeover !== undefined && takeover.actor !== CONFIGURED_MERGE_ACTOR
      );
    })
    .flatMap(({ peer }) => workIdOf(peer) ?? []);
}

/** The pull requests that were taken over for this work, or that close it, and
 * are open or were merged. One that was closed is given up. */
export const coveringPulls = (db: Queries, issue: string): readonly string[] =>
  [
    ...takenFor(db, issue)
      .filter(({ actor }) => actor !== CONFIGURED_MERGE_ACTOR)
      .map(({ pullId }) => pullId),
    ...takenThatClose(db, issue),
  ].filter((pullId) => {
    const ref = sourceItemOf(pullId);
    return !first(
      db,
      sql`SELECT 1 FROM source_item WHERE p=${ref?.partition ?? ""} AND item=${ref?.item ?? ""}
        AND source_state='closed'`,
    );
  });

/** The merges of listed authors that the Hub follows up for this work. They keep
 * nothing from starting. */
export const adoptedMerges = (db: Queries, issue: string): readonly string[] =>
  takenFor(db, issue)
    .filter(({ actor }) => actor === CONFIGURED_MERGE_ACTOR)
    .map(({ pullId }) => pullId);

/** Whether the Hub must not start this work by itself, because such a pull
 * request covers it. */
export const coveredByTakeover = (db: Queries, issue: string): boolean =>
  coveringPulls(db, issue).length > 0;

/** The open pull requests of these authors in one repository. The item knows a
 * login without saying whether it is an app's, so this only says which ones to
 * read whole; `isAuthor` decides. */
export const authoredNumbers = (
  partition: string,
  authors: readonly string[],
) =>
  authors.length === 0
    ? sql`SELECT NULL AS number WHERE 0`
    : sql`SELECT CAST(pr_number AS TEXT) AS number FROM source_item
    WHERE p=${partition} AND item>='["pull",' AND item<'["pull"-'
      AND pr_number IS NOT NULL AND source_state='open'
      AND lower(author) IN (SELECT value FROM json_each(${JSON.stringify(
        authors.map((author) => author.toLowerCase().replace(/\[bot\]$/, "")),
      )}))`;

export const isAuthor = (
  authors: readonly string[],
  author: string | undefined,
): boolean =>
  authors.some((listed) => listed.toLowerCase() === author?.toLowerCase());

export function recordTakeover(
  db: Queries,
  { partition, item }: SourceItemRef,
  takeover: Takeover,
  takenAtMs: number,
): void {
  appendEvent(db, {
    partition,
    family: FAMILY,
    entity: item,
    binding: takeover.issue,
    occurredAtMs: takenAtMs,
    body: { ...takeover },
  });
}

/** Why the earlier line keeps the Hub from working on a pull request that was
 * not opened by it. `unread` says that a read did not show all its records. */
export type EarlierLineHold = "driven" | "asked" | "unread";

export function earlierLineHold(
  facts: PullReadinessFacts | undefined,
  labels: readonly string[],
  nowMs: number,
): EarlierLineHold | undefined {
  if (!facts?.earlierLine) return "unread";
  if (isDriven(facts.earlierLine, nowMs)) return "driven";
  return facts.policy?.driveLabels?.some(
    (label) => carriedLabel(labels, label) !== undefined,
  )
    ? "asked"
    : undefined;
}
