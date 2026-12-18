/**
 * The refs and files an enrolled host's tick reads through each checkout's
 * own clone with Git, instead of through the forge's API: the base branch
 * tips serialization and a conflict-stopped drive compare against, the
 * release tags the release station waits for, and the change-area catalog
 * on the default branch. The hub's GitHub App has no Contents permission,
 * so the hub keeps none of them; a Git read spends none of the API's
 * limits.
 *
 * Every branch tip and tag of a repository comes from one listing
 * (`forgeRefs`), read the first time a reader of the tick asks and shared
 * by every later reader of that repository: the tips of many base branches
 * cost one listing. The catalog is fetched as the configuration file is
 * (`forgeBranchFile`).
 *
 * Each read through the clone takes at most `CLONE_READ_SEC` and leaves
 * `FALLBACK_RESERVE_SEC` of the tick's bound for the forge's read: a clone
 * that cannot be trusted, a listing that fails, a branch the listing does
 * not name, or no time left reads on the forge, as a host without a hub
 * does, and the log says why.
 */
import { forgeBranchFile } from "../../shared/clone-file.ts";
import type { CloneRead } from "../../shared/clone-remote.ts";
import { type ForgeRefs, forgeRefs } from "../../shared/clone-refs.ts";
import { log } from "../../shared/log.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { branchHead } from "./forge.ts";
import { defaultBranchFile } from "../../skills/drive-pr/scripts/lib/default-branch.ts";
import { secondsLeft, type TickBound } from "./sources/bounded.ts";
import type { RepoTarget } from "./types.ts";

/** The longest one read through the clone may take. */
const CLONE_READ_SEC = 10;

/** What a read through the clone leaves of the tick's bound for the forge's read, should it fail. */
const FALLBACK_RESERVE_SEC = 10;

/**
 * The seconds a read through the clone may take within `bound`: at most
 * `CLONE_READ_SEC`, leaving `FALLBACK_RESERVE_SEC` for the forge's read
 * should it fail; null when less than a second is left for it.
 */
export function cloneReadSeconds(bound: TickBound | undefined): number | null {
  const left = secondsLeft(bound);
  const seconds = Math.min(
    CLONE_READ_SEC,
    left === undefined
      ? CLONE_READ_SEC
      : Math.floor(left - FALLBACK_RESERVE_SEC),
  );
  return seconds >= 1 ? seconds : null;
}

/** Why a read is not made through the clone when the tick's bound is nearly spent. */
const NO_TIME =
  "the tick's bound leaves no time for the clone's read beside the forge's";

/** The tick's reads through its checkouts' clones. */
export interface CloneReads {
  /** Every branch tip and tag of `slug`, listed through the checkout at `path` once a tick. */
  refs(path: string, slug: string): Promise<CloneRead<ForgeRefs>>;
  /** The tick's bound, which every read through the clone leaves room in for the forge's. */
  bound?: TickBound | undefined;
}

/** One tick's reads through the clones, held to `bound`; `list` reads one repository's refs. */
export function cloneReads(
  bound?: TickBound,
  list: typeof forgeRefs = forgeRefs,
): CloneReads {
  const listings = new Map<string, Promise<CloneRead<ForgeRefs>>>();
  return {
    refs(path, slug) {
      const key = slug.toLowerCase();
      let read = listings.get(key);
      if (read === undefined) {
        const seconds = cloneReadSeconds(bound);
        read =
          seconds === null
            ? Promise.resolve(failed("unreadable", NO_TIME))
            : list(path, slug, seconds);
        listings.set(key, read);
      }
      return read;
    },
    bound,
  };
}

/** Say in the log that `what` was not read through the clone of `slug`, so it is read on the forge. */
function onForge(what: string, slug: string, reason: string): void {
  log.debug(`${what} was not read in the clone, so it is read on the forge`, {
    repository: slug,
    reason,
  });
}

/** Reads the commit a branch of a repository is at now (`branchHead`'s form). */
export type BranchHeadRead = typeof branchHead;

/**
 * The commit a branch is at, read from the listing of the clone at `path`
 * where `clone` can read it, and by `forge` otherwise: a clone that does not
 * read, or a listing that names no such branch, leaves the read to the forge.
 */
export function clonedBranchHead(
  clone: CloneReads | undefined,
  path: string,
  forge: BranchHeadRead = branchHead,
): BranchHeadRead {
  if (clone === undefined) return forge;
  return async (slug, branch, timeoutSec) => {
    const refs = await clone.refs(path, slug);
    const head = refs.ok ? refs.value.heads.get(branch) : undefined;
    if (head !== undefined) return ok(head);
    onForge(
      `the head of branch ${branch}`,
      slug,
      refs.ok
        ? "the clone's listing names no such branch"
        : refs.failure.reason,
    );
    return forge(slug, branch, timeoutSec);
  };
}

/**
 * Which of `tags` the repository holds, from the listing of the clone of
 * `repo` where `clone` can read it; null where it cannot, so the caller reads
 * them on the forge.
 */
export async function clonedTags(
  clone: CloneReads | undefined,
  repo: RepoTarget,
  tags: readonly string[],
): Promise<Set<string> | null> {
  if (clone === undefined) return null;
  const refs = await clone.refs(repo.path, repo.slug);
  if (refs.ok) return new Set(tags.filter((tag) => refs.value.tags.has(tag)));
  onForge("the release tags", repo.slug, refs.failure.reason);
  return null;
}

/**
 * `relpath` on `repo`'s default branch, fetched through its clone where
 * `clone` can read it, and by `forge` otherwise.
 */
export async function clonedFile(
  clone: CloneReads | undefined,
  repo: RepoTarget,
  relpath: string,
  forge: typeof defaultBranchFile = defaultBranchFile,
): Promise<Outcome<string | null, "unreadable">> {
  if (clone === undefined) return forge(repo, relpath);
  const seconds = cloneReadSeconds(clone.bound);
  const read =
    seconds === null
      ? null
      : await forgeBranchFile(
          repo.path,
          repo.slug,
          repo.defaultBranch,
          relpath,
          seconds,
        );
  if (read?.ok === true) return read;
  onForge(relpath, repo.slug, read === null ? NO_TIME : read.failure.reason);
  return forge(repo, relpath);
}
