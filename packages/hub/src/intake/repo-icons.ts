// Scope: in-memory cache of repository visual icons read from GitHub, keyed by
// stable repository ID and invalidated only when the repository's base commit
// moves (or hourly while no base commit has been observed yet).
import { isRepoIconDataUrl } from "@jig/protocol/repo-icon";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import type { GithubReader, GithubRepository } from "./github-reader.ts";
import type { IssueLister } from "./issue-listing.ts";

/** Fallback refresh interval only when no base SHA is known yet, and max failure backoff. */
const REFRESH_MS = 3_600_000;
/** Initial backoff after an unheld failure so failed reads never loop. */
const FAILURE_BACKOFF_MS = 900_000;

interface CachedIcon {
  readonly baseSha: string | null;
  readonly icon: string | null;
  readonly refreshedAtMs: number;
}

interface FailedRead {
  readonly baseSha: string | null;
  readonly untilAtMs: number;
  readonly attempts: number;
  readonly explicitHold: boolean;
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

function isFreshCache(
  previous: CachedIcon | undefined,
  known: string | null,
  now: number,
): boolean {
  if (previous === undefined) return false;
  if (known !== null) return previous.baseSha === known;
  return now - previous.refreshedAtMs < REFRESH_MS;
}

function activeBackoff(
  failed: FailedRead | undefined,
  known: string | null,
  now: number,
): number | null {
  if (failed === undefined || now >= failed.untilAtMs) return null;
  return failed.explicitHold || failed.baseSha === known
    ? failed.untilAtMs
    : null;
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
  const failures = new Map<string, FailedRead>();
  const listeners = new Set<() => void>();

  function notify() {
    for (const listener of listeners) listener();
  }

  function recordFailure(
    repositoryId: string,
    known: string | null,
    holdUntilAtMs: number | null,
    now: number,
  ): number {
    const prior = failures.get(repositoryId);
    const attempts = prior && prior.baseSha === known ? prior.attempts + 1 : 1;
    const backoff =
      now + Math.min(REFRESH_MS, FAILURE_BACKOFF_MS * 2 ** (attempts - 1));
    const explicitHold = holdUntilAtMs !== null && holdUntilAtMs > now;
    const untilAtMs = explicitHold ? holdUntilAtMs : backoff;
    failures.set(repositoryId, {
      baseSha: known,
      untilAtMs,
      attempts,
      explicitHold,
    });
    return untilAtMs;
  }

  return {
    lister: {
      async list(repositoryId, signal) {
        const repository = byId.get(repositoryId);
        if (!repository || !reader.repoIcon)
          return { read: 0, holdUntilAtMs: null };
        const known = reader.knownBase?.(repository)?.baseSha ?? null;
        const now = nowMs();
        const previous = cache.get(repositoryId);
        if (isFreshCache(previous, known, now))
          return { read: 0, holdUntilAtMs: null };
        const hold = activeBackoff(failures.get(repositoryId), known, now);
        if (hold !== null) return { read: 0, holdUntilAtMs: hold };
        const answer = await reader.repoIcon(repositoryId, signal);
        if (!answer.ok) {
          // Degraded reader: preserve any previously verified icon and back off.
          const until = recordFailure(
            repositoryId,
            known,
            answer.failure.holdUntilAtMs,
            nowMs(),
          );
          return { read: 0, holdUntilAtMs: until };
        }
        failures.delete(repositoryId);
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
