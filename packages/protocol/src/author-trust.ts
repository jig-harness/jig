// Scope: what a source vouches for about the author of a comment, and a comment
// without that for a reader of an older release. The level informs triage and
// grants nothing. What could not be read is "unknown".
import type { SourceComment } from "../generated/contract/types.ts";

export type AuthorTrust = NonNullable<SourceComment["authorTrust"]>;

type Json = Readonly<Record<string, unknown>>;
const object = (value: unknown): Json =>
  typeof value === "object" && value !== null ? (value as Json) : {};

const AUTHOR = "author { __typename login }";
/** The GraphQL fields that tell of the author of an issue comment. */
export const COMMENT_AUTHOR = `${AUTHOR} authorAssociation`;
/** The same of a review. */
export const REVIEW_AUTHOR = `${COMMENT_AUTHOR} authorCanPushToRepository`;
/** The same of a comment in a review thread: its review has the same author. */
export const THREAD_COMMENT_AUTHOR = `${COMMENT_AUTHOR} pullRequestReview { ${AUTHOR} authorCanPushToRepository }`;

/** Whether GitHub says that the author can push, or undefined. */
function canPush(node: Json): boolean | undefined {
  const own = node.authorCanPushToRepository;
  if (typeof own === "boolean") return own;
  const review = object(node.pullRequestReview);
  const [writer, reviewer] = [object(node.author), object(review.author)];
  const says = review.authorCanPushToRepository;
  return typeof says === "boolean" &&
    writer.login === reviewer.login &&
    writer.__typename === reviewer.__typename
    ? says
    : undefined;
}

/** Whether the author owns the repository, where no review says more. */
const owns = (node: Json): true | undefined =>
  !("authorCanPushToRepository" in node) &&
  !("pullRequestReview" in node) &&
  node.authorAssociation === "OWNER"
    ? true
    : undefined;

/** What GitHub vouches for about the author of `node`, read with the fields
 * above. The association alone settles only the owner: a member or collaborator
 * may only read, and a private member who can write shows as a contributor. */
export function githubAuthorTrust(value: unknown): AuthorTrust {
  const node = object(value);
  const { __typename: type, login } = object(node.author);
  if (typeof login !== "string" || !login) return "unknown";
  if (type === "Bot") return "app";
  if (type !== "User") return "unknown";
  const pushes = canPush(node) ?? owns(node);
  if (pushes === undefined) return "unknown";
  return pushes ? "writer" : "outside";
}

/** `holder` with its comments as a reader of an older release takes them. */
export function withPlainComments<
  T extends { readonly comments?: readonly SourceComment[] },
>(holder: T): T {
  if (!holder.comments) return holder;
  const comments = holder.comments.map(({ author, body, createdAtMs }) => ({
    author,
    body,
    createdAtMs,
  }));
  return { ...holder, comments };
}
