// Scope: the tracker issue that the merge of a listed author names, while the
// Hub has not read it as an issue of the repository. The merge waits for it:
// the pull request does not stand for itself then.
import { sql } from "drizzle-orm/sql";
import { type AwaitedRecord, awaitedRecord } from "./awaited-record.ts";
import { once } from "./item-facts.ts";
import { first, type Queries } from "./connection.ts";
import { MERGE_LOOKBACK_MS, mergeAuthors } from "./merge-author-policy.ts";
import { completeMergeRead } from "./merge-evidence.ts";
import { takeoverOf } from "./pull-takeover.ts";
import type { SourceItemRef, SourceItemView } from "./source-model.ts";
import { workIdOf } from "./work-id.ts";

/** A key number, with any word or underscore characters right before it. */
const NUMBERED = /-(\d+)(?![A-Za-z0-9])/g;
const PREFIX_CHAR = /[A-Za-z0-9_]/;
const STARTS_WITH_LETTER = /^[A-Z]/;
/** A longer number, such as a date with a time, counts no issues. */
const MAX_DIGITS = 9;
/** Names of standards that are written like a key. */
const STANDARDS = new Set(["AES", "CVE", "ISO", "RFC", "SHA", "UTF"]);

/** What the keys of a repository's trackers begin with, as the trackers said it
 * at that moment. A tracker can change it, so any text that looks like a key
 * can be one for a merge after that moment. */
export interface TrackerKeys {
  readonly prefixes: readonly string[];
  readonly saidAtMs: number;
  /** Configured tracker partitions for this repository. When set, stored
   * issues in removed tracker partitions (such as an archived Jira site) are
   * ignored. */
  readonly partitions?: readonly string[] | undefined;
  /** Set when Jira serves the repository. A Jira project can have had any key
   * before, so text that looks like a key waits until Jira proves its issue. */
  readonly everyKey?: true | undefined;
  /** The stored items that a key was proven to name, by the whole key. Their
   * stored `issue_key` can be a newer one. */
  readonly aliases?:
    | Readonly<Record<string, readonly SourceItemRef[]>>
    | undefined;
}
const NO_TRACKER: TrackerKeys = { prefixes: [], saidAtMs: Infinity };

/** The prefix and the number of an issue key in upper case. */
export function keyParts(key: string) {
  const dash = key.lastIndexOf("-");
  return { prefix: key.slice(0, dash), number: key.slice(dash + 1) };
}

function resolveKey(
  head: string,
  number: string,
  knownUnderscore: (prefix: string) => boolean,
): string | undefined {
  if (!head) return undefined;
  if (!head.includes("_"))
    return STARTS_WITH_LETTER.test(head) ? `${head}-${number}` : undefined;
  for (let i = 0; i < head.length; i += 1) {
    if (i > 0 && head[i - 1] !== "_") continue;
    const prefix = head.slice(i);
    if (!STARTS_WITH_LETTER.test(prefix)) continue;
    if (!prefix.includes("_") || knownUnderscore(prefix))
      return `${prefix}-${number}`;
  }
  return undefined;
}

/** The text in a title or a branch that looks like an issue key. Underscores
 * separate words unless a configured or stored tracker uses an underscore
 * prefix, as Jira Cloud may. */
export function namedKeys(
  title: string | null,
  branch: string,
  knownUnderscore: (prefix: string) => boolean = () => false,
): readonly string[] {
  const text = `${title ?? ""} ${branch}`;
  const found: string[] = [];
  let floor = 0;
  for (const match of text.matchAll(NUMBERED)) {
    const dash = match.index;
    const number = match[1];
    if (number === undefined) continue;
    let start = dash;
    while (start > floor) {
      const char = text[start - 1];
      if (char === undefined || !PREFIX_CHAR.test(char)) break;
      start -= 1;
    }
    floor = dash + match[0].length;
    const key = resolveKey(
      text.slice(start, dash).toUpperCase(),
      number,
      knownUnderscore,
    );
    if (key !== undefined) found.push(key);
  }
  return [...new Set(found)];
}

const trackerPartitionsSql = (partitions: readonly string[] | undefined) =>
  partitions === undefined
    ? sql`h.p>='tracker:' AND h.p<'tracker;'`
    : sql`h.p IN (SELECT value FROM json_each(${JSON.stringify(partitions)}))`;

/** The issues of one repository with this number or tracker key. */
export function issuesNamed(
  db: Queries,
  repositoryId: string,
  name: string,
  partitions?: readonly string[],
  aliases?: Readonly<Record<string, readonly SourceItemRef[]>>,
): readonly string[] {
  if (partitions !== undefined && partitions.length === 0) return [];
  const direct = db.all<{ p: string; item: string }>(
    sql`SELECT i.p,i.item FROM partition_head AS h CROSS JOIN source_item AS i
      WHERE ${trackerPartitionsSql(partitions)} AND i.p=h.p
        AND i.issue_key=${name} AND i.repo=${repositoryId} ORDER BY i.p,i.item`,
  );
  const refs = aliases?.[name];
  if (!refs?.length)
    return direct.flatMap(
      ({ p: partition, item }) => workIdOf({ partition, item }) ?? [],
    );
  const allowed = partitions ? new Set(partitions) : undefined;
  const rows = [...direct];
  for (const { partition, item } of refs) {
    if (
      allowed
        ? !allowed.has(partition)
        : !(partition >= "tracker:" && partition < "tracker;")
    )
      continue;
    if (
      first(
        db,
        sql`SELECT 1 FROM partition_head AS h CROSS JOIN source_item AS i
          WHERE h.p=${partition} AND i.p=h.p
            AND i.item=${item} AND i.repo=${repositoryId} LIMIT 1`,
      ) !== undefined
    )
      rows.push({ p: partition, item });
  }
  rows.sort((a, b) =>
    a.p < b.p
      ? -1
      : a.p > b.p
        ? 1
        : a.item < b.item
          ? -1
          : a.item > b.item
            ? 1
            : 0,
  );
  return [
    ...new Set(
      rows.flatMap(
        ({ p: partition, item }) => workIdOf({ partition, item }) ?? [],
      ),
    ),
  ];
}

/** Whether the Hub has read another issue of the repository whose key begins
 * the same way. */
const hasPrefix = (
  db: Queries,
  repositoryId: string,
  prefix: string,
  partitions?: readonly string[],
) =>
  (partitions === undefined || partitions.length > 0) &&
  first(
    db,
    sql`SELECT 1 FROM partition_head AS h CROSS JOIN source_item AS i
      WHERE ${trackerPartitionsSql(partitions)} AND i.p=h.p
        AND i.issue_key>=${`${prefix}-`} AND i.issue_key<${`${prefix}.`}
        AND i.repo=${repositoryId} LIMIT 1`,
  ) !== undefined;

/** Whether a configured or stored tracker of the repository uses `prefix`. */
export const hasKeyPrefix = (
  db: Queries,
  repositoryId: string,
  prefix: string,
  prefixes: readonly string[] = [],
  partitions?: readonly string[],
) =>
  prefixes.includes(prefix) || hasPrefix(db, repositoryId, prefix, partitions);

/** Whether text like a key names a standard or a version, as in `lib-4.17`. */
const isOtherText = (key: string, text: string) =>
  STANDARDS.has(keyParts(key).prefix) ||
  new RegExp(String.raw`${key}\.\d`, "i").test(text);

/** The first issue key that the pull request names and that no issue of the
 * repository has, although one of the repository's trackers writes such keys. */
export function awaitedKey(
  db: Queries,
  { title, closedAtMs }: Pick<SourceItemView, "title" | "closedAtMs">,
  branch: string,
  repositoryId: string,
  trackerKeys: TrackerKeys = NO_TRACKER,
): string | undefined {
  const { prefixes, saidAtMs, partitions, aliases, everyKey } = trackerKeys;
  const saidBefore = closedAtMs !== null && closedAtMs > saidAtMs;
  const known = (prefix: string) =>
    hasKeyPrefix(db, repositoryId, prefix, prefixes, partitions);
  return namedKeys(title, branch, known).find((key) => {
    const { prefix, number } = keyParts(key);
    return (
      number.length <= MAX_DIGITS &&
      (saidBefore ||
        known(prefix) ||
        (everyKey && !isOtherText(key, `${title ?? ""} ${branch}`))) &&
      !issuesNamed(db, repositoryId, key, partitions, aliases).length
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

/** The key of an issue that a follow-up waits for. */
export interface AwaitedIssue extends Partial<AwaitedRecord> {
  readonly key: string;
  /** The Hub knows no other issue whose key begins the same way, so only the
   * tracker can say whether the text is a key. */
  readonly unsure?: true;
}

/** The issue that the follow-up of this merge waits for, for a person to read.
 * Only for a merge that this Hub would otherwise follow up. */
export function followupAwaits(
  db: Queries,
  item: SourceItemView,
  nowMs: number,
  trackerKeys: TrackerKeys = NO_TRACKER,
): AwaitedIssue | undefined {
  const { repositoryId, closedAtMs } = item;
  if (closedAtMs === null) return undefined;
  if (item.state !== "merged" || !repositoryId || takeoverOf(db, item))
    return undefined;
  const record = trackerKeys.everyKey ? awaitedRecord(db, item) : undefined;
  if (record?.againAtMs === null) return record;
  if (closedAtMs < nowMs - MERGE_LOOKBACK_MS) return undefined;
  const facts = completeMergeRead(db, item, nowMs, true);
  if (!facts || !mergedByListed(db, item, facts.author)) return undefined;
  if (
    facts.managedBase !== undefined &&
    facts.managedBase !== item.approval?.baseRef
  )
    return undefined;
  const branch = facts.headBranch?.name ?? "";
  const key = awaitedKey(db, item, branch, repositoryId, trackerKeys);
  if (key === undefined) return undefined;
  const { prefix } = keyParts(key);
  const last = record?.key === key ? record : { key };
  return hasKeyPrefix(
    db,
    repositoryId,
    prefix,
    trackerKeys.prefixes,
    trackerKeys.partitions,
  )
    ? last
    : { ...last, unsure: true };
}
