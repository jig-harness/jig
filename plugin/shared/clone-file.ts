/**
 * One file as a GitHub repository's default branch holds it now, read
 * through a local clone with a Git fetch instead of through the forge's
 * API (`forgeBranchFile`): the dispatcher's configuration file and its
 * change-area catalog, for a host whose hub keeps no file. Git's transport
 * spends none of the API's limits.
 *
 * The clone is trusted only to fetch from the forge itself:
 *
 * - its remote has exactly one URL, which no `url.<base>.insteadOf` rule
 *   rewrites, naming `github.com` and the repository asked for
 *   (`clone-remote.ts`);
 * - the branch asked for is still the repository's default branch, as the
 *   remote's own `HEAD` names it (`ls-remote --symref`), so a name read
 *   earlier never reads a branch the repository has moved off;
 * - the branch is fetched by that URL into a private ref, read, and the ref
 *   deleted: no remote-tracking ref or `FETCH_HEAD` another fetch shares;
 * - whether the file exists is read from the commit's tree (`ls-tree`),
 *   never from the wording of an error.
 *
 * Anything else is `unreadable`, carrying Git's own message where a Git
 * call failed, so the caller reads the file on the forge instead. Every
 * call keeps to one deadline.
 */
import { randomUUID } from "node:crypto";
import {
  type CloneRead,
  forgeUrl,
  gitRead,
  unreadable,
} from "./clone-remote.ts";
import { ok } from "./outcome.ts";
import { currentMs } from "./time.ts";

export { forgeRepositoryOf } from "./clone-remote.ts";

type Read<T> = CloneRead<T>;

/** The branch the repository at `url` names as its default (`HEAD`), read from the remote itself. */
async function remoteDefault(
  root: string,
  url: string,
  deadline: number,
): Promise<Read<string>> {
  const listed = await gitRead(
    root,
    ["ls-remote", "--symref", url, "HEAD"],
    deadline,
  );
  if (!listed.ok) return listed;
  const named = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(listed.value);
  return named === null
    ? unreadable("the remote names no default branch")
    : ok(named[1] as string);
}

/** `relpath`'s text in `commit`, `null` when its tree holds no such file. */
async function fileAt(
  root: string,
  commit: string,
  relpath: string,
  deadline: number,
): Promise<Read<string | null>> {
  const entry = await gitRead(
    root,
    ["ls-tree", "-z", commit, "--", relpath],
    deadline,
  );
  if (!entry.ok) return entry;
  const line = entry.value.split("\0")[0] ?? "";
  if (line === "") return ok(null);
  const blob = /^\d+ blob ([0-9a-f]+)\t/.exec(line);
  if (blob === null) return unreadable(`${relpath} is not a file`);
  return gitRead(root, ["cat-file", "blob", blob[1] as string], deadline);
}

/** The branch fetched from `url` into a private ref, and `relpath` read from its commit; the ref deleted whatever the read gave. */
async function fetchedFile(
  root: string,
  url: string,
  branch: string,
  relpath: string,
  deadline: number,
): Promise<Read<string | null>> {
  const ref = `refs/jig-dispatch/${process.pid}-${randomUUID()}`;
  let read: Read<string | null>;
  const fetched = await gitRead(
    root,
    [
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      url,
      `+refs/heads/${branch}:${ref}`,
    ],
    deadline,
  );
  if (!fetched.ok) read = fetched;
  else {
    const commit = await gitRead(
      root,
      ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
      deadline,
    );
    read = commit.ok
      ? await fileAt(root, commit.value.trim(), relpath, deadline)
      : commit;
  }
  const deleted = await gitRead(
    root,
    ["update-ref", "--no-deref", "-d", ref],
    // The ref is removed even when the read spent the deadline.
    Math.max(deadline, currentMs() + 5_000),
  );
  return deleted.ok ? read : deleted;
}

/**
 * `relpath` as the default branch `branch` of the GitHub repository
 * `repository` (`owner/name`) holds it now, read through the clone at
 * `root` within `timeoutSec`: its text, or `null` when the branch holds no
 * such file; `unreadable` when the clone cannot be trusted to read it (see
 * the module comment), the remote's default branch is now another, or a Git
 * call fails.
 */
export async function forgeBranchFile(
  root: string,
  repository: string,
  branch: string,
  relpath: string,
  timeoutSec: number,
): Promise<Read<string | null>> {
  const deadline = currentMs() + timeoutSec * 1000;
  const format = await gitRead(
    root,
    ["check-ref-format", `refs/heads/${branch}`],
    deadline,
  );
  if (!format.ok) return unreadable(`${branch} is not a branch name`);
  const url = await forgeUrl(root, repository, deadline);
  if (!url.ok) return url;
  const current = await remoteDefault(root, url.value, deadline);
  if (!current.ok) return current;
  if (current.value !== branch)
    return unreadable(
      `${repository}'s default branch is now ${current.value}, not ${branch}`,
    );
  return fetchedFile(root, url.value, branch, relpath, deadline);
}
