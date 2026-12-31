// Scope: how large a pull request was at each version that a read saw, and which
// areas its last comparison touched. Every governed read of a pull stays in full,
// with the path of each file, so a row takes the sums and the names of the areas.
import { sql } from "drizzle-orm/sql";
import { byCodeUnit } from "../../core/source-bindings/checkpoint.ts";
import { first, type Queries } from "../connection.ts";
import { parseStoredJson } from "../records.ts";
import { PULL_READINESS } from "../round-waits.ts";
import type { SourceItemRef } from "../source-model.ts";
import type {
  ChangeAreas,
  ChangeSizes,
  ChangeVersion,
} from "./change-record.ts";
import { dayOf } from "./periods.ts";
import { fields, nonNegative } from "./model.ts";

/** How many reads one decision goes through. Each holds the list of all files. */
const PAGE = 10;
const MAX_VERSIONS = 50;
const MAX_AREAS = 64;

/** What the reads up to a revision told. */
export interface SizesSoFar extends ChangeSizes {
  readonly after: number;
}
export const NO_READS: SizesSoFar = { after: 0, versions: [] };

interface Reading {
  readonly head: string;
  readonly base: string;
  readonly additions?: number;
  readonly deletions?: number;
  readonly areas?: ChangeAreas;
}

function areasIn(value: unknown): ChangeAreas | undefined {
  const { state, revision, reason, names } = fields(value) ?? {};
  if (state === "unknown" && typeof reason === "string") return { gap: reason };
  if (state !== "known" || typeof revision !== "string") return undefined;
  const all = Array.isArray(names)
    ? [...new Set(names.filter((name) => typeof name === "string"))].sort(
        byCodeUnit,
      )
    : [];
  return {
    revision,
    names: all.slice(0, MAX_AREAS),
    ...(all.length > MAX_AREAS ? { more: true } : {}),
  };
}

/** What a read said, or undefined when it names no version. One that compared
 * another commit or base counted nothing of this one. */
function readingIn(text: string | null): Reading | undefined {
  const said = fields(text === null ? undefined : parseStoredJson(text));
  const { head, base, compared, comparedBase } = said ?? {};
  if (typeof head !== "string" || typeof base !== "string") return undefined;
  if (compared !== head || comparedBase !== base || said?.files !== "array")
    return { head, base };
  // The sum of no files is none.
  const additions = nonNegative(said.additions ?? 0);
  const deletions = nonNegative(said.deletions ?? 0);
  if (additions === null || deletions === null) return { head, base };
  const areas = areasIn(said.areas);
  return { head, base, additions, deletions, ...(areas && { areas }) };
}

const isSame = (one: ChangeVersion, other: ChangeVersion) =>
  one.head === other.head && one.base === other.base;

/** The versions with one more reading. The size that was counted first stands. */
function withReading(
  sizes: ChangeSizes,
  { areas, ...read }: Reading,
): ChangeSizes {
  const { last: _last, areas: before, ...rest } = sizes;
  const known = sizes.versions.findIndex((one) => isSame(one, read));
  const isFull = known < 0 && sizes.versions.length >= MAX_VERSIONS;
  const versions =
    known >= 0
      ? sizes.versions.map((one, n) =>
          n === known && one.additions === undefined ? read : one,
        )
      : [...sizes.versions.slice(0, isFull ? -1 : undefined), read];
  const at = known >= 0 ? known : versions.length - 1;
  const isMoved =
    before && !("gap" in before) && !isSame(read, lastOf(sizes) ?? read);
  const touched =
    areas ?? (isMoved ? { ...before, isEarlier: true as const } : before);
  return {
    ...rest,
    versions,
    ...(at < versions.length - 1 ? { last: at } : {}),
    ...(isFull ? { moreVersions: true } : {}),
    ...(touched ? { areas: touched } : {}),
  };
}

const lastOf = ({ versions, last }: ChangeSizes) =>
  versions[last ?? versions.length - 1];

const FILES = sql.raw("'$.facts.changedFiles.files'");
const summed = (count: "additions" | "deletions") =>
  sql`(SELECT sum(json_extract(f.value,${sql.raw(`'$.${count}'`)})) FROM json_each(body,${FILES}) AS f)`;

/** Take in the next reads of a pull before it ended, and none up to the day of a
 * purge.
 * Undefined `next` when that were all of them. A read after the end compares with
 * a base that has the change already. */
export function readSizes(
  tx: Queries,
  { partition, item }: SourceItemRef,
  so: SizesSoFar,
  { purgedMs, endMs }: { readonly purgedMs: number; readonly endMs: number },
): { readonly sizes: SizesSoFar; readonly isDone: boolean } {
  const page = tx.all<{ revision: bigint; at: bigint; said: string | null }>(
    sql`SELECT revision,occurred_ms AS at,CASE WHEN json_valid(body) THEN json_object(
        'head',json_extract(body,'$.headSha'),'base',json_extract(body,'$.baseSha'),
        'compared',json_extract(body,'$.facts.changedFiles.headSha'),
        'comparedBase',json_extract(body,'$.facts.changedFiles.baseSha'),
        'files',json_type(body,${FILES}),'additions',${summed("additions")},'deletions',${summed("deletions")},
        'areas',json_object('state',json_extract(body,'$.facts.changedFiles.areas.state'),
          'revision',json_extract(body,'$.facts.changedFiles.areas.revision'),
          'reason',json_extract(body,'$.facts.changedFiles.areas.reason'),
          'names',json((SELECT json_group_array(json_extract(a.value,'$.area'))
            FROM json_each(body,'$.facts.changedFiles.areas.areas') AS a)))) END AS said
      FROM event_record WHERE p=${partition} AND family=${PULL_READINESS} AND entity=${item}
        AND revision>${so.after} ORDER BY revision LIMIT ${PAGE}`,
  );
  const purgedDayMs = dayOf(purgedMs);
  let sizes: ChangeSizes = so;
  for (const { at, said } of page) {
    const reading =
      dayOf(Number(at)) > purgedDayMs && Number(at) < endMs
        ? readingIn(said)
        : undefined;
    if (reading) sizes = withReading(sizes, reading);
  }
  const after = Number(page.at(-1)?.revision ?? so.after);
  return { sizes: { ...sizes, after }, isDone: page.length < PAGE };
}

/** The versions with the one that was merged, which no read may have compared. A
 * compared head stays the merged one when only its base moved on, since its size
 * would be lost otherwise. */
export function withFinalHead(
  { after: _after, ...sizes }: SizesSoFar,
  head: string | null,
  base: string | null,
): ChangeSizes {
  if (!head || !base || lastOf(sizes)?.head === head) return sizes;
  const known = sizes.versions.findLast((one) => one.head === head);
  return withReading(sizes, known ?? { head, base });
}

/** Whether a pull has a read after this one. */
export const hasNewReads = (
  tx: Queries,
  { partition, item }: SourceItemRef,
  after: number,
): boolean =>
  first(
    tx,
    sql`SELECT 1 FROM event_record WHERE p=${partition} AND family=${PULL_READINESS}
      AND entity=${item} AND revision>${after} LIMIT 1`,
  ) !== undefined;

const knowsAreas = ({ areas }: ChangeSizes) =>
  areas !== undefined && !("gap" in areas);

/** Whether the reads that are left know less than an earlier row did. */
const losesSizes = (held: ChangeSizes, read: ChangeSizes): boolean =>
  (knowsAreas(held) && !knowsAreas(read)) ||
  held.versions.some((before) => {
    const now = read.versions.find((one) => isSame(one, before));
    return (
      !now || (now.additions === undefined && before.additions !== undefined)
    );
  });

/** What the reads say, and what an earlier row knows from reads that have gone. */
export function withHeld(
  read: ChangeSizes,
  held: ChangeSizes | undefined,
): ChangeSizes {
  if (!held || !losesSizes(held, read)) return read;
  let sizes = held;
  for (const version of read.versions) sizes = withReading(sizes, version);
  const isKept = knowsAreas(held) && !knowsAreas(read);
  const areas = isKept ? sizes.areas : (read.areas ?? sizes.areas);
  return { ...sizes, ...(areas && { areas }) };
}
