/**
 * Read the status pages (`design/plan.md`, `ROADMAP.md`, or the entries a
 * scope input names) at the freshly fetched integration branch, for the epic
 * sweep and the epic acceptance snapshot.
 */
import { remoteName } from "../../../../../plugin/shared/consumer.ts";
import { git, type RunResult } from "../../../../../plugin/shared/proc.ts";
import { baseBranch } from "../../../../../plugin/shared/drive/overlay.ts";
import {
  containsEntry,
  EpicSweepError,
  type ReadEntry,
  type StatusEntry,
} from "./epic-sweep-plan.ts";

/** The fetched integration commit and a reader of status entries at it. */
export interface IntegrationRead {
  /** `null` when no entry was asked for, so nothing was fetched. */
  commit: string | null;
  readEntry: ReadEntry;
}

function checkedGit(result: RunResult, purpose: string): string {
  if (result.code !== 0) {
    throw new EpicSweepError(
      `${purpose} (git exit ${result.code}): ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  return result.stdout;
}

/** Fetch `<remote>/<base>` and return its commit. */
export async function fetchIntegrationHead(root: string): Promise<string> {
  const remote = remoteName(root);
  const branch = await baseBranch(root);
  if (!branch)
    throw new EpicSweepError(
      "Cannot identify the repository's integration branch",
    );
  const ref = `refs/heads/${branch}`;
  const tracking = `refs/remotes/${remote}/${branch}`;
  const options = { cwd: root, timeoutSec: 60 };
  checkedGit(
    await git(["check-ref-format", ref], options),
    `Invalid integration ref ${ref}`,
  );
  checkedGit(
    await git(
      ["fetch", "--no-tags", "--", remote, `${ref}:${tracking}`],
      options,
    ),
    `Cannot refresh ${remote}/${branch}`,
  );
  return checkedGit(
    await git(["rev-parse", "--verify", `${tracking}^{commit}`], options),
    `Cannot read ${tracking}`,
  ).trim();
}

/** Read each named status page at `commit`; an absent path is an absent entry. */
export async function entriesAt(
  root: string,
  commit: string,
  entries: readonly StatusEntry[],
): Promise<ReadEntry> {
  const options = { cwd: root, timeoutSec: 60 };
  const documents = new Map<string, string>();
  for (const path of new Set(entries.map((entry) => entry.path))) {
    // `ls-tree` answers an absent path with empty output, where `cat-file`
    // would die on object-name resolution (exit 128), like a real failure.
    const listed = checkedGit(
      await git(["ls-tree", "-z", "--name-only", commit, "--", path], options),
      `Cannot establish whether ${path} exists at ${commit}`,
    );
    if (!listed.split("\0").includes(path)) continue;
    documents.set(
      path,
      checkedGit(
        await git(["show", `${commit}:${path}`], options),
        `Cannot read ${path} at ${commit}`,
      ),
    );
  }
  return async ({ path, heading }) => {
    const document = documents.get(path);
    // A path confirmed absent at the fetched integration commit is an absent
    // entry, not an unreadable document.
    if (document === undefined) return false;
    return containsEntry(document, heading);
  };
}

/**
 * Fetch the integration branch when any entry is named, and read the entries
 * at its head. With no entry named nothing is fetched.
 */
export async function integrationEntries(
  root: string,
  entries: readonly StatusEntry[],
): Promise<IntegrationRead> {
  if (entries.length === 0)
    return { commit: null, readEntry: async () => false };
  const commit = await fetchIntegrationHead(root);
  return { commit, readEntry: await entriesAt(root, commit, entries) };
}
