/**
 * Viewer-scoped world-state loader and change-head tracker for `/feed`
 * ([issue #3343](https://github.com/jig-harness/jig/issues/3343)).
 *
 * Reads strictly from the hub's own SQLite `world_targets`, `world_facts`
 * and `change_heads` tables (zero live forge/tracker calls), querying only
 * repositories and item keys visible under the viewer's `feed.grants`.
 */
import { ok, type Outcome } from "../../shared/outcome.ts";
import { readChanges } from "./change-operations.ts";
import type { ResolvedHost } from "./feed-context.ts";
import {
  envelopesFromProjection,
  type FeedRecordEnvelope,
  type HostRepoProjection,
} from "./feed-fold.ts";
import { grantAllows, type ViewerGrant } from "./feed-grants.ts";
import { scopeProjection, seesFleet } from "./feed-scope.ts";
import type { WorldCursorHead } from "./feed-wire.ts";
import {
  parseGitHubIssueKey,
  parseLinearItemKey,
  type RepoWorldTargets,
} from "./feed-world-extract.ts";
import { overlayProjectionWithWorld } from "./feed-world-overlay.ts";
import {
  DIRECTORY_PARTITION,
  parsePartition,
  repositoryPartition,
} from "./partitions.ts";
import type { HubPorts } from "./ports.ts";
import type { UnitContext } from "./unit.ts";
import {
  githubIssueTarget,
  type HeldTarget,
  readLinearTargetsByKeys,
  readWorldTargets,
} from "./world-operations.ts";

const MAX_TARGETS_PER_READ = 500;
const WORLD_CHANGE_SCAN_LIMIT = 200;

type WorldReadPorts = Pick<HubPorts, "storage">;

interface ReferencedTargets {
  readonly pullsByRepo: Map<string, Set<number>>;
  readonly githubIssuesByRepo: Map<string, Set<number>>;
  readonly linearKeys: Set<string>;
}

function addNumber(
  map: Map<string, Set<number>>,
  repo: string,
  value: number | null | undefined,
): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    return;
  let set = map.get(repo);
  if (set === undefined) {
    set = new Set();
    map.set(repo, set);
  }
  set.add(value);
}

function collectItemRef(
  refs: ReferencedTargets,
  repo: string,
  item: string | null | undefined,
): void {
  const linear = parseLinearItemKey(item);
  if (linear !== null) {
    refs.linearKeys.add(linear);
    return;
  }
  const gh = parseGitHubIssueKey(item, repo);
  if (gh !== null) addNumber(refs.githubIssuesByRepo, repo, gh);
}

function collectRowRefs(
  refs: ReferencedTargets,
  repo: string,
  rows: readonly {
    readonly pr: number | null;
    readonly item?: string | null;
    readonly target?: string;
  }[],
): void {
  for (const row of rows) {
    addNumber(refs.pullsByRepo, repo, row.pr);
    if (row.pr === null) collectItemRef(refs, repo, row.item ?? row.target);
  }
}

function collectReferencedTargets(
  projections: readonly HostRepoProjection[],
): ReferencedTargets {
  const refs: ReferencedTargets = {
    pullsByRepo: new Map(),
    githubIssuesByRepo: new Map(),
    linearKeys: new Set(),
  };
  for (const proj of projections) {
    const line = proj.line;
    if (line === null) continue;
    const repo = proj.repository.trim().toLowerCase();
    for (const card of line.ready) addNumber(refs.pullsByRepo, repo, card.pr);
    for (const carried of line.carried)
      addNumber(refs.pullsByRepo, repo, carried.pr);
    collectRowRefs(refs, repo, line.needs);
    collectRowRefs(refs, repo, line.queue);
    collectRowRefs(refs, repo, line.sessions);
    collectRowRefs(refs, repo, line.work ?? []);
  }
  return refs;
}

function recordPartitionTarget(
  target: HeldTarget,
  pulls: Map<number, HeldTarget>,
  githubIssues: Map<number, HeldTarget>,
): void {
  if (target.target.startsWith("pull:")) {
    const num = Number(target.target.slice("pull:".length));
    if (Number.isSafeInteger(num) && num > 0) pulls.set(num, target);
    return;
  }
  if (target.target.startsWith("issue:")) {
    const num = Number(target.target.slice("issue:".length));
    if (Number.isSafeInteger(num) && num > 0) githubIssues.set(num, target);
  }
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    out.push(items.slice(i, i + size));
  return out;
}

async function loadRepoPartitionTargets(
  ports: WorldReadPorts,
  context: UnitContext,
  repo: string,
  pullNumbers: ReadonlySet<number>,
  issueNumbers: ReadonlySet<number>,
): Promise<
  Outcome<{
    readonly pulls: Map<number, HeldTarget>;
    readonly githubIssues: Map<number, HeldTarget>;
  }>
> {
  const partition = repositoryPartition(repo);
  if (!parsePartition(partition).ok) {
    return ok({ pulls: new Map(), githubIssues: new Map() });
  }
  const names = [
    ...[...pullNumbers].map((pr) => `pull:${pr}`),
    ...[...issueNumbers].map((num) => githubIssueTarget(num)),
  ];
  if (names.length === 0)
    return ok({ pulls: new Map(), githubIssues: new Map() });

  const pulls = new Map<number, HeldTarget>();
  const githubIssues = new Map<number, HeldTarget>();
  for (const batch of chunks(names, MAX_TARGETS_PER_READ)) {
    const read = await ports.storage.run(context, partition, readWorldTargets, {
      targets: batch,
    });
    if (!read.ok) return read;
    for (const target of read.value)
      recordPartitionTarget(target, pulls, githubIssues);
  }
  return ok({ pulls, githubIssues });
}

async function loadLinearTargets(
  ports: WorldReadPorts,
  context: UnitContext,
  keys: ReadonlySet<string>,
): Promise<Outcome<Map<string, HeldTarget>>> {
  const byKey = new Map<string, HeldTarget>();
  if (keys.size === 0) return ok(byKey);
  for (const batch of chunks([...keys], MAX_TARGETS_PER_READ)) {
    const read = await ports.storage.run(
      context,
      DIRECTORY_PARTITION,
      readLinearTargetsByKeys,
      { keys: batch },
    );
    if (!read.ok) return read;
    for (const match of read.value) byKey.set(match.identifier, match.target);
  }
  return ok(byKey);
}

export interface WorldOnlyFilter {
  readonly keys: ReadonlySet<string>;
  readonly dirtyTargetsByRepo: ReadonlyMap<string, ReadonlySet<string> | "all">;
  readonly dirtyLinearTargets: ReadonlySet<string> | "all" | null;
}

function repoTargetDirty(
  dirty: ReadonlySet<string> | "all" | undefined,
  pulls: ReadonlySet<number> | undefined,
  issues: ReadonlySet<number> | undefined,
): boolean {
  if (dirty === undefined) return false;
  if (dirty === "all") return true;
  for (const pr of pulls ?? []) if (dirty.has(`pull:${pr}`)) return true;
  for (const num of issues ?? [])
    if (dirty.has(githubIssueTarget(num))) return true;
  return false;
}

function linearTargetDirty(
  dirty: ReadonlySet<string> | "all" | null,
  keys: ReadonlySet<string>,
  linearMap: ReadonlyMap<string, HeldTarget>,
): boolean {
  if (dirty === null || keys.size === 0) return false;
  if (dirty === "all") return true;
  for (const key of keys) {
    const held = linearMap.get(key);
    if (held !== undefined && dirty.has(held.target)) return true;
  }
  return false;
}

function projectionAffectedByWorldDelta(
  proj: HostRepoProjection,
  repo: string,
  linearMap: ReadonlyMap<string, HeldTarget>,
  filter: WorldOnlyFilter,
): boolean {
  const refs = collectReferencedTargets([proj]);
  if (
    repoTargetDirty(
      filter.dirtyTargetsByRepo.get(repo),
      refs.pullsByRepo.get(repo),
      refs.githubIssuesByRepo.get(repo),
    )
  )
    return true;
  return linearTargetDirty(
    filter.dirtyLinearTargets,
    refs.linearKeys,
    linearMap,
  );
}

/** True when any projection references a Linear item key. */
export function projectionsHaveLinearRefs(
  projections: readonly HostRepoProjection[],
): boolean {
  return collectReferencedTargets(projections).linearKeys.size > 0;
}

function overlayOneProjectionForViewer(input: {
  readonly proj: HostRepoProjection;
  readonly grant: ViewerGrant;
  readonly fleet: boolean;
  readonly repoWorlds: ReadonlyMap<
    string,
    {
      readonly pulls: Map<number, HeldTarget>;
      readonly githubIssues: Map<number, HeldTarget>;
    }
  >;
  readonly linearMap: Map<string, HeldTarget>;
  readonly worldOnlyFilter: WorldOnlyFilter | undefined;
}): HostRepoProjection | null {
  const { proj, grant, fleet, repoWorlds, linearMap, worldOnlyFilter } = input;
  const repo = proj.repository.trim().toLowerCase();
  const key = `${proj.host}\0${proj.repository}`;
  const isWorldOnly = worldOnlyFilter?.keys.has(key) === true;
  if (
    isWorldOnly &&
    worldOnlyFilter !== undefined &&
    !projectionAffectedByWorldDelta(proj, repo, linearMap, worldOnlyFilter)
  ) {
    return null;
  }
  const repoTargets = repoWorlds.get(repo);
  const world: RepoWorldTargets = {
    pulls: repoTargets?.pulls ?? new Map(),
    githubIssues: repoTargets?.githubIssues ?? new Map(),
    linearIssues: linearMap,
  };
  const overlaid = overlayProjectionWithWorld(proj, world);
  const scoped = fleet ? overlaid : scopeProjection(grant, overlaid);
  if (
    isWorldOnly &&
    (overlaid === proj ||
      JSON.stringify(scoped.line) === JSON.stringify(proj.line))
  ) {
    return null;
  }
  return scoped;
}

/**
 * Overlays newer hub world facts onto `projections`, enforcing `grant` both
 * before target lookup (so ungranted references are never queried) and after
 * overlay (so every overlaid field conforms to the viewer's allowlist).
 *
 * When `worldOnlyFilter` is supplied, projections loaded solely because a world
 * partition's change head advanced are kept only when at least one referenced
 * target moved in the change log and the viewer-scoped line actually changed.
 */
export async function overlayProjectionsForViewer(
  ports: WorldReadPorts,
  context: UnitContext,
  grant: ViewerGrant,
  projections: readonly HostRepoProjection[],
  worldOnlyFilter?: WorldOnlyFilter,
): Promise<Outcome<HostRepoProjection[]>> {
  const fleet = seesFleet(grant);
  const preScoped = projections
    .filter((proj) => grantAllows(grant, proj.repository))
    .map((proj) => (fleet ? proj : scopeProjection(grant, proj)));
  if (preScoped.length === 0) return ok([]);

  const refs = collectReferencedTargets(preScoped);
  const repos = new Set([
    ...refs.pullsByRepo.keys(),
    ...refs.githubIssuesByRepo.keys(),
  ]);
  const repoWorlds = new Map<
    string,
    {
      readonly pulls: Map<number, HeldTarget>;
      readonly githubIssues: Map<number, HeldTarget>;
    }
  >();

  for (const repo of repos) {
    if (!grantAllows(grant, repo)) continue;
    const loaded = await loadRepoPartitionTargets(
      ports,
      context,
      repo,
      refs.pullsByRepo.get(repo) ?? new Set(),
      refs.githubIssuesByRepo.get(repo) ?? new Set(),
    );
    if (!loaded.ok) return loaded;
    repoWorlds.set(repo, loaded.value);
  }

  const linear = await loadLinearTargets(ports, context, refs.linearKeys);
  if (!linear.ok) return linear;

  const out: HostRepoProjection[] = [];
  for (const proj of preScoped) {
    const next = overlayOneProjectionForViewer({
      proj,
      grant,
      fleet,
      repoWorlds,
      linearMap: linear.value,
      worldOnlyFilter,
    });
    if (next !== null) out.push(next);
  }
  return ok(out);
}

/** Visible world partitions (`repo:<slug>`, plus `directory` only when `includeLinear` is true). */
export function visibleWorldPartitions(
  hosts: readonly ResolvedHost[],
  options?: { readonly includeLinear?: boolean },
): {
  readonly partitions: string[];
  readonly repoByPartition: Map<string, string>;
  readonly hasLinear: boolean;
} {
  const repoByPartition = new Map<string, string>();
  const hasLinear = options?.includeLinear === true;
  for (const host of hosts) {
    for (const repo of host.repositories) {
      const normalized = repo.trim().toLowerCase();
      const partition = repositoryPartition(normalized);
      if (parsePartition(partition).ok)
        repoByPartition.set(partition, normalized);
    }
  }
  const partitions = [...repoByPartition.keys()].sort((a, b) =>
    a.localeCompare(b),
  );
  if (hasLinear) partitions.push(DIRECTORY_PARTITION);
  return { partitions, repoByPartition, hasLinear };
}

/** Reads the current `change_heads` position of each visible world partition. */
export async function readWorldHeads(
  ports: WorldReadPorts,
  context: UnitContext,
  partitions: readonly string[],
): Promise<Outcome<Record<string, WorldCursorHead>>> {
  const heads: Record<string, WorldCursorHead> = {};
  for (const partition of partitions) {
    const read = await ports.storage.run(context, partition, readChanges, {
      after: Number.MAX_SAFE_INTEGER,
      limit: 1,
    });
    if (!read.ok) return read;
    const head = read.value.head;
    if (head !== null) heads[partition] = { log: head.log, seq: head.seq };
  }
  return ok(heads);
}

export interface WorldDelta {
  readonly heads: Record<string, WorldCursorHead>;
  readonly all: boolean;
  readonly repos: Set<string>;
  readonly dirtyTargetsByRepo: Map<string, Set<string> | "all">;
  readonly dirtyLinearTargets: Set<string> | "all" | null;
  readonly anyChanged: boolean;
}

function dirtyTargetsFromRead(
  prev: WorldCursorHead | undefined,
  read: {
    readonly head: { readonly log: string; readonly seq: number } | null;
    readonly changes: readonly { readonly target: string }[];
    readonly first: number | null;
  },
): Set<string> | "all" | null {
  const { head, changes, first } = read;
  if (head === null) return null;
  if (prev === undefined) return head.seq > 0 ? "all" : null;
  if (head.log !== prev.log) return "all";
  if (head.seq <= prev.seq) return null;
  if (
    first === null ||
    prev.seq + 1 < first ||
    changes.length >= WORLD_CHANGE_SCAN_LIMIT
  )
    return "all";
  return new Set(changes.map((row) => row.target));
}

interface MutableWorldDelta {
  readonly heads: Record<string, WorldCursorHead>;
  readonly repos: Set<string>;
  readonly dirtyTargetsByRepo: Map<string, Set<string> | "all">;
  dirtyLinearTargets: Set<string> | "all" | null;
  all: boolean;
  anyChanged: boolean;
}

function recordPartitionDirty(
  state: MutableWorldDelta,
  partition: string,
  dirty: Set<string> | "all",
  repoByPartition: ReadonlyMap<string, string>,
): void {
  state.anyChanged = true;
  if (partition === DIRECTORY_PARTITION) {
    state.all = true;
    state.dirtyLinearTargets = dirty;
    return;
  }
  const repo = repoByPartition.get(partition);
  if (repo !== undefined) {
    state.repos.add(repo);
    state.dirtyTargetsByRepo.set(repo, dirty);
  }
}

/**
 * Reads each visible world partition's current change-log head and, when
 * `prevWorld` is supplied, the exact target names bumped since `prevWorld`.
 */
export async function readWorldDelta(
  ports: WorldReadPorts,
  context: UnitContext,
  partitions: readonly string[],
  prevWorld: Readonly<Record<string, WorldCursorHead>> | undefined,
  repoByPartition: ReadonlyMap<string, string>,
): Promise<Outcome<WorldDelta>> {
  const state: MutableWorldDelta = {
    heads: {},
    repos: new Set<string>(),
    dirtyTargetsByRepo: new Map<string, Set<string> | "all">(),
    dirtyLinearTargets: null,
    all: false,
    anyChanged: false,
  };

  for (const partition of partitions) {
    const prev = prevWorld?.[partition];
    const read = await ports.storage.run(context, partition, readChanges, {
      after: prev === undefined ? Number.MAX_SAFE_INTEGER : prev.seq,
      limit: prev === undefined ? 1 : WORLD_CHANGE_SCAN_LIMIT,
    });
    if (!read.ok) return read;
    if (read.value.head !== null) {
      state.heads[partition] = {
        log: read.value.head.log,
        seq: read.value.head.seq,
      };
    }
    if (prevWorld === undefined) continue;
    const dirty = dirtyTargetsFromRead(prev, read.value);
    if (dirty !== null)
      recordPartitionDirty(state, partition, dirty, repoByPartition);
  }
  return ok(state);
}

/**
 * Updates changed `"line"` record envelopes with their overlaid projection
 * bodies and appends synthetic `"line"` envelopes for world-only changes.
 */
export function syncLineRecordEnvelopes(
  records: FeedRecordEnvelope[],
  projections: readonly HostRepoProjection[],
  hostNames: ReadonlyMap<string, string>,
  worldOnlyKeys: ReadonlySet<string>,
): FeedRecordEnvelope[] {
  const lineByHostRepo = new Map<string, HostRepoProjection>();
  for (const proj of projections) {
    if (proj.line !== null) {
      lineByHostRepo.set(`${proj.host}\0${proj.repository}`, proj);
    }
  }
  const updated = records.map((rec) => {
    if (rec.kind !== "line") return rec;
    const proj = lineByHostRepo.get(`${rec.host}\0${rec.repository}`);
    return proj?.line == null ? rec : { ...rec, body: proj.line };
  });
  for (const proj of projections) {
    const key = `${proj.host}\0${proj.repository}`;
    if (!worldOnlyKeys.has(key) || proj.line === null) continue;
    const lineEnvelope = envelopesFromProjection(
      hostNames.get(proj.host) ?? proj.host,
      proj,
    ).find((env) => env.kind === "line");
    if (lineEnvelope !== undefined) updated.push(lineEnvelope);
  }
  return updated;
}
