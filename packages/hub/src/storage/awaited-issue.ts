// Scope: the tracker issue that the merge of a listed author names, while the
// Hub has not read it as an issue of the repository. The merge waits for it:
// the pull request does not stand for itself then.
import { sql } from "drizzle-orm/sql";
import { once } from "./item-facts.ts";
import { first, type Queries } from "./connection.ts";
import { mergeAuthors } from "./merge-author-policy.ts";
import { completeMergeRead } from "./merge-evidence.ts";
import { takeoverOf } from "./pull-takeover.ts";
import type { SourceItemView } from "./source-model.ts";
import { workIdOf } from "./work-id.ts";

const KEYS = /(?<![A-Za-z0-9])[A-Za-z][A-Za-z0-9]*-\d+(?![A-Za-z0-9])/g;
/** A longer number, such as a date with a time, counts no issues. */
const MAX_DIGITS = 9;

/** What the keys of a repository's trackers begin with, as far as the program
 * knows. `any` means that a tracker has not said it yet. */
export type TrackerKeys = readonly string[] | "any";

/** The prefix and the number of an issue key in upper case. */
export function keyParts(key: string) {
  const dash = key.lastIndexOf("-");
  return { prefix: key.slice(0, dash), number: key.slice(dash + 1) };
}

/** The text in a title or a branch that looks like an issue key. */
export const namedKeys = (
  title: string | null,
  branch: string,
): readonly string[] => [
  ...new Set(
    (`${title ?? ""} ${branch}`.match(KEYS) ?? []).map((key) =>
      key.toUpperCase(),
    ),
  ),
];

/** The issues of one repository with this number or tracker key. */
export function issuesNamed(
  db: Queries,
  repositoryId: string,
  name: string,
): readonly string[] {
  return db
    .all<{ p: string; item: string }>(
      sql`SELECT i.p,i.item FROM partition_head AS h CROSS JOIN source_item AS i
        WHERE h.p>='tracker:' AND h.p<'tracker;' AND i.p=h.p
          AND i.issue_key=${name} AND i.repo=${repositoryId} ORDER BY i.p,i.item`,
    )
    .flatMap(({ p: partition, item }) => workIdOf({ partition, item }) ?? []);
}

/** Whether the Hub has read another issue of the repository whose key begins
 * the same way. */
const hasPrefix = (db: Queries, repositoryId: string, prefix: string) =>
  first(
    db,
    sql`SELECT 1 FROM partition_head AS h CROSS JOIN source_item AS i
      WHERE h.p>='tracker:' AND h.p<'tracker;' AND i.p=h.p
        AND i.issue_key>=${`${prefix}-`} AND i.issue_key<${`${prefix}.`}
        AND i.repo=${repositoryId} LIMIT 1`,
  ) !== undefined;

/** The first issue key that the pull request names and that no issue of the
 * repository has, although one of the repository's trackers writes such keys. */
export function awaitedKey(
  db: Queries,
  title: string | null,
  branch: string,
  repositoryId: string,
  trackerKeys: TrackerKeys = [],
): string | undefined {
  return namedKeys(title, branch).find((key) => {
    const { prefix, number } = keyParts(key);
    return (
      number.length <= MAX_DIGITS &&
      (trackerKeys === "any" ||
        trackerKeys.includes(prefix) ||
        hasPrefix(db, repositoryId, prefix)) &&
      !issuesNamed(db, repositoryId, key).length
    );
  });
}

/** Whether the Hub knew the author as a listed one before the merge. */
export function mergedByListed(
  db: Queries,
  { closedAtMs, partition }: SourceItemView,
  author: string | undefined,
): boolean {
  const authors = once(db, ["merge-authors", partition], () =>
    mergeAuthors(db, partition),
  );
  const since = authors[author?.toLowerCase() ?? ""];
  return typeof since === "number" && closedAtMs !== null && closedAtMs > since;
}

/** The issue that the follow-up of this merge waits for, for a person to read.
 * Only for a merge that this Hub would otherwise follow up. */
export function followupAwaits(
  db: Queries,
  item: SourceItemView,
  nowMs: number,
): string | undefined {
  const { repositoryId, title } = item;
  if (item.state !== "merged" || !repositoryId || takeoverOf(db, item))
    return undefined;
  const facts = completeMergeRead(db, item, nowMs, true);
  if (!facts || !mergedByListed(db, item, facts.author)) return undefined;
  if (
    facts.managedBase !== undefined &&
    facts.managedBase !== item.approval?.baseRef
  )
    return undefined;
  return awaitedKey(db, title, facts.headBranch?.name ?? "", repositoryId);
}
