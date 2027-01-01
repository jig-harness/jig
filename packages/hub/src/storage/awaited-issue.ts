// Scope: tracker issues named by a listed author's merge while unread, plus
// persisted wait state for known Jira keys across restarts and 7-day handoff.
import { sql } from "drizzle-orm/sql";
import { first, HubStorageError, type Queries } from "./connection.ts";
import { once } from "./item-facts.ts";
import { MERGE_LOOKBACK_MS, mergeAuthors } from "./merge-author-policy.ts";
import { completeMergeRead } from "./merge-evidence.ts";
import { takeoverOf } from "./pull-takeover.ts";
import { appendEvent, latestEvent } from "./source-events.ts";
import type { SourceItemRef, SourceItemView } from "./source-model.ts";
import { latestGap } from "./source-reads.ts";
import { workIdOf } from "./work-id.ts";

const KEYS = /(?<![A-Za-z0-9])[A-Za-z0-9_]+-\d+(?![A-Za-z0-9])/g;
const MAX_DIGITS = 9;
export const AWAITED_ISSUE = "awaited-issue";
const RESULTS = ["absent", "unanswered", "unconfirmed", "elsewhere"] as const;
export type AwaitedResult = (typeof RESULTS)[number];
export type AwaitedRecord = {
  key: string;
  result: AwaitedResult;
  againAtMs: number | null;
};
export type AwaitedUpdate = { number: number; record: AwaitedRecord };
export interface TrackerKeys {
  readonly prefixes: readonly string[];
  readonly saidAtMs: number;
  /** The Jira sites that serve the repository. Issues of other sites, such as
   * one that was switched off, count for nothing. */
  readonly jiraSites?: readonly string[] | undefined;
  /** By the number of the merge that Jira answered for, and the key. */
  readonly aliases?:
    | Readonly<Record<string, readonly SourceItemRef[]>>
    | undefined;
}
const NO_TRACKER: TrackerKeys = { prefixes: [], saidAtMs: Infinity };
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The prefix and the number of an issue key in upper case. */
export const keyParts = (key: string) => {
  const i = key.lastIndexOf("-");
  return { prefix: key.slice(0, i), number: key.slice(i + 1) };
};

function keyFromRaw(
  raw: string,
  known: (p: string) => boolean,
): string | undefined {
  const { prefix: head, number } = keyParts(raw.toUpperCase());
  for (let i = 0; i < head.length; i += 1) {
    if (i > 0 && head[i - 1] !== "_") continue;
    const p = head.slice(i);
    if (/^[A-Z]/.test(p) && (!p.includes("_") || known(p)))
      return `${p}-${number}`;
  }
  return undefined;
}

export function namedKeys(
  title: string | null,
  branch: string,
  known = (_: string) => false,
): readonly string[] {
  const out = new Set<string>();
  for (const raw of `${title ?? ""} ${branch}`.match(KEYS) ?? []) {
    const key = keyFromRaw(raw, known);
    if (key) out.add(key);
  }
  return [...out];
}

const partsSql = (jiraSites?: readonly string[]) =>
  jiraSites
    ? sql`h.p>='tracker:' AND h.p<'tracker;' AND (h.p<'tracker:jira.' OR h.p>='tracker:jira/' OR h.p IN (SELECT value FROM json_each(${JSON.stringify(jiraSites)})))`
    : sql`h.p>='tracker:' AND h.p<'tracker;'`;

/** The issues that Jira proved for a key they no longer carry. */
const aliasRows = (
  db: Queries,
  repo: string,
  refs: readonly SourceItemRef[] = [],
) =>
  refs.flatMap(({ partition: p, item }) =>
    first(
      db,
      sql`SELECT 1 FROM source_item WHERE p=${p} AND item=${item} AND repo=${repo}`,
    )
      ? [{ p, item }]
      : [],
  );

export function issuesNamed(
  db: Queries,
  repo: string,
  name: string,
  tk?: TrackerKeys,
  pull?: number | null,
): readonly string[] {
  const q = sql`SELECT i.p,i.item FROM partition_head AS h CROSS JOIN source_item AS i WHERE ${partsSql(tk?.jiraSites)} AND i.p=h.p AND i.issue_key=${name} AND i.repo=${repo} ORDER BY i.p,i.item`;
  const rows = db.all<{ p: string; item: string }>(q);
  const extra = aliasRows(db, repo, tk?.aliases?.[`${pull}\0${name}`]);
  if (extra.length) {
    rows.push(...extra);
    rows.sort((a, b) => cmp(a.p, b.p) || cmp(a.item, b.item));
  }
  const jira = new Set(tk?.jiraSites);
  const visible = rows.filter(
    ({ p: partition, item }) =>
      !jira.has(partition) || !latestGap(db, { partition, target: item })?.open,
  );
  return [
    ...new Set(
      visible.flatMap(
        ({ p: partition, item }) => workIdOf({ partition, item }) ?? [],
      ),
    ),
  ];
}

export function hasKeyPrefix(
  db: Queries,
  repo: string,
  prefix: string,
  tk = NO_TRACKER,
): boolean {
  if (tk.prefixes.includes(prefix)) return true;
  return once(db, ["key-prefix", repo, prefix], () => {
    const q = sql`SELECT 1 FROM partition_head AS h CROSS JOIN source_item AS i WHERE ${partsSql(tk.jiraSites)} AND i.p=h.p AND i.issue_key>=${`${prefix}-`} AND i.issue_key<${`${prefix}.`} AND i.repo=${repo} LIMIT 1`;
    return first(db, q) !== undefined;
  });
}

export const hasUnknownKey = (
  db: Queries,
  title: string | null,
  branch: string,
  repo: string,
  tk?: TrackerKeys,
) =>
  Boolean(tk?.jiraSites?.length) &&
  namedKeys(title, branch).some(
    (k) => !hasKeyPrefix(db, repo, keyParts(k).prefix, tk),
  );

export function awaitedKeys(
  db: Queries,
  { title, closedAtMs, prNumber: pull }: SourceItemView,
  branch: string,
  repo: string,
  tk = NO_TRACKER,
): readonly string[] {
  const said = closedAtMs !== null && closedAtMs > tk.saidAtMs;
  const known = (p: string) => hasKeyPrefix(db, repo, p, tk);
  const out = namedKeys(title, branch, known).filter((key) => {
    const { prefix, number } = keyParts(key);
    return (
      number.length <= MAX_DIGITS &&
      (said || known(prefix)) &&
      !issuesNamed(db, repo, key, tk, pull).length
    );
  });
  return tk.jiraSites?.length ? out : out.slice(0, 1);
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

export function awaitedRecord(
  db: Queries,
  { partition, item }: SourceItemRef,
): AwaitedRecord | undefined {
  const b = latestEvent(db, partition, AWAITED_ISSUE, item)?.body;
  if (!b) return undefined;
  const result = RESULTS.find((r) => r === b.result);
  if (
    typeof b.key !== "string" ||
    !result ||
    (b.againAtMs !== null && typeof b.againAtMs !== "number")
  )
    throw new HubStorageError("invalid-database", "invalid awaited issue");
  return { key: b.key, result, againAtMs: b.againAtMs };
}

export function writeAwaitedRecord(
  tx: Queries,
  { partition, item }: SourceItemRef,
  rec: AwaitedRecord | null,
  occurredAtMs = 0,
) {
  tx.run(
    sql`DELETE FROM event_record WHERE p=${partition} AND family=${AWAITED_ISSUE} AND entity=${item}`,
  );
  if (rec)
    appendEvent(tx, {
      partition,
      family: AWAITED_ISSUE,
      entity: item,
      binding: item,
      occurredAtMs,
      body: { ...rec },
    });
}

/** The key of an issue that a follow-up waits for. */
export interface AwaitedIssue extends Partial<AwaitedRecord> {
  readonly key: string;
  readonly unsure?: true;
}

function liveAwaited(
  db: Queries,
  item: SourceItemView,
  repo: string,
  nowMs: number,
  tk: TrackerKeys,
  rec: AwaitedRecord | undefined,
): AwaitedIssue | undefined {
  const facts = completeMergeRead(db, item, nowMs, true);
  if (!facts || !mergedByListed(db, item, facts.author)) return undefined;
  if (
    facts.managedBase !== undefined &&
    facts.managedBase !== item.approval?.baseRef
  )
    return undefined;
  const keys = awaitedKeys(db, item, facts.headBranch?.name ?? "", repo, tk);
  // A key of Linear in front has no result and must not hide the recorded one.
  const key = keys.find((k) => k === rec?.key) ?? keys[0];
  if (key === undefined) return undefined;
  const last = rec?.key === key ? rec : { key };
  return hasKeyPrefix(db, repo, keyParts(key).prefix, tk)
    ? last
    : { ...last, unsure: true };
}

export function followupAwaits(
  db: Queries,
  item: SourceItemView,
  nowMs: number,
  tk = NO_TRACKER,
): AwaitedIssue | undefined {
  const { repositoryId, closedAtMs } = item;
  if (closedAtMs === null || item.state !== "merged" || !repositoryId)
    return undefined;
  if (takeoverOf(db, item)) return undefined;
  const rec = tk.jiraSites?.length ? awaitedRecord(db, item) : undefined;
  if (rec?.againAtMs === null) return rec;
  if (closedAtMs < nowMs - MERGE_LOOKBACK_MS) return undefined;
  return liveAwaited(db, item, repositoryId, nowMs, tk, rec);
}
