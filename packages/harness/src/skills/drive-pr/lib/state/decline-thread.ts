/**
 * One review thread, read whole for the decline rule (`decline-ruling.ts`):
 * every comment with its author, times, last editor and whether a person
 * wrote it. A read that fails, or a comment whose text or time is missing,
 * refuses: what nobody read is never taken for a finding without severity.
 */
import { agentComment } from "../../../../shared/review-threads/agent-receipts.ts";
import { repositoryAuthorTrust } from "../../../../shared/trusted-authors.ts";
import {
  isRecord,
  valueAt,
} from "../../../../../../../plugin/shared/guards.ts";
import { attempt } from "../../../../../../../plugin/shared/outcome.ts";
import { fail } from "../../../../../../../plugin/shared/drive/cli.ts";
import { ghCall } from "../../../../../../../plugin/shared/drive/proc.ts";
import { withoutAnswerRecord } from "../answer-comment.ts";
import {
  type DeclineComment,
  findingWords,
  isForgeDateTime,
} from "./decline-ruling.ts";

/** Pages read before the check gives up and refuses: 2,000 comments. */
const MAX_PAGES = 20;

const QUERY = `query($threadId:ID!, $cursor:String){
  viewer { login }
  node(id:$threadId){
    ... on PullRequestReviewThread {
      id isResolved pullRequest { number state repository { nameWithOwner } }
      comments(first:100, after:$cursor){
        nodes { id url createdAt lastEditedAt editor { login } author { login __typename } authorAssociation body }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

export interface DeclineThread {
  repo: string;
  pr: number;
  resolved: boolean;
  state: string;
  viewer: string;
  comments: DeclineComment[];
}

interface RawComment extends DeclineComment {
  id: string;
  association: string;
}

interface Page extends Omit<DeclineThread, "comments"> {
  comments: RawComment[];
  /** The next page's cursor; `null` on the last. */
  next: string | null;
}

const hasText = (v: unknown): v is string => typeof v === "string" && v !== "";

function commentFrom(raw: unknown): RawComment | null {
  const words = findingWords(raw);
  if (!isRecord(raw) || words === null) return null;
  const { id, url, createdAt, authorAssociation: association } = raw;
  if (
    !hasText(id) ||
    !hasText(url) ||
    !hasText(association) ||
    !isForgeDateTime(createdAt)
  )
    return null;
  return { ...words, id, url, at: createdAt, association, person: false };
}

function threadTarget(node: unknown) {
  const pr = valueAt(node, "pullRequest", "number");
  const repo = valueAt(node, "pullRequest", "repository", "nameWithOwner");
  const state = valueAt(node, "pullRequest", "state");
  const resolved = valueAt(node, "isResolved");
  return typeof pr === "number" &&
    Number.isSafeInteger(pr) &&
    pr > 0 &&
    hasText(repo) &&
    typeof resolved === "boolean" &&
    (state === "OPEN" || state === "CLOSED" || state === "MERGED")
    ? { pr, repo, state, resolved }
    : null;
}

/** One page of the answer, or `null` when a part the rule needs is missing. */
function pageFrom(stdout: string, threadId: string): Page | null {
  const read = attempt("unreadable", "the review thread", (): unknown =>
    JSON.parse(stdout),
  );
  if (!read.ok || valueAt(read.value, "errors") !== undefined) return null;
  const node = valueAt(read.value, "data", "node");
  const viewer = valueAt(read.value, "data", "viewer", "login");
  const nodes = valueAt(node, "comments", "nodes");
  const info = valueAt(node, "comments", "pageInfo");
  const target = threadTarget(node);
  if (
    valueAt(node, "id") !== threadId ||
    target === null ||
    !hasText(viewer) ||
    !Array.isArray(nodes) ||
    !isRecord(info)
  )
    return null;
  const comments = nodes.map(commentFrom);
  const { hasNextPage, endCursor } = info;
  if (
    comments.includes(null) ||
    typeof hasNextPage !== "boolean" ||
    (hasNextPage && !hasText(endCursor))
  )
    return null;
  return {
    ...target,
    viewer,
    comments: comments as RawComment[],
    next: hasNextPage ? (endCursor as string) : null,
  };
}

async function readPage(threadId: string, cursor: string | null) {
  const args = ["api", "graphql", "-f", `query=${QUERY}`];
  args.push("-f", `threadId=${threadId}`);
  if (cursor !== null) args.push("-f", `cursor=${cursor}`);
  const r = await ghCall(args, { stderr: "inherit" });
  const page = r.code === 0 ? pageFrom(r.stdout, threadId) : null;
  return (
    page ??
    fail(
      1,
      `drive-state.ts: could not read review thread ${threadId}, so its severity is unknown to this check; nothing was answered or resolved. Retry once GitHub answers.`,
    )
  );
}

/** Whether this is human context, and whether its author can decide the finding. */
async function personWrote(
  c: RawComment,
  viewer: string,
  trusted: ReturnType<typeof repositoryAuthorTrust>,
): Promise<Pick<DeclineComment, "person" | "human">> {
  const own = c.login.toLowerCase() === viewer.toLowerCase();
  const human =
    c.type !== "Bot" && !(own && agentComment(c.id, c.body) !== null);
  const person =
    c.type === "User" &&
    human &&
    !withoutAnswerRecord(c.body).includes("<!--") &&
    (own || (await trusted(c.login, c.association, viewer)));
  return { human, person };
}

/** `threadId` with every comment, in the order GitHub lists them. */
export async function readDeclineThread(
  threadId: string,
): Promise<DeclineThread> {
  const first = await readPage(threadId, null);
  const comments = [...first.comments];
  const cursors = new Set<string>();
  let next = first.next;
  for (let page = 1; next !== null; page++) {
    if (page >= MAX_PAGES || cursors.has(next))
      fail(1, `drive-state.ts: ${threadId} has more comments than were read.`);
    cursors.add(next);
    const more = await readPage(threadId, next);
    if (
      more.viewer !== first.viewer ||
      more.repo !== first.repo ||
      more.pr !== first.pr ||
      more.state !== first.state ||
      more.resolved !== first.resolved
    )
      fail(
        1,
        `drive-state.ts: ${threadId} changed while its comments were read.`,
      );
    comments.push(...more.comments);
    next = more.next;
  }
  if (
    comments.length === 0 ||
    new Set(comments.map((c) => c.id)).size !== comments.length
  )
    fail(1, `drive-state.ts: ${threadId}'s comment list is incomplete.`);
  const trusted = repositoryAuthorTrust(first.repo);
  return {
    ...first,
    comments: await Promise.all(
      comments.map(async (c) => ({
        ...c,
        ...(await personWrote(c, first.viewer, trusted)),
      })),
    ),
  };
}
