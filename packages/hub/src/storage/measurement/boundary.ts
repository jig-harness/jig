// Scope: which repositories a fact tells something about, and which of them a
// reader may see now. A fact about two repositories is shown to a reader of
// both. A fact whose repositories are not all known is shown to nobody.
import { once } from "../item-facts.ts";
import { type SQL, sql } from "drizzle-orm/sql";
import type { AccessPart } from "../../core/viewer/ports.ts";
import {
  first,
  HubStorageError,
  type Queries,
  refuse,
  storedInteger,
} from "../connection.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";
import type { SourceItemRef } from "../source-model.ts";
import { readViewer, sessionOpen } from "../viewers.ts";
import { type Evidence, fields, storedBoundary } from "./model.ts";

/** Sorted repository names. Empty means that they are not known. */
export type Boundary = readonly string[];

const UNKNOWN: Boundary = [];

/** The whole of several boundaries, unknown as soon as one of them is. */
export function union(parts: readonly Boundary[]): Boundary {
  if (parts.length === 0 || parts.some((part) => part.length === 0))
    return UNKNOWN;
  return [...new Set(parts.flat())].sort((a, b) => (a < b ? -1 : 1));
}

/** The repository that a partition is of. */
export function ofRepository(partition: string): Boundary {
  if (!partition.startsWith("repo:")) return UNKNOWN;
  const key = parseStoredJson(partition.slice("repo:".length));
  const repository = Array.isArray(key) ? key[1] : undefined;
  return typeof repository === "string" ? [repository] : UNKNOWN;
}

const qualifiedRepository = (partition: string): Boundary =>
  ofRepository(partition).length === 0 ? UNKNOWN : [partition];

/** The repository of an item, or null when the item has no row. */
function ofItem(
  tx: Queries,
  partition: string,
  item: string,
  repository = ofRepository,
): Boundary | null {
  if (partition.startsWith("repo:")) return repository(partition);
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

function checkedInputs(inputs: unknown): WorkInput[] {
  if (!Array.isArray(inputs) || inputs.length === 0)
    throw new HubStorageError("invalid-database", "invalid stored offer");
  return inputs as WorkInput[];
}

/** The source items that each offer of a work order was made on, the newest
 * offer first. */
function offeredInputs(tx: Queries, workId: string): WorkInput[][] {
  return tx
    .all<{ payload: string }>(
      sql`SELECT payload FROM offer WHERE p='work' AND work_id=${workId}
        ORDER BY evaluation DESC,offer_id`,
    )
    .map(({ payload }) =>
      checkedInputs(fields(parseStoredJson(payload))?.inputs),
    );
}

/** The source items that a work order acts on now. */
export const workInputs = (tx: Queries, workId: string): WorkInput[] =>
  offeredInputs(tx, workId)[0] ?? [];

/** The different source items that a work order was ever offered on. Work is
 * offered again and again, mostly on the same ones, so each is read once. */
function everyInput(tx: Queries, workId: string): WorkInput[] {
  const offered = tx
    .all<{ inputs: string | null }>(
      sql`SELECT DISTINCT json_extract(payload,'$.inputs') AS inputs FROM offer
        WHERE p='work' AND work_id=${workId}`,
    )
    .flatMap(({ inputs }) =>
      checkedInputs(inputs === null ? null : parseStoredJson(inputs)),
    );
  return [
    ...new Map(
      offered.map((input) => [itemKey(input.partition, input.target), input]),
    ).values(),
  ];
}

/** The repositories of everything a work order was ever offered on, as they are
 * now. An attempt does not say which offer it took, so all of them count. */
export function workBoundary(
  tx: Queries,
  workId: string | null,
  repository = ofRepository,
): Boundary {
  if (workId === null) return UNKNOWN;
  return union(
    everyInput(tx, workId).map(
      ({ partition, target }) =>
        ofItem(tx, partition, target, repository) ?? UNKNOWN,
    ),
  );
}

const INPUTS = sql`json_extract(payload,'$.inputs')`;
/** The same, but nothing of an offer that is no JSON. */
const VALID_INPUTS = sql`CASE WHEN json_valid(payload) THEN ${INPUTS} END`;

/** The repository that each of these items has in its own row, by `itemKey`. */
export function presentRepositories(
  tx: Queries,
  items: readonly SourceItemRef[],
): ReadonlyMap<string, string | null> {
  if (!items.length) return new Map();
  const keys = items.map(({ partition, item }) => [partition, item]);
  return new Map(
    tx
      .all<{ p: string; item: string; repo: string | null }>(
        sql`SELECT p,item,repo FROM source_item WHERE (p,item) IN
          (SELECT CAST(json_extract(value,'$[0]') AS TEXT),CAST(json_extract(value,'$[1]') AS TEXT)
            FROM json_each(${JSON.stringify(keys)}))`,
      )
      .map(({ p, item, repo }) => [itemKey(p, item), repo]),
  );
}

/** The forge-qualified repository of each item that these work orders were ever
 * offered on, in two reads. */
function offeredOn(
  tx: Queries,
  workIds: readonly string[],
  /** The inputs of an offer as text, and how to read them. */
  part: SQL,
  inputsOf: (stored: unknown) => WorkInput[],
  repository = qualifiedRepository,
): ReadonlyMap<string, Boundary[]> {
  if (!workIds.length) return new Map();
  const offered = tx
    .all<{ work_id: string; inputs: string | null }>(
      sql`SELECT DISTINCT work_id,${part} AS inputs FROM offer
        WHERE p='work' AND work_id IN (SELECT value FROM json_each(${JSON.stringify(workIds)}))`,
    )
    .map(({ work_id: workId, inputs }) => ({
      workId,
      inputs: inputsOf(inputs === null ? null : parseStoredJson(inputs)),
    }));
  const tracked = offered
    .flatMap(({ inputs }) => inputs)
    .filter(({ partition }) => !partition.startsWith("repo:"))
    .map(({ partition, target }) => ({ partition, item: target }));
  const repositories = presentRepositories(tx, tracked);
  const found = new Map<string, Boundary[]>();
  for (const { workId, inputs } of offered) {
    const parts = inputs.map(({ partition, target }) => {
      if (partition.startsWith("repo:")) return repository(partition);
      const repo = repositories.get(itemKey(partition, target));
      return repo ? [repo] : UNKNOWN;
    });
    found.set(workId, [...(found.get(workId) ?? []), ...parts]);
  }
  return found;
}

/** Forge-qualified boundaries of many work orders. */
export const workBoundaries = (
  tx: Queries,
  workIds: readonly string[],
  repository = qualifiedRepository,
): ReadonlyMap<string, Boundary> =>
  new Map(
    [...offeredOn(tx, workIds, INPUTS, checkedInputs, repository)].map(
      ([workId, parts]) => [workId, union(parts)] as const,
    ),
  );

/** The inputs that can be read of an offer. */
const readableInputs = (inputs: unknown): WorkInput[] =>
  Array.isArray(inputs)
    ? inputs.filter((input): input is WorkInput => {
        const { partition, target } = fields(input) ?? {};
        return typeof partition === "string" && typeof target === "string";
      })
    : [];

/** The repositories that are known of these work orders, also where others are
 * not. An offer that cannot be read names none, and stops no purge. */
export const knownRepositories = (
  tx: Queries,
  workIds: readonly string[],
): ReadonlyMap<string, Boundary> =>
  new Map(
    [...offeredOn(tx, workIds, VALID_INPUTS, readableInputs)].map(
      ([workId, parts]) =>
        [
          workId,
          parts.flat().map((name) => ofRepository(name)[0] ?? name),
        ] as const,
    ),
  );

/** The boundary a fact was recorded with, or the one its work has now. */
export const storedBoundaryOr = (
  value: string | null,
  now: Boundary = UNKNOWN,
): Boundary => storedBoundary(value) ?? now;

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
  const qualifiedWorks = new Map<string | null, Boundary>();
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
    /** The same inputs with their forge partitions for read authorization. */
    qualifiedInputs(workId: string | null) {
      const found =
        qualifiedWorks.get(workId) ??
        workBoundary(tx, workId, qualifiedRepository);
      qualifiedWorks.set(workId, found);
      return found;
    },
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
  readonly workPartition?: string;
}

export interface MeasurementReader {
  /** The subject of the reader's grant, such as `viewer:person`. */
  readonly subject: string;
  readonly grantRevision: number;
  readonly repositories: readonly BoundRepository[];
  /** What each source of the reader's access gives, once a group is one. Only
   * the person's own part is in the stored grant. */
  readonly parts?: readonly Pick<
    AccessPart,
    "repositories" | "capabilities" | "sessionHash"
  >[];
}

/** What a current reader may see. */
export interface Sight {
  /** The repositories as `owner/name`, for an answer to say what it covers. */
  readonly covers: readonly string[];
  /** The names and partitions that a boundary must lie within to be visible,
   * as `of` judges it. */
  readonly visible: {
    readonly names: readonly string[];
    readonly partitions: readonly string[];
  };
  /** Whether a fact shows only these, only others, or some of both. */
  of(boundary: Boundary): "visible" | "hidden" | "mixed" | "unknown";
  /** Whether a forge repository partition is bound and visible to this reader. */
  seesPartition(partition: string): boolean;
}

const GRANTED = "repository:";
const VIEWER = "viewer:";
const PROVIDER_PERSON = `${VIEWER}oidc:`;
const MAY_READ = "capability:work.read";
export const TOTALS_CAPABILITIES = [
  "capability:work.read",
  "capability:health.read",
  "capability:fleet.read",
] as const;

export const repositoryPartitions = (tx: Queries): readonly string[] =>
  once(tx, ["repository-partitions"], () =>
    tx
      .all<{ p: string }>(sql`SELECT p FROM partition_head WHERE kind='repo'`)
      .map(({ p }) => p),
  );

/** The repositories that the stored grant gives, or undefined where it lacks
 * every one of these capabilities. */
function storedNames(
  { scope_body }: { readonly scope_body: string },
  capabilities: readonly string[],
): ReadonlySet<string> | undefined {
  const scope = fields(parseStoredJson(scope_body))?.scope;
  const granted: readonly unknown[] = Array.isArray(scope) ? scope : [];
  if (!capabilities.some((capability) => granted.includes(capability)))
    return undefined;
  return new Set(
    granted.flatMap((name) =>
      typeof name === "string" && name.startsWith(GRANTED)
        ? [name.slice(GRANTED.length)]
        : [],
    ),
  );
}

/** What each part of the reader's access gives now: the person's own as far as
 * the stored grant still does, and a group's while its session is open. */
function namesOfParts(
  tx: Queries,
  { subject, parts = [] }: MeasurementReader,
  own: ReadonlySet<string> | undefined,
  nowMs: number,
  capabilities: readonly string[],
): ReadonlySet<string> | undefined {
  const principalId = subject.slice(VIEWER.length);
  const giving = parts.filter((part) =>
    part.capabilities.some((one) => capabilities.includes(`capability:${one}`)),
  );
  const sessions = new Set(giving.flatMap((part) => part.sessionHash ?? []));
  const open = new Set(
    [...sessions].filter((hash) => sessionOpen(tx, principalId, hash, nowMs)),
  );
  const live = giving.flatMap(({ sessionHash, repositories }) =>
    sessionHash === undefined
      ? own
        ? [repositories.filter((name) => own.has(name))]
        : []
      : open.has(sessionHash)
        ? [repositories]
        : [],
  );
  return live.length ? new Set(live.flat()) : undefined;
}

/** The reader's repositories under the grant that both the directory and the
 * work partition hold now. Any other revision reads nothing, and neither does
 * a grant that lacks a required capability. */
export function sightOf(
  tx: Queries,
  reader: MeasurementReader,
  nowMs: number,
  capabilities: readonly string[] = [MAY_READ],
): Sight | ReturnType<typeof refuse<"grant-stale" | "outside-scope">> {
  const { subject, grantRevision, repositories, parts } = reader;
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
  // Only the record of a person of the provider can outlast their own terms,
  // while a group's session is open.
  const terms = subject.startsWith(PROVIDER_PERSON)
    ? readViewer(tx, subject.slice(VIEWER.length))
    : undefined;
  const own =
    terms && terms.expiresAtMs <= nowMs
      ? undefined
      : storedNames(one, capabilities);
  const granted = parts
    ? namesOfParts(tx, reader, own, nowMs, capabilities)
    : own;
  if (!granted) return refuse("outside-scope");
  const seen = repositories.filter(({ repoId }) => granted.has(repoId));
  const names = new Set(
    seen.flatMap(({ repositoryId, repoId }) => [
      repositoryId,
      repoId.toLowerCase(),
    ]),
  );
  const partitions = new Set(
    seen.flatMap(({ repositoryId, workPartition }) =>
      workPartition && ofRepository(workPartition)[0] === repositoryId
        ? [workPartition]
        : [],
    ),
  );
  const legacy = new Set(
    seen.flatMap(({ workPartition, repositoryId }) =>
      workPartition === undefined ? [repositoryId] : [],
    ),
  );
  if (legacy.size) {
    // ID-only bindings can authorize a partition only when the ID identifies
    // a single partition in storage.
    const byId = Map.groupBy(
      repositoryPartitions(tx),
      (p) => ofRepository(p)[0],
    );
    for (const id of legacy) {
      const matches = byId.get(id);
      if (matches?.length === 1 && matches[0]) partitions.add(matches[0]);
    }
  }
  return {
    covers: seen.map(({ repoId }) => repoId),
    visible: {
      names: [...names],
      partitions: [...partitions],
    },
    of(boundary) {
      if (boundary.length === 0) return "unknown";
      const shown = boundary.filter((name) =>
        name.startsWith("repo:") ? partitions.has(name) : names.has(name),
      ).length;
      if (shown === boundary.length) return "visible";
      return shown === 0 ? "hidden" : "mixed";
    },
    seesPartition(partition) {
      return partitions.has(partition);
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
  (!fact.partition.startsWith("repo:") ||
    sight.seesPartition(fact.partition)) &&
  sight.of(boundaries.of(fact)) === "visible" &&
  (fact.partition !== "work" ||
    sight.of(boundaries.qualifiedInputs(fact.workId)) === "visible");
