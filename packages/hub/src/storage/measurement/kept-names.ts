// Scope: the repositories that a row the Hub keeps for good is about, and
// whether a purge ended it. The row names those of its own time. Its work can
// be in another one by now, and a purge of either one takes the row.
import { sql } from "drizzle-orm/sql";
import { HubStorageError, type Queries } from "../connection.ts";
import { openedByIndex } from "../publication.ts";
import { takeoverOfWork } from "../pull-takeover.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";
import type { SourceItemRef } from "../source-model.ts";
import { sourceItemOf } from "../work-id.ts";
import {
  itemKey,
  knownRepositories,
  ofRepository,
  presentRepositories,
  repositoryPartitions,
} from "./boundary.ts";
import { measurementPurges, pullPurges, purgeReader } from "./erased.ts";
import { type Fields, fields } from "./model.ts";

/** An empty text names no repository. */
const isName = (value: unknown): value is string =>
  typeof value === "string" && value !== "";

/** Any other list of names can't be read. An empty one says that none is known. */
export const isNames = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every(isName);

/** What is read, or undefined where a stored row is damaged. */
export function readable<Value>(read: () => Value): Value | undefined {
  try {
    return read();
  } catch (error) {
    if (
      error instanceof HubStorageError &&
      (error.code === "invalid-database" || error.code === "invalid-input")
    )
      return undefined;
    throw error;
  }
}

export interface StoredRow {
  readonly binding: string;
  readonly body: string;
}

/** A kept row of the first version and the repositories it names, those of the
 * binding and those that were too many for it. Undefined when any part of it can't
 * be read, or can't be written again as it is. */
export function keptRowIn<
  Kept extends { readonly repositories?: readonly string[] },
>({ binding, body }: StoredRow, isWhole: (record: Fields) => boolean) {
  const names = parseStoredJson(binding);
  const record = fields(parseStoredJson(body));
  if (
    !isNames(names) ||
    record?.version !== 1 ||
    (record.repositories !== undefined && !isNames(record.repositories)) ||
    !isWhole(record) ||
    readable(() => canonicalJson(record)) === undefined
  )
    return undefined;
  const { repositories = [], ...kept } = record as unknown as Kept;
  return { record: kept as Kept, names: [...names, ...repositories] };
}

/** The repositories that a wait for a place names. An older row has none, and
 * undefined says that they can't be read. */
export function placeNames(
  body: Fields | undefined,
): readonly string[] | undefined {
  const { repositories: names = [] } = body ?? {};
  return isNames(names) ? names : undefined;
}

/** The forge of a repository's partition. */
function forgeOf(partition: string): unknown {
  const key = parseStoredJson(partition.slice("repo:".length));
  return Array.isArray(key) ? key[0] : undefined;
}

/** The repositories of single items: the one each has now, in its own row, and
 * the one that its key names. An issue of a forge is keyed by its repository,
 * while the namespace of another tracker is a team or a project. */
function itemRepositories(
  tx: Queries,
  items: readonly SourceItemRef[],
): (item: SourceItemRef | undefined) => readonly string[] {
  const present = presentRepositories(
    tx,
    items.filter(({ partition }) => partition.startsWith("tracker:")),
  );
  const forges = new Set(
    repositoryPartitions(tx).map((partition) => forgeOf(partition)),
  );
  return (ref) => {
    if (!ref) return [];
    const { partition, item } = ref;
    if (!partition.startsWith("tracker:")) return ofRepository(partition);
    const [namespace] = parseStoredJson(item) as [string | null, string];
    // Also a repository that this Hub never served names itself in the key.
    const isForge = forges.has(partition.slice("tracker:".length));
    const now = present.get(itemKey(partition, item));
    return [
      ...(now ? [now] : []),
      ...(isForge && namespace ? [namespace] : []),
    ];
  };
}

/** The repository of a branch that an attempt holds. */
function branchRepository(target: unknown): readonly string[] {
  const { kind, id } = fields(target) ?? {};
  if (kind !== "branch" || typeof id !== "string") return [];
  const key = parseStoredJson(id);
  return Array.isArray(key) ? key.slice(1, 2).filter(isName) : [];
}

/** The repositories in which the attempts of these work orders got a branch. An
 * offer names it once, so it also stays when the item moves. */
function branchedIn(tx: Queries, workIds: readonly string[]) {
  const found = new Map<string, string[]>();
  if (!workIds.length) return found;
  const offers = tx.all<{ work_id: string; targets: string | null }>(
    sql`SELECT DISTINCT work_id,CASE WHEN json_valid(payload) THEN json_extract(payload,'$.targets') END AS targets
      FROM offer WHERE p='work' AND work_id IN (SELECT value FROM json_each(${JSON.stringify(workIds)}))`,
  );
  for (const { work_id: workId, targets } of offers) {
    const listed = targets === null ? undefined : parseStoredJson(targets);
    if (!Array.isArray(listed)) continue;
    const names = listed.flatMap(branchRepository);
    found.set(workId, [...(found.get(workId) ?? []), ...names]);
  }
  return found;
}

/** Where the item of each of these work orders is now, and all that the work
 * was ever offered on or got a branch in, as far as anybody knows. */
export function repositoriesNow(
  tx: Queries,
  workIds: readonly string[],
): (workId: string) => readonly string[] {
  const works = [...new Set(workIds)];
  const offeredOn = knownRepositories(tx, works);
  const branched = branchedIn(tx, works);
  const ofItem = itemRepositories(
    tx,
    works.flatMap((workId) => sourceItemOf(workId) ?? []),
  );
  return (workId) => [
    ...ofItem(sourceItemOf(workId)),
    ...(offeredOn.get(workId) ?? []),
    ...(branched.get(workId) ?? []),
  ];
}

/** The issue that an owner named when this pull request was handed over. */
function takenIssue(tx: Queries, pullId: string): string | undefined {
  try {
    return takeoverOfWork(tx, pullId)?.issue;
  } catch (error) {
    if (error instanceof HubStorageError && error.code === "invalid-database")
      return undefined;
    throw error;
  }
}

/** Whether the purge of a pull request ended what this work had at a time. That
 * is the pull request's own work, and the issue behind it: an attempt that opened
 * a pull request belongs to that one, and any other attempt of the issue to each
 * of its pull requests, because nobody can say which one it led to. */
export function endedWithPull(tx: Queries, workIds: readonly string[]) {
  const purges = pullPurges(tx);
  const issues = purges.length
    ? [...new Set(workIds)].filter((workId) => workId.startsWith("issue:"))
    : [];
  const opened = Map.groupBy(
    issues.length ? openedByIndex(tx, issues) : [],
    ({ workId }) => workId,
  );
  const taken = new Map(
    issues.length
      ? purges.map(({ pullId }) => [pullId, takenIssue(tx, pullId)])
      : [],
  );
  return (workId: string, atMs: number, attempt?: number): boolean => {
    const all = opened.get(workId) ?? [];
    const own = all.filter((pull) => pull.attempt === attempt);
    return purges.some(
      ({ pullId, throughMs }) =>
        atMs <= throughMs &&
        (pullId === workId ||
          (own.length > 0 ? own : all).some((pull) => pull.pullId === pullId) ||
          (own.length === 0 && taken.get(pullId) === workId)),
    );
  };
}

/** The last time that any purge reaches to. */
export const lastPurge = (tx: Queries) =>
  Math.max(0, ...measurementPurges(tx).map(({ throughMs }) => throughMs));

/** The last time that a purge of a repository or a pull request reaches to. */
export const lastPurgeOfAny = (tx: Queries) =>
  Math.max(lastPurge(tx), ...pullPurges(tx).map(({ throughMs }) => throughMs));

/** Whether a purge ended what these repositories had at a time. With no name at
 * all, it may be the purged repository's as well. */
export function coveredBy(tx: Queries) {
  const purgeAt = purgeReader(tx);
  const last = lastPurge(tx);
  return (names: readonly string[], atMs: number) =>
    names.length > 0 ? purgeAt(names, atMs) !== undefined : atMs <= last;
}

export interface KeptParent {
  readonly ref?: SourceItemRef;
  readonly names: readonly string[];
}

/** The item that a kept parent names, null when the row keeps none, and
 * undefined when nobody can say what it names. */
export function parentIn(
  body: Fields | undefined,
): KeptParent | null | undefined {
  const stated = body?.parent;
  if (stated === undefined || stated === null) return null;
  const { id, repository } = fields(stated) ?? {};
  const ref = typeof id === "string" ? sourceItemOf(id) : undefined;
  if (!ref) return undefined;
  if (repository === undefined) return { ref, names: [] };
  return isName(repository) ? { ref, names: [repository] } : undefined;
}

/** Whether a purge ended the parent that a row keeps, among all of these. One
 * that nobody can read may be of the purged repository. */
export function parentsEnded(
  tx: Queries,
  parents: readonly (KeptParent | null | undefined)[],
) {
  const ofParent = itemRepositories(
    tx,
    parents.flatMap((parent) => parent?.ref ?? []),
  );
  const covered = coveredBy(tx);
  const last = lastPurge(tx);
  return (parent: KeptParent | null | undefined, atMs: number): boolean =>
    parent
      ? covered([...parent.names, ...ofParent(parent.ref)], atMs)
      : parent === undefined && atMs <= last;
}
