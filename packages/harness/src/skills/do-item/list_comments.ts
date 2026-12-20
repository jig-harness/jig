import { definedFields } from "../../../../../plugin/shared/defined-fields.ts";
import { trackerCommentTrust } from "../../../../../plugin/shared/tracker/comment-author.ts";
/**
 * Fetch every comment on an issue through the consumer's tracker.
 *
 * Type: Discovery
 * Input: an issue key in the configured tracker's shape (`ENG-123`, `#123`)
 * Output: JSON array of `{ body, createdAt, author, authorAssociation, trustedAuthor }`,
 *   oldest first, which feeds straight into
 *   `select_scout_finding.ts --current-hash <hash>` on stdin. `author` is the
 *   comment author's login and `authorAssociation` what the tracker vouches
 *   for about them (GitHub's `OWNER`, `MEMBER`, `COLLABORATOR`, `NONE`, or
 *   the adapter's nearest equivalent, `UNKNOWN` when it cannot say); both are
 *   the tracker's own words. `trustedAuthor` comes from the author check.
 *
 * `--verified` prints instead the port's write-verified comment facts
 *   (`issueComments`: `trusted`, `unverifiedAuthority`,
 *   `authorRepositoryWriter`, `editedAt`, `url`, ...), the form
 *   `reconcile_parent_status.ts` reads an epic's acceptance verdict and
 *   waiver from (`comments` in its answers input).
 *
 * Usage:
 *     jig skill do-item list_comments [--verified] <issue-key>
 *
 * Exit codes: 0 fetched (an empty array is a legitimate result), 2 usage,
 * 1 the tracker unavailable or its answer unusable. A partial comment list is
 * never printed: the scout-finding reuse check would read it as the whole
 * history.
 */

import { parseArgs } from "../../../../../plugin/shared/pickup/cli.ts";
import { openTracker } from "../../../../../plugin/shared/tracker/index.ts";
import { issueKeysOrNull } from "../../../../../plugin/shared/tracker/keys.ts";
import type {
  CommentFact,
  IssueComment,
  Tracker,
} from "../../../../../plugin/shared/tracker/port.ts";

/** Every comment, or `null` (with the reason on stderr) when it cannot be read in full. */
async function listComments(
  issueId: string,
  tracker: Tracker = openTracker(),
): Promise<(IssueComment & { trustedAuthor: boolean })[] | null> {
  try {
    const trust = trackerCommentTrust(tracker, issueId);
    const comments: (IssueComment & { trustedAuthor: boolean })[] = [];
    for (const c of await tracker.listComments(issueId)) {
      comments.push({
        body: c.body,
        ...definedFields({
          createdAt: c.createdAt,
          author: c.author,
          authorAssociation: c.authorAssociation,
          self: c.self,
        }),
        trustedAuthor: await trust(c),
      });
    }
    return comments;
  } catch (err) {
    console.error(
      `could not read the comments of ${issueId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/** Every comment as the port's write-verified facts, or `null` (with the reason on stderr) when it cannot be read in full. */
export async function listVerifiedComments(
  issueId: string,
  tracker: Tracker = openTracker(),
): Promise<CommentFact[] | null> {
  try {
    return (await tracker.issueComments(issueId)).comments;
  } catch (err) {
    console.error(
      `could not read the comments of ${issueId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/** The key as a person may give it, canonical when the key shape reads it. */
function keyOf(input: string): string {
  return issueKeysOrNull()?.normalize(input) ?? input;
}

export async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv, {
    flags: ["verified"],
    values: [],
    usage: "usage: jig skill do-item list_comments [--verified] <issue-key>",
  });
  if (!parsed.ok) {
    console.error(parsed.message);
    return 2;
  }
  let tracker: Tracker;
  try {
    tracker = openTracker();
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const key = keyOf(parsed.args.positional);
  const comments = parsed.args.flags.has("verified")
    ? await listVerifiedComments(key, tracker)
    : await listComments(key, tracker);
  if (comments === null) return 1;
  console.log(JSON.stringify(comments));
  return 0;
}
