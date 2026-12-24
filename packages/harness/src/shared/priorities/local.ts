/**
 * The host's individual priorities file, `$JIG_HOME/priorities.local.yaml`
 * (default `~/.jig/priorities.local.yaml`): one person's `priorities/v1`
 * record at the `individual` level, kept beside the machine file and the
 * weights file, never committed and never sent to a hub
 * ([ADR-0028](../../../docs/adr/ADR-0028-a-person-profile-stays-on-the-host.md)).
 *
 * It is read through the fail-closed host-file reader
 * (`plugin/shared/host-local-file.ts`). A missing, blank or comment-only file is no
 * override. A file that is refused, does not parse, is not an individual
 * record or has an unresolved reference of its own is invalid, and an
 * invalid file blocks objective allocation on the host: it never falls back
 * to the repository's record, so a typo cannot quietly hand allocation back.
 *
 * A valid record that names a repository overrides that repository's
 * `.config/priorities.yaml` on this host (`effectiveRecords`): its
 * objectives, classes, order and shares govern allocation, and a reference
 * to one of the repository's objectives takes that objective's selectors.
 * A record that names no part of a repository leaves its ranking to the
 * repository's own record.
 */
import { join } from "node:path";
import { jigHome } from "../../../../../plugin/shared/config-layers.ts";
import {
  type HostFileOptions,
  readHostLocalFile,
} from "../../../../../plugin/shared/host-local-file.ts";
import { load } from "../../../../../plugin/shared/yaml.ts";
import {
  type EpicSelector,
  type Objective,
  isOwnReferenceProblem,
  parsePrioritiesRecord,
  type PrioritiesRecord,
  referenceProblems,
  refKey,
  resolvedSelectors,
} from "../../../../../plugin/shared/priorities/record.ts";

const LOCAL_FILE = "priorities.local.yaml";
const UNAVAILABLE_IDENTITY =
  "the repository's identity is unavailable (no origin URL naming a repository), so the individual file's references to repository objectives could not be checked";

/** The individual priorities file's path. */
export function localPrioritiesPath(
  env: Record<string, string | undefined> = process.env,
): string {
  return join(jigHome(env), LOCAL_FILE);
}

/** The individual priorities file as this read found it. */
export type LocalPrioritiesRead =
  | { path: string; state: "absent"; why: string }
  | { path: string; state: "valid"; record: PrioritiesRecord }
  | { path: string; state: "invalid"; why: string };

/** Read the individual priorities file at `path` now. */
export function readLocalPriorities(
  path: string = localPrioritiesPath(),
  options: HostFileOptions = {},
): LocalPrioritiesRead {
  const file = readHostLocalFile(path, options);
  if (!file.ok) return { path, state: "invalid", why: file.failure.reason };
  if (file.value === null) return { path, state: "absent", why: "absent" };
  const { text } = file.value;
  let blank = false;
  try {
    const value: unknown = load(text);
    blank = (value === null || value === undefined) && isBlank(text);
  } catch {
    // Not YAML: the parser below names why.
  }
  if (blank) return { path, state: "absent", why: "blank" };
  const parsed = parsePrioritiesRecord(text, path);
  if (!parsed.ok) return { path, state: "invalid", why: parsed.failure.reason };
  const record = parsed.value;
  if (record.level !== "individual")
    return {
      path,
      state: "invalid",
      why: `${path}: its level is ${record.level}, not individual`,
    };
  const own = referenceProblems([record]).filter((p) =>
    isOwnReferenceProblem(p, record),
  );
  if (own.length > 0)
    return {
      path,
      state: "invalid",
      why: `${path}: ${own.map((p) => p.text).join("; ")}`,
    };
  return { path, state: "valid", record };
}

/** The repository a ranking is for: its forge slug, its tracker scope and the record its default branch holds. */
export interface RankedRepository {
  slug: string;
  scope: string;
  record: PrioritiesRecord | null;
}

/** The records allocation uses for one repository, and what the individual file did to them. */
export interface EffectiveRecords {
  /** The records the ranking reads, the allocating one first. */
  records: PrioritiesRecord[];
  /** Why objective allocation is blocked, or `null`. */
  blocked: string | null;
  /** Whether the individual record governs this repository's allocation. */
  governs: boolean;
}

/**
 * The records a repository's ranking uses under the individual file. With
 * no file the repository's record is used as it is, blocked where its
 * newest revision is. An invalid file blocks allocation. A valid record that
 * names the repository replaces the repository's record: each objective's
 * references are resolved into its own selectors, so the ranking reads the
 * individual record alone, and a reference to an objective of this
 * repository that its record lacks, or a cycle, blocks allocation.
 */
export function effectiveRecords(
  local: LocalPrioritiesRead,
  repo: RankedRepository,
  repositoryBlocked: string | null,
): EffectiveRecords {
  const repository: EffectiveRecords = {
    records: repo.record === null ? [] : [repo.record],
    blocked: repositoryBlocked,
    governs: false,
  };
  if (local.state === "absent") return repository;
  if (local.state === "invalid")
    return {
      records: [],
      blocked: `the host's individual priorities file is invalid and blocks objective allocation on this host: ${local.why}`,
      governs: false,
    };
  const record = local.record;
  const read = withRepositoryAliases(
    repo.record === null ? [record] : [record, repo.record],
    repo,
  );
  if (!names(record, read, repo)) return repository;
  const unresolved = referenceProblems(read).filter(
    (p) =>
      p.from.level === "individual" &&
      (p.kind === "cycle" || isThisRepository(p.target, repo)),
  );
  if (unresolved.length > 0) {
    const missing = unresolved.some((p) => p.kind === "missing");
    const why =
      missing && repositoryBlocked !== null
        ? `; the repository's own record is not usable: ${repositoryBlocked}`
        : "";
    return {
      records: [],
      blocked: `the host's individual priorities file ${local.path} is infeasible for ${repo.slug} and blocks objective allocation: ${unresolved.map((p) => p.text).join("; ")}${why}`,
      governs: true,
    };
  }
  return {
    records: [
      {
        ...record,
        objectives: record.objectives.map((o) => flattened(o, read)),
      },
    ],
    blocked: null,
    governs: true,
  };
}

/**
 * Why a valid individual record would block allocation for the repository
 * whose record is `repository` (a reference to one of its objectives that it
 * lacks, a cycle, or a reference to another scope when `slug` is unavailable),
 * or `null`. The checkout is known by its real repository slug when `slug`
 * names one, as well as by its record's scope.
 */
export function repositoryReferenceProblem(
  local: Extract<LocalPrioritiesRead, { state: "valid" }>,
  repository: PrioritiesRecord,
  slug: string | null = null,
): string | null {
  const scope = repository.scope;
  const repo = { slug: slug ?? scope, scope, record: repository };
  const blocked = effectiveRecords(local, repo, null).blocked;
  if (blocked !== null || slug !== null) return blocked;
  const read = withRepositoryAliases([local.record, repository], repo);
  const unchecked = [
    ...new Set(
      referenceProblems(read)
        .filter(
          (p) =>
            p.from.level === "individual" && p.target.level === "repository",
        )
        .map(({ target: r }) => refKey(r.level, r.scope, r.id)),
    ),
  ];
  return unchecked.length === 0
    ? null
    : `${UNAVAILABLE_IDENTITY} (${unchecked.join(", ")})`;
}

/**
 * Why the references of a valid individual record to repositories' objectives
 * cannot be checked when the checkout's repository identity is unavailable,
 * or `null` when it holds no such reference (selectors alone cannot dangle).
 */
export function unknownRepositoryProblem(
  local: Extract<LocalPrioritiesRead, { state: "valid" }>,
  unreadable: string,
): string | null {
  const refers = local.record.objectives.some((o) =>
    (o.refs ?? []).some((r) => r.level === "repository"),
  );
  return refers ? `${UNAVAILABLE_IDENTITY}; ${unreadable}` : null;
}

/**
 * Why a valid individual record would block allocation for the repository
 * `slug` when this checkout's record cannot be read (`unreadable` says why),
 * or `null`: a reference to the repository's objectives cannot resolve then.
 */
export function unreadableRepositoryProblem(
  local: Extract<LocalPrioritiesRead, { state: "valid" }>,
  slug: string,
  unreadable: string,
): string | null {
  return effectiveRecords(
    local,
    { slug, scope: slug, record: null },
    unreadable,
  ).blocked;
}

/**
 * `read` with `repo.record` also keyed under every scope spelling that
 * resolves to this repository (`repo.slug`, `repo.record.scope`, ignoring
 * case), so `referenceProblems` and `resolvedSelectors` resolve the slug and
 * the record's own scope to the same record while keeping each reference's
 * written scope in diagnostics.
 */
function withRepositoryAliases(
  read: readonly PrioritiesRecord[],
  repo: RankedRepository,
): readonly PrioritiesRecord[] {
  if (repo.record === null) return read;
  const record = repo.record;
  const aliases = new Set<string>();
  for (const r of read)
    for (const o of r.objectives)
      for (const ref of o.refs ?? [])
        if (isThisRepository(ref, repo) && ref.scope !== record.scope)
          aliases.add(ref.scope);
  if (aliases.size === 0) return read;
  return [...read, ...[...aliases].map((scope) => ({ ...record, scope }))];
}

/** The objective with its references replaced by the selectors they resolve to. */
function flattened(
  objective: Objective,
  records: readonly PrioritiesRecord[],
): Objective {
  const { refs: _refs, ...rest } = objective;
  const epics: EpicSelector[] = resolvedSelectors(objective, records);
  return { ...rest, epics };
}

/** Whether the record names the repository: a selector in its tracker scope, directly or through a reference, or a reference to its record. */
function names(
  record: PrioritiesRecord,
  read: readonly PrioritiesRecord[],
  repo: RankedRepository,
): boolean {
  return record.objectives.some(
    (o) =>
      referencesRepository(o, read, repo, new Set()) ||
      resolvedSelectors(o, read).some((s) => sameScope(s.scope, repo.scope)),
  );
}

/** Whether the objective reaches this repository's record through any chain of references, resolved or not. */
function referencesRepository(
  objective: Objective,
  read: readonly PrioritiesRecord[],
  repo: RankedRepository,
  seen: Set<string>,
): boolean {
  for (const ref of objective.refs ?? []) {
    if (isThisRepository(ref, repo)) return true;
    const key = refKey(ref.level, ref.scope, ref.id);
    if (seen.has(key)) continue;
    seen.add(key);
    const target = read
      .find((r) => r.level === ref.level && r.scope === ref.scope)
      ?.objectives.find((o) => o.id === ref.id);
    if (target !== undefined && referencesRepository(target, read, repo, seen))
      return true;
  }
  return false;
}

/** Scopes are repository names, which the forge treats without case; the checkout's origin is read lowercased. */
function sameScope(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** Whether a reference targets this repository's record. */
function isThisRepository(
  ref: { level: string; scope: string },
  repo: RankedRepository,
): boolean {
  return (
    ref.level === "repository" &&
    (sameScope(ref.scope, repo.slug) ||
      (repo.record !== null && sameScope(ref.scope, repo.record.scope)))
  );
}

function isBlank(raw: string): boolean {
  return raw
    .split("\n")
    .every((l) => l.trim() === "" || l.trim().startsWith("#"));
}
