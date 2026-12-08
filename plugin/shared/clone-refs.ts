/**
 * Every branch tip and tag of a GitHub repository as the forge holds them
 * now, read through a local clone with one `git ls-remote` instead of one
 * API request per branch or tag (`forgeRefs`). Git's transport spends none
 * of the API's limits, and the one listing answers every branch and tag a
 * reader asks about.
 *
 * The clone is trusted only to reach the forge itself (`clone-remote.ts`):
 * its remote has exactly one URL, which no `url.<base>.insteadOf` rule
 * rewrites, naming `github.com` and the repository asked for. The listing
 * goes to that URL, never to a remote-tracking ref an earlier fetch left.
 *
 * A tag is answered by the commit it names: an annotated tag's peeled line
 * (`refs/tags/<name>^{}`) gives its commit, as the forge's tag reads do.
 * Anything else is `unreadable`, carrying Git's own message where a Git call
 * failed, so the caller reads on the forge instead. Every call keeps to one
 * deadline.
 */
import {
  type CloneRead,
  forgeUrl,
  gitRead,
  unreadable,
} from "./clone-remote.ts";
import { ok } from "./outcome.ts";
import { currentMs } from "./time.ts";

/** A repository's branch tips and tags, each by its short name, as one listing gave them. */
export interface ForgeRefs {
  /** Each branch's commit, by branch name (`main`, `feature/x`). */
  heads: ReadonlyMap<string, string>;
  /** Each tag's commit, by tag name: an annotated tag's peeled commit. */
  tags: ReadonlyMap<string, string>;
}

const OBJECT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const HEADS = "refs/heads/";
const TAGS = "refs/tags/";
const PEELED = "^{}";

/** The branch tips and tags one `ls-remote --heads --tags` listing names; unreadable when a line does not parse. */
export function parseRefListing(listing: string): CloneRead<ForgeRefs> {
  const heads = new Map<string, string>();
  const tags = new Map<string, string>();
  const peeled = new Map<string, string>();
  for (const line of listing.split("\n")) {
    if (line.trim() === "") continue;
    const [object, ref, extra] = line.split("\t");
    if (
      object === undefined ||
      ref === undefined ||
      extra !== undefined ||
      !OBJECT.test(object)
    )
      return unreadable(
        `the clone's ref listing has a line that does not read: ${line}`,
      );
    if (ref.startsWith(HEADS)) heads.set(ref.slice(HEADS.length), object);
    else if (ref.startsWith(TAGS) && ref.endsWith(PEELED))
      peeled.set(ref.slice(TAGS.length, -PEELED.length), object);
    else if (ref.startsWith(TAGS)) tags.set(ref.slice(TAGS.length), object);
  }
  for (const [name, commit] of peeled)
    if (tags.has(name)) tags.set(name, commit);
  return ok({ heads, tags });
}

/**
 * The branch tips and tags of the GitHub repository `repository`
 * (`owner/name`) as the forge holds them now, read through the clone at
 * `root` within `timeoutSec` by one listing; `unreadable` when the clone
 * cannot be trusted to reach the forge (see the module comment), the
 * listing fails or does not parse.
 */
export async function forgeRefs(
  root: string,
  repository: string,
  timeoutSec: number,
): Promise<CloneRead<ForgeRefs>> {
  const deadline = currentMs() + timeoutSec * 1000;
  const url = await forgeUrl(root, repository, deadline);
  if (!url.ok) return url;
  const listed = await gitRead(
    root,
    ["ls-remote", "--heads", "--tags", url.value],
    deadline,
  );
  return listed.ok ? parseRefListing(listed.value) : listed;
}
