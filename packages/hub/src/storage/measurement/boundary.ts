// Scope: which repositories a fact tells something about, and which of them a
// reader may see now. A fact about two repositories is shown to a reader of
// both. A fact whose repositories are not all known is shown to nobody.
import { sql } from "drizzle-orm/sql";
import {
  first,
  HubStorageError,
  type Queries,
  refuse,
  storedInteger,
} from "../connection.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";
import { type Evidence, fields } from "./model.ts";

/** Sorted repository names. Empty means that they are not known. */
export type Boundary = readonly string[];

const UNKNOWN: Boundary = [];

/** The whole of several boundaries, unknown as soon as one of them is. */
export function union(parts: readonly Boundary[]): Boundary {
  if (parts.length === 0 || parts.some((part) => part.length === 0))
    return UNKNOWN;
  return [...new Set(parts.flat())].sort((a, b) => (a < b ? -1 : 1));
}

/** The repository of an item, or null when the item has no row. */
function ofItem(tx: Queries, partition: string, item: string): Boundary | null {
  if (partition.startsWith("repo:")) {
    const key = parseStoredJson(partition.slice("repo:".length));
    const repository = Array.isArray(key) ? key[1] : undefined;
    return typeof repository === "string" ? [repository] : UNKNOWN;
  }
  const row = first<{ repo: string | null }>(
    tx,
    sql`SELECT repo FROM source_item WHERE p=${partition} AND item=${item}`,
  );
  if (!row) return null;
  return row.repo ? [row.repo] : UNKNOWN;
}

export interface WorkInput {
  readonly partition: string;
  readonly target: string;
}

/** The source items that each offer of a work order was made on, the newest
 * offer first. */
function offeredInputs(tx: Queries, workId: string): WorkInput[][] {
  return tx
    .all<{ payload: string }>(
      sql`SELECT payload FROM offer WHERE p='work' AND work_id=${workId}
        ORDER BY evaluation DESC,offer_id`,
    )
    .map(({ payload }) => {
      const inputs = fields(parseStoredJson(payload))?.inputs;
      if (!Array.isArray(inputs) || inputs.length === 0)
        throw new HubStorageError("invalid-database", "invalid stored offer");
      return inputs as WorkInput[];
    });
}

/** The source items that a work order acts on now. */
export const workInputs = (tx: Queries, workId: string): WorkInput[] =>
  offeredInputs(tx, workId)[0] ?? [];

/** The repositories of everything a work order was ever offered on, as they are
 * now. An attempt does not say which offer it took, so all of them count. */
export function workBoundary(tx: Queries, workId: string | null): Boundary {
  if (workId === null) return UNKNOWN;
  return union(
    offeredInputs(tx, workId).map((inputs) =>
      union(
        inputs.map(
          ({ partition, target }) => ofItem(tx, partition, target) ?? UNKNOWN,
        ),
      ),
    ),
  );
}

/** Let the history of an issue keep its repository when its row is deleted. */
export function keepRepository(tx: Queries, partition: string, item: string) {
  const boundary = ofItem(tx, partition, item);
  if (partition.startsWith("tracker:") && boundary?.length)
    tx.run(sql`UPDATE observation SET boundary=${boundaryKey(boundary)}
      WHERE p=${partition} AND source='tracker-history' AND binding=${item}`);
}

/** What a fact carries of the repositories it was recorded for. */
type Recorded = Pick<Evidence, "workId"> & Partial<Pick<Evidence, "boundary">>;

/** The repositories of the pulls that a scope event names. */
function requiredRepositories({ details }: Pick<Evidence, "details">) {
  const pulls = fields(details.event)?.requiredPulls;
  return Array.isArray(pulls)
    ? pulls.map((pull): Boundary => {
        const repo = fields(pull)?.repo;
        return typeof repo === "string" ? [repo.toLowerCase()] : UNKNOWN;
      })
    : [];
}

export const itemKey = (partition: string, item: string) =>
  `${partition} ${item}`;

/** The repositories of a fact, remembered for the length of one decision. An
 * item may be given another boundary than the one it has now, or null for an
 * item without a row. */
export function boundaryReader(
  tx: Queries,
  given: readonly (readonly [itemKey: string, Boundary | null])[] = [],
) {
  const items = new Map<string, Boundary | null>(given);
  const works = new Map<string | null, Boundary>();
  const ofInputs = (workId: string | null) => {
    const found = works.get(workId) ?? workBoundary(tx, workId);
    works.set(workId, found);
    return found;
  };
  const itemOf = (partition: string, item: string) => {
    const key = itemKey(partition, item);
    if (!items.has(key)) items.set(key, ofItem(tx, partition, item));
    return items.get(key);
  };
  const ofWork = ({ workId, boundary }: Recorded) =>
    boundary ?? ofInputs(workId);
  return {
    /** The repositories that the inputs of a work order belong to now. */
    ofInputs,
    /** Those that a fact about work had when it was recorded. */
    ofWork,
    of(
      fact: Pick<Evidence, "partition" | "binding" | "details"> & Recorded,
    ): Boundary {
      const { partition, binding } = fact;
      if (partition === "work") return ofWork(fact);
      // The history of a deleted issue keeps the repository it last had.
      const own = itemOf(partition, binding) ?? fact.boundary ?? UNKNOWN;
      return union([own, ...requiredRepositories(fact)]);
    },
  };
}

export type BoundaryReader = ReturnType<typeof boundaryReader>;

export const boundaryKey = (boundary: Boundary) => canonicalJson(boundary);
export const UNKNOWN_KEY = boundaryKey(UNKNOWN);
export const boundaryOf = (key: string) => parseStoredJson(key) as Boundary;

/** A repository bound to this Hub, by its stable ID and by the `owner/name`
 * that grants use. */
export interface BoundRepository {
  readonly repositoryId: string;
  readonly repoId: string;
}

export interface MeasurementReader {
  /** The subject of the reader's grant, such as `viewer:person`. */
  readonly subject: string;
  readonly grantRevision: number;
  readonly repositories: readonly BoundRepository[];
}

/** What a current reader may see. */
export interface Sight {
  /** The repositories as `owner/name`, for an answer to say what it covers. */
  readonly covers: readonly string[];
  /** Whether a fact shows only these, only others, or some of both. */
  of(boundary: Boundary): "visible" | "hidden" | "mixed" | "unknown";
}

const GRANTED = "repository:";
const MAY_READ = "capability:work.read";
export const TOTALS_CAPABILITIES = [
  "capability:work.read",
  "capability:health.read",
  "capability:fleet.read",
] as const;

/** The reader's repositories under the grant that both the directory and the
 * work partition hold now. Any other revision reads nothing, and neither does
 * a grant that lacks a required capability. */
export function sightOf(
  tx: Queries,
  { subject, grantRevision, repositories }: MeasurementReader,
  nowMs: number,
  capabilities: readonly string[] = [MAY_READ],
): Sight | ReturnType<typeof refuse<"grant-stale" | "outside-scope">> {
  const rows = tx.all<{
    grant_rev: bigint;
    scope_digest: string;
    scope_body: string;
  }>(
    sql`SELECT grant_rev,scope_digest,scope_body FROM access_revision
      WHERE p IN ('directory','work') AND subject=${subject} AND enabled=1 AND expires_ms>${nowMs}`,
  );
  const [one, other] = rows;
  if (
    !one ||
    one.scope_digest !== other?.scope_digest ||
    rows.some(
      ({ grant_rev }) =>
        storedInteger(grant_rev, "access_revision.grant_rev", 1) !==
        grantRevision,
    )
  )
    return refuse("grant-stale");
  const scope = fields(parseStoredJson(one.scope_body))?.scope;
  const granted = new Set(Array.isArray(scope) ? scope : []);
  if (!capabilities.some((capability) => granted.has(capability)))
    return refuse("outside-scope");
  const seen = repositories.filter(({ repoId }) =>
    granted.has(`${GRANTED}${repoId}`),
  );
  const names = new Set(
    seen.flatMap(({ repositoryId, repoId }) => [
      repositoryId,
      repoId.toLowerCase(),
    ]),
  );
  return {
    covers: seen.map(({ repoId }) => repoId),
    of(boundary) {
      if (boundary.length === 0) return "unknown";
      const shown = boundary.filter((name) => names.has(name)).length;
      if (shown === boundary.length) return "visible";
      return shown === 0 ? "hidden" : "mixed";
    },
  };
}

/** Whether a reader may see one fact. A fact about work also needs sight of the
 * repositories that its inputs belong to now, since one may have moved. */
export const maySee = (
  sight: Sight,
  boundaries: BoundaryReader,
  fact: Evidence,
): boolean =>
  sight.of(boundaries.of(fact)) === "visible" &&
  (fact.partition !== "work" ||
    sight.of(boundaries.ofInputs(fact.workId)) === "visible");
