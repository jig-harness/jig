// Scope: ending what the Hub keeps for good of a purged repository. No total
// and no evidence names these rows, so a purge looks for them on its own. How
// far it has come is held in memory: a Hub that starts again looks once more,
// because a restored copy or an older Hub may have left some of them.
import { sql } from "drizzle-orm/sql";
import { CLAIM_FACTS } from "../claim-facts.ts";
import type { Queries } from "../connection.ts";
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
import { measurementPurges, purgeReader } from "./erased.ts";
import { type Fields, fields } from "./model.ts";

/** How many rows one decision reads. */
const PAGE = 500;

interface Walk {
  /** The purges it is for. */
  readonly purges: string;
  /** When it began. */
  readonly startedAtMs: number;
  /** The last row that was read, or undefined when all of them were. */
  after: readonly [workId: string, attempt: bigint] | undefined;
}

/** By the connection that decides. */
const walks = new WeakMap<Queries, Walk>();

function walkFor(tx: Queries, nowMs: number): Walk {
  const purges = canonicalJson(measurementPurges(tx));
  const held = walks.get(tx);
  if (held?.purges === purges) return held;
  const walk: Walk = {
    purges,
    startedAtMs: nowMs,
    after: purges === "[]" ? undefined : ["", 0n],
  };
  walks.set(tx, walk);
  return walk;
}

/** An empty text names no repository. */
const isName = (value: unknown): value is string =>
  typeof value === "string" && value !== "";

/** The repositories that a row names, or undefined when they can't be read. */
function namedIn(binding: string): readonly string[] | undefined {
  const names: unknown = parseStoredJson(binding);
  return Array.isArray(names) && names.every(isName) ? names : undefined;
}

interface ClaimRow {
  readonly entity: string;
  readonly revision: bigint;
  readonly binding: string;
  readonly occurred_ms: bigint;
  readonly body: string;
}

interface KeptParent {
  readonly ref?: SourceItemRef;
  readonly names: readonly string[];
}

/** The item that a kept parent names, null when the row keeps none, and
 * undefined when nobody can say what it names. */
function parentIn(body: Fields | undefined): KeptParent | null | undefined {
  const stated = body?.parent;
  if (stated === undefined || stated === null) return null;
  const { id, repository } = fields(stated) ?? {};
  const ref = typeof id === "string" ? sourceItemOf(id) : undefined;
  if (!ref) return undefined;
  if (repository === undefined) return { ref, names: [] };
  return isName(repository) ? { ref, names: [repository] } : undefined;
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

/** Which rows of a page a purge ends, and which only name one of its items as
 * their parent. Those are of another repository and lose the parent alone. */
function ended(tx: Queries, page: readonly ClaimRow[]) {
  const claims = page.map((row) => {
    const body = fields(parseStoredJson(row.body));
    return {
      row,
      body,
      item: sourceItemOf(row.entity),
      parent: parentIn(body),
    };
  });
  const offeredOn = knownRepositories(tx, [
    ...new Set(page.map(({ entity }) => entity)),
  ]);
  const ofItem = itemRepositories(
    tx,
    claims.flatMap(({ item, parent }) =>
      [item, parent?.ref].filter((ref) => ref !== undefined),
    ),
  );
  const purgeAt = purgeReader(tx);
  const last = Math.max(
    0,
    ...measurementPurges(tx).map(({ throughMs }) => throughMs),
  );
  // With no name at all, it may be the purged repository's as well.
  const covered = (names: readonly string[], atMs: number) =>
    names.length > 0 ? purgeAt(names, atMs) !== undefined : atMs <= last;
  const gone: ClaimRow[] = [];
  const orphaned: { row: ClaimRow; body: string }[] = [];
  for (const { row, body, item, parent } of claims) {
    const atMs = Number(row.occurred_ms);
    const covers = (names: readonly string[]) => covered(names, atMs);
    // A parent that nobody can read may be of the purged repository.
    const losesParent = (kept: typeof parent) =>
      kept
        ? covers([...kept.names, ...ofItem(kept.ref)])
        : kept === undefined && atMs <= last;
    const names = namedIn(row.binding);
    // Where the item was at the claim, where it is now, and all it acted on. A
    // row that cannot be read may name the repository, and nobody can use it.
    if (
      covers([
        ...(names ?? []),
        ...ofItem(item),
        ...(offeredOn.get(row.entity) ?? []),
      ]) ||
      ((!names || !body) && atMs <= last)
    )
      gone.push(row);
    else if (body && losesParent(parent)) {
      const { parent: _parent, ...rest } = body;
      orphaned.push({ row, body: canonicalJson(rest) });
    }
  }
  return { gone, orphaned };
}

/** Remove what claims copied of the work of a purged repository. True while
 * there may be more. */
export function forgetClaims(tx: Queries, partition: string, nowMs: number) {
  if (partition !== "work") return false;
  const walk = walkFor(tx, nowMs);
  if (!walk.after) return false;
  const [workId, attempt] = walk.after;
  const page = tx.all<ClaimRow>(
    sql`SELECT entity,revision,binding,occurred_ms,body FROM event_record
      WHERE p='work' AND family=${CLAIM_FACTS} AND (entity,revision)>(${workId},${attempt})
      ORDER BY entity,revision LIMIT ${PAGE}`,
  );
  const { gone, orphaned } = ended(tx, page);
  if (gone.length > 0)
    tx.run(sql`DELETE FROM event_record WHERE p='work' AND family=${CLAIM_FACTS}
      AND (entity,revision) IN (SELECT CAST(json_extract(value,'$[0]') AS TEXT),
        CAST(json_extract(value,'$[1]') AS INTEGER) FROM json_each(${canonicalJson(
          gone.map(({ entity, revision }) => [entity, String(revision)]),
        )}))`);
  for (const { row, body } of orphaned)
    tx.run(sql`UPDATE event_record SET body=${body} WHERE p='work' AND family=${CLAIM_FACTS}
      AND entity=${row.entity} AND revision=${row.revision}`);
  // The next step reads this page again, since the decision may be undone.
  if (gone.length > 0 || orphaned.length > 0) return true;
  const last = page.length === PAGE ? page.at(-1) : undefined;
  if (last) {
    walk.after = [last.entity, last.revision];
    return true;
  }
  // A claim may still get the very time that a purge reaches to. Until the
  // clock is past it, the next upkeep looks again.
  const isPast = measurementPurges(tx).every(
    ({ throughMs }) => throughMs < walk.startedAtMs,
  );
  if (isPast) walk.after = undefined;
  else walks.delete(tx);
  return false;
}
