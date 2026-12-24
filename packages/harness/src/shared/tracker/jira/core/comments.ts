/**
 * One Jira comment as the client reads it from the issue's comment list:
 * its body as Markdown, when it was written and last edited, and its author
 * as Jira names it, all from the one list request.
 */
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { adfToMarkdown } from "./adf.ts";
import {
  type TrackerUser,
  UNKNOWN_ASSOCIATION,
} from "../../../../../../../plugin/shared/tracker/comment-port.ts";
import { iso } from "./read.ts";

/** One comment, with its author. */
export interface JiraComment {
  id: string;
  body: string;
  createdAt: string;
  /** When it was last edited; `null` when it never was. */
  editedAt: string | null;
  /** `null` for a deleted account. */
  author: Record<string, unknown> | null;
}

/** Comment `c`, the `i`th of `key`'s list; any `updated` time differing from `created` is kept (including an inverted time earlier than `created` so downstream readers reject it). */
export function commentOf(
  c: Record<string, unknown>,
  key: string,
  i: number,
): JiraComment {
  const createdAt = iso(c.created, `comments of ${key}[${i}].created`);
  const updated =
    c.updated === undefined || c.updated === null
      ? null
      : iso(c.updated, `comments of ${key}[${i}].updated`);
  return {
    id: String(c.id ?? i),
    body: adfToMarkdown(c.body),
    createdAt,
    editedAt: updated !== null && updated !== createdAt ? updated : null,
    author: isRecord(c.author) ? c.author : null,
  };
}

/** The link a person opens to read comment `id` of issue `key` on `site`. */
export function commentUrl(site: string, key: string, id: string): string {
  return `${site}/browse/${encodeURIComponent(key)}?focusedCommentId=${encodeURIComponent(id)}`;
}

/** The user a comment's author names, or `null` for a deleted account or one with no id. */
export function commentAuthor(
  author: Record<string, unknown> | null,
): TrackerUser | null {
  const id = author?.accountId;
  if (typeof id !== "string" || id === "") return null;
  const name = author?.displayName;
  return { id, name: typeof name === "string" && name !== "" ? name : id };
}

/**
 * What Jira vouches for about a comment's author, in GitHub's association
 * words: a licensed, non-guest Atlassian account that can be assigned issues
 * in the project is a `MEMBER`, any other known account `NONE`, and a comment
 * with no author (a deleted account) `UNKNOWN`.
 */
export function commentAssociation(
  author: Record<string, unknown> | null,
  trusted: boolean | null,
): string {
  if (trusted === null) return UNKNOWN_ASSOCIATION;
  if (trusted) return "MEMBER";
  return commentAuthor(author) === null ? UNKNOWN_ASSOCIATION : "NONE";
}

/**
 * Resolve a Jira comment author's non-guest project write membership:
 * - `true`: licensed, non-guest Atlassian user assignable in the project
 * - `false`: verified non-writer (deleted account, app/customer, guest, inactive, or not assignable)
 * - `null`: author membership cannot be established (missing/unknown accountType, missing accountId, or malformed guest flag)
 */
export async function resolveJiraAuthorTrust(
  user: Record<string, unknown> | null,
  assignable: (accountId: string, signal?: AbortSignal) => Promise<boolean>,
  signal?: AbortSignal,
): Promise<boolean | null> {
  if (user === null) return false;
  if (typeof user.accountId !== "string" || user.accountId === "") return null;
  if (
    user.accountType === "app" ||
    user.accountType === "customer" ||
    user.guest === true ||
    user.active === false
  )
    return false;
  if (user.accountType !== "atlassian") return null;
  if (user.guest !== undefined && typeof user.guest !== "boolean") return null;
  return assignable(user.accountId, signal);
}
