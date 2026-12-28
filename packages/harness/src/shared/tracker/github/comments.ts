/**
 * GitHub issue comment reads with write-verified author trust via
 * `packages/harness/src/shared/trusted-authors.ts` and `packages/harness/src/shared/permission-cache.ts`.
 *
 * `authorAssociation` (`OWNER`, `MEMBER`, `COLLABORATOR`) can include
 * organization members or collaborators with read-only access, so every
 * trust-bearing comment read verifies repository write permission and fails
 * closed (`trusted: false`, `unverifiedAuthority: true`) whenever permission
 * cannot be verified. Authorship proves no permission, so a decision a kind
 * records as write-verified (`epic-acceptance-verdict`, `epic-waiver`) reads
 * the viewer's own authority too, while every kind's read-back keeps
 * counting the reader's own credential. A GitHub App bot's writes are read
 * back without a lookup, since the collaborators endpoint refuses every app
 * bot login; that read-back is marked `ownReadBack`, because the app's own
 * permission cannot be read. It authorizes the adapter's own records (the
 * waiver it posted) and never a person's verdict, and an author the forge
 * names no login for fails closed like an unreadable permission rather than
 * reading as the verified non-writer a verdict reader skips.
 */
import {
  diskPermissionStore,
  type PermissionStore,
} from "../../permission-cache.ts";
import { parseMs } from "../../../../../../plugin/shared/time.ts";
import { authorLogin } from "../../drive/trusted-automation.ts";
import { isAppBotLogin, repositoryAuthorTrust } from "../../trusted-authors.ts";
import { UNKNOWN_ASSOCIATION } from "../../../../../../plugin/shared/tracker/comment-port.ts";
import type { TrackerUser } from "../../../../../../plugin/shared/tracker/port.ts";
import { collaboratorPermission } from "./assigner.ts";
import type { Client } from "./client.ts";
import { PAGE, record, str } from "./read.ts";
import {
  type Repo,
  slug,
} from "../../../../../../plugin/shared/tracker/github/refs.ts";
import { GitHubApiError, pageAll } from "./transport.ts";

export const ADD_COMMENT = `mutation TrackerComment($subjectId: ID!, $body: String!) {
  addComment(input: { subjectId: $subjectId, body: $body }) { clientMutationId }
}`;

const COMMENTS = `
query TrackerComments($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      id
      comments(first: ${PAGE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { id url body createdAt lastEditedAt authorAssociation viewerDidAuthor author { __typename login ... on Node { id } } }
      }
    }
  }
}`;

export interface CommentNode {
  id: string;
  body: string;
  createdAt: string;
  trusted: boolean;
  unverifiedAuthority?: boolean;
  /** GitHub's `authorAssociation`, as it gave it. */
  association: string;
  /** Whether the signed-in credential wrote the comment. */
  self: boolean;
  /** The viewer's own write permission: `null` when it could not be read; `false` for a verified non-writer. */
  authorRepositoryWriter?: boolean | null;
  /**
   * True for the adapter's own write whose permission the forge cannot read:
   * its app bot token's comment, or its own comment the forge names no
   * author for. The read-back proves the adapter wrote it, so it authorizes
   * the adapter's own records (a waiver) and never a person's verdict.
   */
  ownReadBack?: boolean;
  author: TrackerUser | null;
  url?: string;
  editedAt: string | null;
}

/** The user a comment names, or `null` for a deleted account (GitHub's ghost). */
function authorOf(v: unknown): TrackerUser | null {
  if (typeof v !== "object" || v === null) return null;
  const { id } = v as Record<string, unknown>;
  const name = authorLoginOf(v);
  return name !== null && typeof id === "string" ? { id, name } : null;
}

/** The login a comment's author goes by, an app's as `<name>[bot]` so it is never taken for a person of that name. */
export function authorLoginOf(v: unknown): string | null {
  if (typeof v !== "object" || v === null) return null;
  const { login, __typename: type } = v as Record<string, unknown>;
  return typeof login === "string" && login !== ""
    ? authorLogin(typeof type === "string" ? type : "", login)
    : null;
}

function permissionStoreFor(client: Client): PermissionStore | null {
  if (client.permissionStore !== undefined) return client.permissionStore;
  // A direct GraphQL endpoint override must not share the host's default cache.
  if (process.env.JIG_GITHUB_GRAPHQL_URL?.trim()) return null;
  return diskPermissionStore();
}

/** Verify comment authors against the repository and transport that supplied the comments. */
export function commentAuthorTrust(
  client: Client,
  repo: Repo,
  signal?: AbortSignal,
) {
  return repositoryAuthorTrust(slug(repo), {
    ...(signal === undefined ? {} : { signal }),
    permissionStore: permissionStoreFor(client),
    readPermission: (_repo, login, readOpts) =>
      collaboratorPermission(
        { home: repo, transport: client.transport },
        login,
        readOpts.signal,
      ),
  });
}

export interface ReadCommentsOptions {
  /**
   * When supplied, verify repository write permission for each comment where
   * `verify(comment)` is true. When omitted (e.g. `listComments`), no
   * permission lookups are issued and `trusted` stays `false`.
   */
  verify?: (comment: CommentNode) => boolean;
}

/** Read every comment on `key` and verify write permission for candidate authors. */
export async function readComments(
  client: Client,
  key: string,
  signal?: AbortSignal,
  options?: ReadCommentsOptions,
): Promise<{ id: string; comments: CommentNode[] }> {
  const ref = client.ref(key);
  let id = "";
  const nodes = await pageAll(
    client.transport,
    COMMENTS,
    { owner: ref.owner, name: ref.name, number: ref.number },
    (d) => {
      const issue = record(
        record(d.repository, "repository").issue,
        `issue ${key}`,
      );
      id = str(issue.id, `issue ${key}.id`);
      return issue.comments;
    },
    `comments of ${key}`,
    signal,
  );

  const parsed = nodes.map((c, i) => {
    const n = record(c, `comments of ${key}[${i}]`);
    const createdAt = str(n.createdAt, `comments of ${key}[${i}].createdAt`);
    if (!Number.isFinite(parseMs(createdAt)))
      throw new GitHubApiError(`issue ${key}: an unreadable comment node`);
    if (
      n.lastEditedAt !== undefined &&
      n.lastEditedAt !== null &&
      typeof n.lastEditedAt !== "string"
    )
      throw new GitHubApiError(`issue ${key}: an unreadable comment node`);
    const node: CommentNode = {
      id: str(n.id, `comments of ${key}[${i}].id`),
      body: str(n.body, `comments of ${key}[${i}].body`),
      createdAt,
      trusted: false,
      association:
        typeof n.authorAssociation === "string" && n.authorAssociation !== ""
          ? n.authorAssociation
          : UNKNOWN_ASSOCIATION,
      self: n.viewerDidAuthor === true,
      author: authorOf(n.author),
      ...(typeof n.url === "string" && n.url !== "" ? { url: n.url } : {}),
      // A supplied but malformed edit time is kept as written so the
      // answer and verdict readers reject the comment.
      editedAt: typeof n.lastEditedAt === "string" ? n.lastEditedAt : null,
    };
    return {
      node,
      login: authorLoginOf(n.author),
    };
  });

  const verify = options?.verify;
  if (verify === undefined) {
    return { id, comments: parsed.map((p) => p.node) };
  }

  let trust: ReturnType<typeof commentAuthorTrust> | undefined;
  const trustOf = () => (trust ??= commentAuthorTrust(client, ref, signal));

  const comments = await Promise.all(
    parsed.map(async ({ node, login }): Promise<CommentNode> => {
      if (!verify(node)) return node;
      // The adapter must read back what its own credential wrote, but its
      // own comment proves nothing about write permission: an app bot's
      // permission cannot be read at all, and an author GitHub does not
      // name cannot be measured. Every other viewer's own comment is
      // measured like any other author's, so a read-only credential's own
      // verdict carries no authority.
      if (node.self) {
        if (login === null || isAppBotLogin(login))
          return {
            ...node,
            trusted: true,
            authorRepositoryWriter: null,
            ownReadBack: true,
          };
        const writer = await trustOf()(login, node.association, null);
        return { ...node, trusted: true, authorRepositoryWriter: writer };
      }
      if (login === null)
        // An author the forge names no login for proves no write permission
        // either way, so it fails closed like an unreadable one rather than
        // reading as a verified non-writer the verdict reader skips.
        return { ...node, trusted: false, unverifiedAuthority: true };
      const writer = await trustOf()(login, node.association, null);
      if (writer === true) return { ...node, trusted: true };
      if (writer === null)
        return { ...node, trusted: false, unverifiedAuthority: true };
      return node;
    }),
  );

  return { id, comments };
}
