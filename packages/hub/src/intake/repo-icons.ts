// Scope: in-memory cache of repository visual icons read from GitHub, keyed by
// stable repository ID and invalidated when the repository's base commit moves
// or the refresh window elapses.
import { isRepoIconDataUrl } from "@jig/protocol/repo-icon";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import type { GithubReader, GithubRepository } from "./github-reader.ts";
import type { IssueLister } from "./issue-listing.ts";

/** Re-read even without an observed base-branch move after this interval. */
const REFRESH_MS = 3_600_000;

interface CachedIcon {
  readonly baseSha: string | null;
  readonly icon: string | null;
  readonly refreshedAtMs: number;
}

export interface RepoIconStore {
  /** Scheduler-compatible lister that refreshes one repository's icon. */
  readonly lister: IssueLister;
  /** Validated `data:` URIs for the requested repositories, keyed by repoId. */
  iconsFor(repositories: readonly BoundRepository[]): Record<string, string>;
  /** Subscribe to icon updates so held viewer polls wake up. */
  onChange(listener: () => void): () => void;
}

export interface RepoIconStoreOptions {
  readonly repositories: readonly GithubRepository[];
  readonly reader: Pick<GithubReader, "repoIcon" | "knownBase">;
  readonly nowMs: () => number;
}

export function createRepoIconStore({
  repositories,
  reader,
  nowMs,
}: RepoIconStoreOptions): RepoIconStore {
  const byId = new Map(
    repositories.map((repository) => [repository.repositoryId, repository]),
  );
  const cache = new Map<string, CachedIcon>();
  const listeners = new Set<() => void>();

  function notify() {
    for (const listener of listeners) listener();
  }

  return {
    lister: {
      async list(repositoryId, signal) {
        const repository = byId.get(repositoryId);
        if (!repository || !reader.repoIcon)
          return { read: 0, holdUntilAtMs: null };
        const known = reader.knownBase?.(repository)?.baseSha ?? null;
        const previous = cache.get(repositoryId);
        const now = nowMs();
        if (
          previous !== undefined &&
          now - previous.refreshedAtMs < REFRESH_MS &&
          (known === null || previous.baseSha === known)
        ) {
          return { read: 0, holdUntilAtMs: null };
        }
        const answer = await reader.repoIcon(repositoryId, signal);
        if (!answer.ok) {
          // Degraded reader: preserve any previously verified icon on error.
          return { read: 0, holdUntilAtMs: answer.failure.holdUntilAtMs };
        }
        const icon =
          answer.value.icon !== null && isRepoIconDataUrl(answer.value.icon)
            ? answer.value.icon
            : null;
        cache.set(repositoryId, {
          baseSha: answer.value.baseSha ?? known,
          icon,
          refreshedAtMs: nowMs(),
        });
        if ((previous?.icon ?? null) !== icon) notify();
        return { read: 1, holdUntilAtMs: null };
      },
    },

    iconsFor(visible) {
      const icons: Record<string, string> = {};
      for (const { repositoryId, repoId } of visible) {
        const icon = cache.get(repositoryId)?.icon;
        if (icon !== null && icon !== undefined && isRepoIconDataUrl(icon)) {
          icons[repoId] = icon;
        }
      }
      return icons;
    },

    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
