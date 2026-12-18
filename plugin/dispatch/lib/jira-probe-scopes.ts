/** Discover Jira scopes from the default-branch configuration a sweep already read. */
import { credentialKey } from "../../shared/outbound/budget.ts";
import { swallow } from "../../shared/errors.ts";
import { isRecord } from "../../shared/guards.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  jiraAppIdentity,
  jiraAuthorization,
  resolveJiraCredential,
} from "../../skills/do-item/scripts/lib/tracker/jira/credential.ts";
import { KEY } from "../../skills/do-item/scripts/lib/tracker/jira/jql.ts";
import {
  jiraBudgetKey,
  jiraQuotaOwner,
} from "../../skills/do-item/scripts/lib/tracker/jira/quota.ts";
import {
  parseJiraSettings,
  requestBase,
  requireSite,
} from "../../skills/do-item/scripts/lib/tracker/jira/settings.ts";
import {
  type JiraTransport,
  jiraTransportWithCredential,
} from "../../skills/do-item/scripts/lib/tracker/jira/transport.ts";
import type { MachineConfig } from "./machine-config.ts";
import { pickupReads, type PickupReads } from "./pickup-reads.ts";
import { trackerConfigOf } from "../../skills/do-item/scripts/lib/dispatch-section.ts";
import { cachedNativeProbeKeysResult } from "./sources/served-reads.ts";
import { readOnlyStateDb } from "./state.ts";
import type { OpenedRepo } from "./tick-observe.ts";

interface RepositoryScope {
  site: string;
  apiBase: string | null;
  project: string;
  identity: string | null;
}

type ScopeCache = { get(key: string): unknown };

function cacheKey(path: string): string {
  return `jira-probe-repository:${path}`;
}

/** Keep only the connection fields needed by the probe. No checkout or network read is needed on its timer. */
export function rememberJiraRepository(
  { repo, values, section }: Pick<OpenedRepo, "repo" | "values" | "section">,
  cache: PickupReads = pickupReads,
): void {
  let scope: RepositoryScope | null = null;
  try {
    const config = trackerConfigOf(values, repo.slug);
    if (
      config.adapter === "jira" &&
      config.jira.site !== null &&
      config.team !== null
    )
      scope = {
        site: config.jira.site,
        apiBase: config.jira.apiBase,
        project: config.team,
        identity: section.identity,
      };
  } catch (error) {
    swallow(
      error,
      "remember Jira probe scope; the tick reports tracker configuration failures",
    );
  }
  const key = cacheKey(repo.path);
  const existing = cache.get<unknown>(key);
  if (JSON.stringify(existing) !== JSON.stringify(scope)) cache.set(key, scope);
}

function repositoryScope(value: unknown): RepositoryScope | null {
  const fields = savedScopeFields(value);
  if (fields === null) return null;
  try {
    const settings = parseJiraSettings({
      site: fields.site,
      api_base: fields.apiBase,
    });
    requireSite(settings);
    requestBase(settings);
    return fields;
  } catch (error) {
    swallow(error, "read a saved Jira probe scope");
    return null;
  }
}

function savedScopeFields(value: unknown): RepositoryScope | null {
  if (
    !isRecord(value) ||
    typeof value.site !== "string" ||
    typeof value.project !== "string" ||
    !KEY.test(`${value.project}-1`)
  )
    return null;
  const { apiBase, identity } = value;
  if (
    (apiBase !== null && typeof apiBase !== "string") ||
    (identity !== null && typeof identity !== "string")
  )
    return null;
  return {
    site: value.site,
    apiBase,
    project: value.project,
    identity,
  };
}

export interface JiraProbeScope {
  id: string;
  project: string;
  owner: string;
  paths: string[];
  identities: string[];
  keys: string[];
  transport: JiraTransport;
}

/** The Jira probe's scopes, and the saved repository scopes that did not read. */
export interface JiraProbeScopesResult {
  scopes: JiraProbeScope[];
  /** The saved repository scopes that did not read, by repository path. */
  dropped: string[];
  /** Why a saved repository queue did not read, by repository path. */
  droppedReasons?: Record<string, string>;
}

interface SavedRepository {
  path: string;
  stages: MachineConfig["repositories"][number]["stages"];
  scope: RepositoryScope;
}

function fetchRepositories(
  machine: MachineConfig,
  cache: ScopeCache,
): Outcome<
  { repositories: SavedRepository[]; dropped: string[] },
  "unreadable"
> {
  const repositories: SavedRepository[] = [];
  const dropped: string[] = [];
  for (const { path, stages } of machine.repositories) {
    if (stages.length === 0) continue;
    let cached: unknown;
    try {
      cached = cache.get(cacheKey(path));
    } catch (error) {
      swallow(error, "read a saved Jira probe scope");
      dropped.push(path);
      continue;
    }
    if (cached === null || cached === undefined) continue;
    const scope = repositoryScope(cached);
    if (scope === null) {
      dropped.push(path);
      continue;
    }
    repositories.push({ path, stages, scope });
  }
  return ok({ repositories, dropped });
}

function readCache<T>(
  read: (cache: ScopeCache) => T,
): Outcome<T, "unreadable"> {
  const opened = readOnlyStateDb();
  if (!opened.ok)
    return failed("unreadable", opened.failure.reason, opened.failure);
  const db = opened.value?.db;
  try {
    return attempt("unreadable", "the Jira scope cache did not read", () =>
      read({
        get(key: string): unknown {
          const row = db
            ?.query("SELECT value FROM pickup_reads WHERE key = ?")
            .get(key) as { value: string } | null | undefined;
          return row == null ? null : JSON.parse(row.value);
        },
      }),
    );
  } finally {
    db?.close();
  }
}

/** Whether the tick has discovered a Jira repository, or the host explicitly uses or enables Jira. */
export function hasJiraProbeScope(
  machine: MachineConfig,
): Outcome<boolean, "unreadable"> {
  if (
    machine.probeExplicit?.includes("jira") === true ||
    machine.serve?.some(({ tracker }) => tracker.jira !== undefined) === true
  )
    return ok(true);
  if (!machine.repositories.some(({ stages }) => stages.length > 0))
    return ok(false);
  const read = readCache((cache) => fetchRepositories(machine, cache));
  if (!read.ok) return read;
  if (!read.value.ok) return read.value;
  return ok(
    read.value.value.repositories.length > 0 ||
      read.value.value.dropped.length > 0,
  );
}

/** Resolve one credential for the host's Jira transport, then gather every repository and watched key of each scope. */
export async function jiraProbeScopes(
  machine: MachineConfig,
  cache?: ScopeCache,
  env = process.env,
): Promise<Outcome<JiraProbeScopesResult, "unreadable">> {
  const readRepos =
    cache === undefined
      ? readCache((db) => fetchRepositories(machine, db))
      : ok(fetchRepositories(machine, cache));
  if (!readRepos.ok) return readRepos;
  if (!readRepos.value.ok) return readRepos.value;
  const { repositories: repos, dropped } = readRepos.value.value;
  if (repos.length === 0) return ok({ scopes: [], dropped });
  const selected = resolveJiraCredential(env);
  if (!selected.ok)
    return failed("unreadable", selected.failure.reason, selected.failure);
  const authorization = jiraAuthorization(selected.value);
  const header = await authorization.header();
  if (!header.ok)
    return failed("unreadable", header.failure.reason, header.failure);
  const connect = (base: string) =>
    jiraTransportWithCredential(base, selected.value, authorization);
  const appIdentity = jiraAppIdentity(selected.value);
  const combine = (db: ScopeCache) =>
    combineScopes(
      machine,
      repos,
      dropped,
      header.value,
      appIdentity,
      connect,
      db,
    );
  const combined =
    cache === undefined
      ? readCache(combine)
      : attempt("unreadable", "the Jira scope cache did not read", () =>
          combine(cache),
        );
  if (!combined.ok) return combined;
  return combined.value;
}

function combineScopes(
  machine: MachineConfig,
  repos: SavedRepository[],
  dropped: string[],
  header: string,
  appIdentity: string | null,
  connect: (base: string) => JiraTransport,
  cache: ScopeCache,
): Outcome<JiraProbeScopesResult, "unreadable"> {
  const credential = credentialKey("jira", header);
  const people = jiraPeople(machine);
  const scopes = new Map<string, JiraProbeScope>();
  const droppedReasons: Record<string, string> = {};
  for (const { path, stages, scope } of repos) {
    // Recheck the outbound destination under this job's host policy, including any removed allowlist entry.
    const destination = scopeDestination(scope);
    if (destination === null) {
      dropped.push(path);
      continue;
    }
    const identities = scopeIdentities(stages, scope.identity, people);
    const keys = identities.map((person) =>
      cachedNativeProbeKeysResult(
        "jira",
        destination.site,
        scope.project,
        credential,
        person,
        cache,
      ),
    );
    // Keep the unreadable saved queue to its own repository: the other
    // repositories and Jira projects still get probed this tick.
    const unreadable = firstUnreadable(keys);
    if (unreadable !== null) {
      dropped.push(path);
      droppedReasons[path] = unreadable.failure.reason;
      continue;
    }
    const watched = watchedKeys(keys);
    if (!watched.every((key) => KEY.test(key))) {
      dropped.push(path);
      continue;
    }
    addProbeScope(scopes, {
      path,
      project: scope.project,
      destination,
      identities,
      keys: watched,
      header,
      appIdentity,
      connect,
    });
  }
  return ok({
    scopes: [...scopes.values()].filter(
      ({ identities, keys }) => identities.length > 0 || keys.length > 0,
    ),
    dropped,
    ...(Object.keys(droppedReasons).length === 0 ? {} : { droppedReasons }),
  });
}

function jiraPeople(machine: MachineConfig): string[] {
  return (machine.serve ?? []).flatMap(({ tracker }) =>
    tracker.jira === undefined ? [] : [tracker.jira],
  );
}

function scopeDestination(scope: RepositoryScope): {
  site: string;
  base: string;
} | null {
  try {
    const settings = parseJiraSettings({
      site: scope.site,
      api_base: scope.apiBase,
    });
    return { site: requireSite(settings), base: requestBase(settings) };
  } catch (error) {
    swallow(error, "validate a saved Jira probe scope");
    return null;
  }
}

function scopeIdentities(
  stages: MachineConfig["repositories"][number]["stages"],
  identity: string | null,
  people: readonly string[],
): string[] {
  return [
    ...(stages.includes("pickup") ? people : []),
    ...(identity === null ? [] : [identity]),
  ];
}

function watchedKeys(keys: Outcome<string[], "unreadable">[]): string[] {
  return keys.flatMap((result) => (result.ok ? result.value : []));
}

function firstUnreadable(
  keys: Outcome<string[], "unreadable">[],
): Extract<Outcome<string[], "unreadable">, { ok: false }> | null {
  for (const result of keys) if (!result.ok) return result;
  return null;
}

function addProbeScope(
  scopes: Map<string, JiraProbeScope>,
  read: {
    path: string;
    project: string;
    destination: { site: string; base: string };
    identities: string[];
    keys: string[];
    header: string;
    appIdentity: string | null;
    connect: (base: string) => JiraTransport;
  },
): void {
  const { path, project, destination, identities, keys } = read;
  const { site, base } = destination;
  const id = JSON.stringify([site, project, jiraBudgetKey(base, read.header)]);
  const combined: JiraProbeScope = scopes.get(id) ?? {
    id,
    project,
    get owner() {
      return jiraQuotaOwner(base, read.header, read.appIdentity);
    },
    paths: [],
    identities: [],
    keys: [],
    transport: read.connect(base),
  };
  combined.paths.push(path);
  combined.identities = [...new Set([...combined.identities, ...identities])];
  combined.keys = [...new Set([...combined.keys, ...keys])];
  scopes.set(id, combined);
}
