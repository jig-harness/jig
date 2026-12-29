/**
 * Viewer grants for the hub's source feed (`/feed`)
 * ([design/control-plane.md § One view of every host](../../../design/control-plane.md#one-view-of-every-host)).
 *
 * Each viewer identity the private-network front names is granted either
 * `"all"` or a list of `owner/name` repositories. Comparisons are
 * case-insensitive. Every addition, edit and removal of a grant in the
 * hub's settings is diffed against `hub_viewer_grants` at startup and
 * recorded in `hub_enrollment_audit`.
 */
import { attempt, failed, type Outcome, ok } from "../../shared/outcome.ts";
import { repoSlug } from "./host-wire.ts";

/** What repositories a viewer identity may read through `/feed`. */
export type ViewerRepositories = "all" | readonly string[];

/** One viewer's grant, normalized (viewer and slugs lower-cased, slugs sorted and unique). */
export interface ViewerGrant {
  readonly viewer: string;
  readonly repositories: ViewerRepositories;
}

/** Normalizes a viewer identity from settings or a front header. */
export function normalizeViewer(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Normalizes a repository list or `"all"` into canonical form. */
export function normalizeGrantRepositories(
  repositories: ViewerRepositories,
): ViewerRepositories {
  if (repositories === "all") return "all";
  return [
    ...new Set(repositories.map((repo) => repo.trim().toLowerCase())),
  ].sort((a, b) => a.localeCompare(b));
}

/** Canonical storage encoding for `hub_viewer_grants.repositories`. */
export function serializeGrantRepositories(
  repositories: ViewerRepositories,
): string {
  const normalized = normalizeGrantRepositories(repositories);
  return normalized === "all" ? "all" : JSON.stringify(normalized);
}

/** Parses `hub_viewer_grants.repositories`; a malformed value fails with what led to it. */
export function parseGrantRepositories(
  encoded: string,
): Outcome<ViewerRepositories> {
  if (encoded === "all") return ok("all");
  const parsed = attempt("invalid", "stored grant is not JSON", (): unknown =>
    JSON.parse(encoded),
  );
  if (!parsed.ok) return parsed;
  const malformed = "stored grant is not a list of repository slugs";
  if (!Array.isArray(parsed.value)) return failed("invalid", malformed);
  const slugs: string[] = [];
  for (const item of parsed.value) {
    if (typeof item !== "string") return failed("invalid", malformed);
    const slug = repoSlug(item);
    if (slug === null) return failed("invalid", malformed);
    slugs.push(slug);
  }
  return ok([...new Set(slugs)].sort((a, b) => a.localeCompare(b)));
}

/** Whether `grant` permits reading facts for `repository`. */
export function grantAllows(grant: ViewerGrant, repository: string): boolean {
  if (grant.repositories === "all") return true;
  const normalized = repository.trim().toLowerCase();
  return grant.repositories.includes(normalized);
}

/** The repositories of a host visible under `grant`. */
export function filterGrantRepositories(
  grant: ViewerGrant,
  repositories: readonly string[],
): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const repo of repositories) {
    const normalized = repo.trim().toLowerCase();
    if (!seen.has(normalized) && grantAllows(grant, normalized)) {
      seen.add(normalized);
      kept.push(normalized);
    }
  }
  return kept.sort((a, b) => a.localeCompare(b));
}

/** Whether `grant` can see at least one repository of a host. */
export function hostVisibleToGrant(
  grant: ViewerGrant,
  hostRepositories: readonly string[],
): boolean {
  if (grant.repositories === "all") return true;
  return hostRepositories.some((repo) => grantAllows(grant, repo));
}

/** Finds a viewer's grant from a grant list (case-insensitive). */
export function findViewerGrant(
  grants: readonly ViewerGrant[],
  viewer: string,
): ViewerGrant | null {
  const normalized = normalizeViewer(viewer);
  if (normalized === "") return null;
  return grants.find((g) => g.viewer === normalized) ?? null;
}

export interface GrantChange {
  readonly event:
    | "viewer-grant-added"
    | "viewer-grant-updated"
    | "viewer-grant-removed";
  readonly viewer: string;
  readonly before: ViewerRepositories | null;
  readonly after: ViewerRepositories | null;
}

/**
 * Computes the audit events separating `previous` stored grants from
 * `current` settings grants. Order is deterministic by viewer name.
 */
export function diffViewerGrants(
  previous: readonly ViewerGrant[],
  current: readonly ViewerGrant[],
): GrantChange[] {
  const prevMap = new Map(
    previous.map((g) => [g.viewer, serializeGrantRepositories(g.repositories)]),
  );
  const prevValues = new Map(
    previous.map((g) => [g.viewer, normalizeGrantRepositories(g.repositories)]),
  );
  const currMap = new Map(
    current.map((g) => [g.viewer, serializeGrantRepositories(g.repositories)]),
  );
  const currValues = new Map(
    current.map((g) => [g.viewer, normalizeGrantRepositories(g.repositories)]),
  );
  const viewers = [...new Set([...prevMap.keys(), ...currMap.keys()])].sort(
    (a, b) => a.localeCompare(b),
  );
  const changes: GrantChange[] = [];
  for (const viewer of viewers) {
    const beforeRaw = prevMap.get(viewer);
    const afterRaw = currMap.get(viewer);
    if (beforeRaw === afterRaw) continue;
    if (beforeRaw === undefined) {
      changes.push({
        event: "viewer-grant-added",
        viewer,
        before: null,
        after: currValues.get(viewer) ?? null,
      });
    } else if (afterRaw === undefined) {
      changes.push({
        event: "viewer-grant-removed",
        viewer,
        before: prevValues.get(viewer) ?? null,
        after: null,
      });
    } else {
      changes.push({
        event: "viewer-grant-updated",
        viewer,
        before: prevValues.get(viewer) ?? null,
        after: currValues.get(viewer) ?? null,
      });
    }
  }
  return changes;
}
