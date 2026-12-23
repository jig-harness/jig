/**
 * An issue's comments as the Linear adapter reads them: each node checked,
 * its author named and its non-guest team write membership verified, and the
 * list put in creation order, the id breaking a tie, so that every reader of
 * one issue lists its comments alike (the claim marker's earliest-wins rule
 * rests on it).
 */

import { isRecord } from "../../../../../plugin/shared/guards.ts";
import { record, ShapeError, str } from "./linear-shapes.ts";
import type {
  CommentFact,
  FoundComment,
  IssueComment,
  TrackerUser,
} from "../../../../../plugin/shared/tracker/port.ts";
import { UNKNOWN_ASSOCIATION } from "../../../../../plugin/shared/tracker/comment-port.ts";
import { parseMs } from "../../../../../plugin/shared/time.ts";

const COMMENT_USER =
  "id name guest teams(first: 1, filter: { key: { eq: $team } }) { nodes { key } }";

/**
 * Every comment of an issue, a hundred to a page. The author's name, team
 * membership, link and last edit ride in the same request, so a reader of a
 * person's answer or acceptance verdict needs no second one.
 */
export const COMMENTS_QUERY = `
query TrackerComments($id: String!, $team: String!, $after: String) {
  issue(id: $id) {
    id
    comments(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { id url body createdAt editedAt user { ${COMMENT_USER} } }
    }
  }
}`;

/** Comment search across a team's issues, carrying team membership and edit time. */
export const COMMENT_SEARCH_QUERY = `
query TrackerCommentSearch($filter: CommentFilter!, $team: String!, $after: String) {
  comments(first: 100, after: $after, filter: $filter) {
    pageInfo { hasNextPage endCursor }
    nodes { id body createdAt editedAt issue { identifier } user { ${COMMENT_USER} } }
  }
}`;

function teamMembership(nodes: unknown[], team: string): boolean | null {
  let unreadable = false;
  for (const node of nodes) {
    if (!isRecord(node) || typeof node.key !== "string") unreadable = true;
    else if (node.key === team) return true;
  }
  return unreadable ? null : false;
}

/**
 * Resolve a Linear comment author's write membership for `team`:
 * - `true`: verified non-guest member of `team`
 * - `false`: verified non-writer (guest, non-member, integration / deleted account)
 * - `null`: membership cannot be established (fail closed -> `unverifiedAuthority`)
 */
function authorTrust(u: unknown, team: string): boolean | null {
  if (u === null) return false;
  if (!isRecord(u)) return null;
  if (u.guest === true) return false;
  if (typeof u.id !== "string" || u.id === "" || u.guest !== false) return null;
  const teams = isRecord(u.teams) ? u.teams.nodes : undefined;
  return Array.isArray(teams) ? teamMembership(teams, team) : null;
}

/**
 * What Linear vouches for about a comment's author, in GitHub's association
 * words: a non-guest member of `team` is a `MEMBER`, a guest a `GUEST`, a
 * verified non-member of `team` is `NONE`, and a comment with no user or
 * unreadable membership is `UNKNOWN`.
 */
function associationOf(u: unknown, team: string): string {
  const authority = authorTrust(u, team);
  if (authority === true) return "MEMBER";
  if (isRecord(u) && u.guest === true) return "GUEST";
  if (authority === false && u !== null) return "NONE";
  return UNKNOWN_ASSOCIATION;
}

/** The user a comment names, or `null` for one an integration wrote or whose account is gone. */
function authorOf(u: unknown): TrackerUser | null {
  if (!isRecord(u) || typeof u.id !== "string" || u.id === "") return null;
  return {
    id: u.id,
    name: typeof u.name === "string" && u.name !== "" ? u.name : u.id,
  };
}

function parseCommentFact(c: unknown, key: string, team: string): CommentFact {
  // A dropped comment could be the one carrying a marker.
  if (
    !isRecord(c) ||
    typeof c.body !== "string" ||
    typeof c.createdAt !== "string" ||
    !Number.isFinite(parseMs(c.createdAt)) ||
    (c.editedAt !== undefined &&
      c.editedAt !== null &&
      typeof c.editedAt !== "string")
  )
    throw new ShapeError(`issue ${key}: an unreadable comment node`);
  const authority = authorTrust(c.user, team);
  const url = typeof c.url === "string" && c.url !== "" ? c.url : undefined;
  return {
    ...(typeof c.id === "string" ? { id: c.id } : {}),
    body: c.body,
    createdAt: c.createdAt,
    trusted: authority === true,
    ...(authority === null ? { unverifiedAuthority: true } : {}),
    author: authorOf(c.user),
    ...(url === undefined ? {} : { url }),
    // A supplied but malformed edit time is kept as written so the answer
    // and verdict readers reject the comment; only an absent one reads as never edited.
    editedAt: typeof c.editedAt === "string" ? c.editedAt : null,
  };
}

/** The comment nodes of issue `key`, checked and in creation order. */
export function commentFacts(
  nodes: unknown[],
  key: string,
  team: string,
): CommentFact[] {
  return nodes
    .map((c) => parseCommentFact(c, key, team))
    .sort(
      (a, b) =>
        parseMs(a.createdAt) - parseMs(b.createdAt) ||
        (a.id ?? "").localeCompare(b.id ?? ""),
    );
}

/** Parse nodes returned by `COMMENT_SEARCH_QUERY` with team membership trust. */
export function foundComments(
  nodes: unknown[],
  text: string,
  team: string,
): FoundComment[] {
  return nodes.map((n): FoundComment => {
    if (
      !isRecord(n) ||
      typeof n.body !== "string" ||
      !isRecord(n.issue) ||
      typeof n.issue.identifier !== "string" ||
      typeof n.createdAt !== "string" ||
      (n.editedAt !== undefined &&
        n.editedAt !== null &&
        typeof n.editedAt !== "string")
    )
      throw new ShapeError(`comments containing '${text}': an unreadable node`);
    const authority = authorTrust(n.user, team);
    return {
      issue: n.issue.identifier,
      body: n.body,
      createdAt: n.createdAt,
      trusted: authority === true,
      ...(authority === null ? { unverifiedAuthority: true } : {}),
      editedAt: typeof n.editedAt === "string" ? n.editedAt : null,
    };
  });
}

/** Comment node `c`, the `i`th of `key`'s list, as pickup reads it: its author and what Linear vouches for about them with it. */
export function listedComment(
  c: unknown,
  key: string,
  i: number,
  team: string,
): IssueComment {
  const n = record(c, `comments of ${key}[${i}]`);
  const author = authorOf(n.user);
  return {
    body: str(n.body, `comments of ${key}[${i}].body`),
    ...(typeof n.createdAt === "string" ? { createdAt: n.createdAt } : {}),
    ...(author === null ? {} : { author: author.name }),
    authorAssociation: associationOf(n.user, team),
  };
}
