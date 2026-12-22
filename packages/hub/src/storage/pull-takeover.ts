// Scope: the record that an owner handed a pull request over to this Hub, which
// no attempt of it opened. From then on it counts as the Hub's own. An older
// Hub does not read the record and leaves the pull request alone.
import { type SQL, sql } from "drizzle-orm/sql";
import type { PullReadinessFacts } from "../core/pull-readiness.ts";
import { isDriven } from "@jig/protocol/earlier-line";
import { first, HubStorageError, type Queries } from "./connection.ts";
import { appendEvent, eventBody, latestEvent } from "./source-events.ts";
import { itemLinks } from "./source-links.ts";
import type { SourceItemRef } from "./source-model.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";

const FAMILY = "pull-takeover";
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
export function takenFor(db: Queries, issue: string): readonly TakenPull[] {
  return takenWhere(db, sql`e.binding=${issue}`);
}

export type TakenPull = Takeover & { readonly pullId: string };

/** Every pull request that was taken over, in one read. */
export const allTaken = (db: Queries): readonly TakenPull[] =>
  takenWhere(db, sql`1`);

function takenWhere(db: Queries, condition: SQL): readonly TakenPull[] {
  return db
    .all<{ p: string; entity: string; body: string }>(
      sql`SELECT e.p,e.entity,e.body FROM partition_head AS h CROSS JOIN event_record AS e
        WHERE h.p>='repo:' AND h.p<'repo;' AND e.p=h.p AND e.family=${FAMILY} AND ${condition}
          AND e.revision=(SELECT MAX(n.revision) FROM event_record AS n
            WHERE n.p=e.p AND n.family=e.family AND n.entity=e.entity)
        ORDER BY e.p,e.entity`,
    )
    .flatMap(({ p: partition, entity: item, body }) => {
      const pullId = workIdOf({ partition, item });
      return pullId ? [{ ...takeoverIn(eventBody(body)), pullId }] : [];
    });
}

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

/** Whether work must not start, because a pull request that was taken over for
 * it, or that closes it, is open or was merged. One that was closed is given
 * up. */
export const coveredByTakeover = (db: Queries, issue: string): boolean =>
  [
    ...takenFor(db, issue)
      .filter(({ actor }) => actor !== CONFIGURED_MERGE_ACTOR)
      .map(({ pullId }) => pullId),
    ...takenThatClose(db, issue),
  ].some((pullId) => {
    const ref = sourceItemOf(pullId);
    return !first(
      db,
      sql`SELECT 1 FROM source_item WHERE p=${ref?.partition ?? ""} AND item=${ref?.item ?? ""}
        AND source_state='closed'`,
    );
  });

/** The open pull requests of these authors in one repository. The item knows a
 * login without saying whether it is an app's, so this only says which ones to
 * read whole; `isAuthor` decides. */
export const authoredNumbers = (
  partition: string,
  authors: readonly string[],
) =>
  sql`SELECT CAST(pr_number AS TEXT) AS number FROM source_item
    WHERE p=${partition} AND pr_number IS NOT NULL AND source_state='open'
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
  return facts.policy?.driveLabels?.some((label) => labels.includes(label))
    ? "asked"
    : undefined;
}
