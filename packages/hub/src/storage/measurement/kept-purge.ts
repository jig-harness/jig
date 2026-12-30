// Scope: ending what the Hub keeps for good of a purged repository: what claims
// copied, and what reports said of their runs. No total and no evidence names
// these rows, so a purge looks for them on its own. How far it has come is held
// in memory: a Hub that starts again looks once more, because a restored copy
// or an older Hub may have left some of them.
import { sql } from "drizzle-orm/sql";
import { CLAIM_FACTS } from "../claim-facts.ts";
import type { Queries } from "../connection.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";
import type { SourceItemRef } from "../source-model.ts";
import { sourceItemOf } from "../work-id.ts";
import { measurementPurges } from "./erased.ts";
import {
  coveredBy,
  isName,
  isNames,
  itemRepositories,
  lastPurge,
  repositoriesNow,
} from "./kept-names.ts";
import { type Fields, fields } from "./model.ts";
import { RUN_RECORD, runRecordIn } from "./run-record.ts";

/** How many rows one decision reads. */
const PAGE = 500;

interface Walk {
  /** The purges it is for. */
  readonly purges: string;
  /** When it began. */
  readonly startedAtMs: number;
  /** The last row that was read, or undefined when all of them were. */
  after: readonly [family: string, workId: string, attempt: bigint] | undefined;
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
    after: purges === "[]" ? undefined : ["", "", 0n],
  };
  walks.set(tx, walk);
  return walk;
}

/** The repositories that a row names, or undefined when they can't be read. */
function namedIn(binding: string): readonly string[] | undefined {
  const names: unknown = parseStoredJson(binding);
  return isNames(names) ? names : undefined;
}

interface KeptRow {
  readonly family: string;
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

/** What a purge changes in a page of rows. */
interface Ended {
  readonly gone: readonly KeptRow[];
  /** Those that keep something, with the rest of their body. */
  readonly shorter: readonly { readonly row: KeptRow; readonly body: string }[];
}

/** Which claims a purge ends, and which only name one of its items as their
 * parent. Those are of another repository and lose the parent alone. */
function endedClaims(tx: Queries, page: readonly KeptRow[]): Ended {
  const claims = page.map((row) => {
    const body = fields(parseStoredJson(row.body));
    return { row, body, parent: parentIn(body) };
  });
  const now = repositoriesNow(
    tx,
    page.map(({ entity }) => entity),
  );
  const ofParent = itemRepositories(
    tx,
    claims.flatMap(({ parent }) => parent?.ref ?? []),
  );
  const covered = coveredBy(tx);
  const last = lastPurge(tx);
  const gone: KeptRow[] = [];
  const shorter: { row: KeptRow; body: string }[] = [];
  for (const { row, body, parent } of claims) {
    const atMs = Number(row.occurred_ms);
    // A parent that nobody can read may be of the purged repository.
    const losesParent = (kept: typeof parent) =>
      kept
        ? covered([...kept.names, ...ofParent(kept.ref)], atMs)
        : kept === undefined && atMs <= last;
    const names = namedIn(row.binding);
    // Where the item was at the claim, where it is now, and all it acted on. A
    // row that cannot be read may name the repository, and nobody can use it.
    if (
      covered([...(names ?? []), ...now(row.entity)], atMs) ||
      ((!names || !body) && atMs <= last)
    )
      gone.push(row);
    else if (body && losesParent(parent)) {
      const { parent: _parent, ...rest } = body;
      shorter.push({ row, body: canonicalJson(rest) });
    }
  }
  return { gone, shorter };
}

/** Which runs a purge ends. The reports of one attempt may lie on both sides of
 * it, so a row can keep the later one. Nobody can say when the reports of a row
 * that cannot be read ended, so any purge takes all of it. */
function endedRuns(tx: Queries, page: readonly KeptRow[]): Ended {
  const now = repositoriesNow(
    tx,
    page.map(({ entity }) => entity),
  );
  const covered = coveredBy(tx);
  const gone: KeptRow[] = [];
  const shorter: { row: KeptRow; body: string }[] = [];
  for (const row of page) {
    const kept = runRecordIn(row);
    const names = [...(kept?.names ?? []), ...now(row.entity)];
    const reports =
      kept?.record.reports.filter(({ atMs }) => !covered(names, atMs)) ?? [];
    if (reports.length === 0) gone.push(row);
    else if (reports.length !== kept?.record.reports.length)
      shorter.push({
        row,
        body: canonicalJson({ ...fields(parseStoredJson(row.body)), reports }),
      });
  }
  return { gone, shorter };
}

const FAMILIES = [
  [CLAIM_FACTS, endedClaims],
  [RUN_RECORD, endedRuns],
] as const;

/** Remove and shorten the rows of a page. True when there were any. */
function endPage(tx: Queries, page: readonly KeptRow[]): boolean {
  let hasChanged = false;
  for (const [name, endedOf] of FAMILIES) {
    const own = page.filter(({ family }) => family === name);
    if (own.length === 0) continue;
    const { gone, shorter } = endedOf(tx, own);
    if (gone.length > 0)
      tx.run(sql`DELETE FROM event_record WHERE p='work' AND family=${name}
        AND (entity,revision) IN (SELECT CAST(json_extract(value,'$[0]') AS TEXT),
          CAST(json_extract(value,'$[1]') AS INTEGER) FROM json_each(${canonicalJson(
            gone.map(({ entity, revision }) => [entity, String(revision)]),
          )}))`);
    for (const { row, body } of shorter)
      tx.run(sql`UPDATE event_record SET body=${body} WHERE p='work' AND family=${name}
        AND entity=${row.entity} AND revision=${row.revision}`);
    if (gone.length > 0 || shorter.length > 0) hasChanged = true;
  }
  return hasChanged;
}

/** Remove what is kept of the work of a purged repository. True while there may
 * be more. */
export function forgetKept(tx: Queries, partition: string, nowMs: number) {
  if (partition !== "work") return false;
  const walk = walkFor(tx, nowMs);
  if (!walk.after) return false;
  const [family, workId, attempt] = walk.after;
  const page = tx.all<KeptRow>(
    sql`SELECT family,entity,revision,binding,occurred_ms,body FROM event_record
      WHERE p='work' AND family IN (${CLAIM_FACTS},${RUN_RECORD})
        AND (family,entity,revision)>(${family},${workId},${attempt})
      ORDER BY family,entity,revision LIMIT ${PAGE}`,
  );
  // The next step reads this page again, since the decision may be undone.
  if (endPage(tx, page)) return true;
  const last = page.length === PAGE ? page.at(-1) : undefined;
  if (last) {
    walk.after = [last.family, last.entity, last.revision];
    return true;
  }
  // A row may still get the very time that a purge reaches to. Until the
  // clock is past it, the next upkeep looks again.
  const isPast = measurementPurges(tx).every(
    ({ throughMs }) => throughMs < walk.startedAtMs,
  );
  if (isPast) walk.after = undefined;
  else walks.delete(tx);
  return false;
}
