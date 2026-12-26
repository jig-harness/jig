// Forge work belongs to a repository partition. Tracker work carries an
// association to a native repository in the row itself.
import { createHash } from "node:crypto";
import { type SQL, sql } from "drizzle-orm/sql";
import type { TrackerKeys } from "./awaited-issue.ts";
import type { SourceItemView } from "./source-model.ts";
import { sourceItemOf } from "./work-id.ts";

interface PartitionedRepository {
  readonly repositoryId: string;
  readonly partition: string;
  readonly trackerWork?: boolean;
  readonly trackerKeys?: (() => TrackerKeys) | undefined;
}

/** ID-only scopes are used by existing readers of native repositories. */
export type WorkRepository = string | PartitionedRepository;

/** What this merge's own repository knows of its trackers' prefixes. */
export function trackerKeysOf(
  item: Pick<SourceItemView, "state" | "partition" | "repositoryId">,
  repositories: readonly WorkRepository[] = [],
): TrackerKeys | undefined {
  if (item.state !== "merged") return undefined;
  for (const binding of repositories) {
    if (
      typeof binding !== "string" &&
      binding.partition === item.partition &&
      binding.repositoryId === item.repositoryId
    )
      return binding.trackerKeys?.();
  }
  return undefined;
}

/** Tracker key reads can change Work's reasons without a storage decision. */
export function trackerKeyStamp(repositories: readonly WorkRepository[]) {
  const keys = repositories.flatMap((binding) => {
    const known =
      typeof binding === "string" ? undefined : binding.trackerKeys?.();
    return known ? [[known.prefixes, String(known.saidAtMs)]] : [];
  });
  return keys.length
    ? createHash("sha256").update(JSON.stringify(keys)).digest("base64url")
    : undefined;
}

const idList = (ids: readonly string[]) =>
  sql`(SELECT value FROM json_each(${JSON.stringify(ids)}))`;

export function within(
  repositories: readonly WorkRepository[],
  row: "i" | "peer" | "source_item" = "i",
) {
  const repo = sql.raw(`${row}.repo`);
  const partition = sql.raw(`${row}.p`);
  const ids: string[] = [];
  const trackerIds: string[] = [];
  const forges: [string, string][] = [];
  for (const binding of repositories) {
    if (typeof binding === "string") {
      ids.push(binding);
    } else {
      forges.push([binding.partition, binding.repositoryId]);
      if (binding.trackerWork) trackerIds.push(binding.repositoryId);
    }
  }
  if (!forges.length) return sql`${repo} IN ${idList(ids)}`;
  const clauses: SQL[] = [
    sql`(${partition},${repo}) IN (
      SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]')
      FROM json_each(${JSON.stringify(forges)})
    )`,
  ];
  if (ids.length) clauses.push(sql`${repo} IN ${idList(ids)}`);
  if (trackerIds.length)
    clauses.push(sql`(${partition}>='tracker:' AND ${partition}<'tracker;'
      AND ${repo} IN ${idList(trackerIds)})`);
  return sql`(${sql.join(clauses, sql` OR `)})`;
}

export function workRepositoryContains(
  repositories: readonly WorkRepository[],
  partition: string,
  repositoryId: string | null,
) {
  return repositories.some((binding) =>
    typeof binding === "string"
      ? binding === repositoryId
      : binding.repositoryId === repositoryId &&
        (binding.partition === partition ||
          (binding.trackerWork && partition.startsWith("tracker:"))),
  );
}

export function workRepositoryMatches(
  repositories: readonly WorkRepository[],
  workId: string,
  repositoryId: string,
) {
  const ref = sourceItemOf(workId);
  return ref
    ? workRepositoryContains(repositories, ref.partition, repositoryId)
    : repositories.some((binding) =>
        typeof binding === "string"
          ? binding === repositoryId
          : binding.repositoryId === repositoryId,
      );
}
