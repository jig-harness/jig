// Scope: what the publisher says in a pull request's review: one reply to each
// thread a round answered, and the resolution its owner allows. A reply carries
// a hidden mark, so that one whose answer was lost is found and never repeated.
import { githubGraphql, type Json, list, object } from "./github-graphql.ts";
import { person, Unanswered } from "./problem.ts";

const COMMENTS =
  "comments(last: 100) { totalCount nodes { id body viewerDidAuthor } }";
const PULL = "id number repository { nameWithOwner }";
const LOOK = `query JigThread($id: ID!) { node(id: $id) { __typename
  ... on PullRequestReviewThread { isResolved ${COMMENTS} pullRequest { ${PULL} } }
  ... on PullRequestReview { pullRequest { ${PULL} ${COMMENTS} } }
  ... on IssueComment { pullRequest { ${PULL} ${COMMENTS} } } } }`;
const REPLY = `mutation JigReply($id: ID!, $body: String!) {
  made: addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $id, body: $body }) { comment { id } } }`;
const COMMENT = `mutation JigComment($id: ID!, $body: String!) {
  made: addComment(input: { subjectId: $id, body: $body }) { commentEdge { node { id } } } }`;
const RESOLVE = `mutation JigResolve($id: ID!) {
  made: resolveReviewThread(input: { threadId: $id }) { thread { id isResolved } } }`;

export interface ThreadPlace {
  readonly prNumber: number;
  readonly threadId: string;
}

/** The ID of what was written, or why GitHub did not write it. */
export type Written = { readonly id: string } | { readonly refused: string };

export function githubThreads(api: string, repo: string, token: () => string) {
  const ask = githubGraphql(
    api,
    token,
    "GitHub did not answer about the review",
  );

  /** The thread as it is, if it is one of this pull request. A review or a
   * summary comment has no thread, and is answered on the pull request. */
  async function look({ prNumber, threadId }: ThreadPlace) {
    const answer = await ask(LOOK, { id: threadId });
    if ("refused" in answer) return undefined;
    const node = object(answer.data.node);
    const pull = object(node.pullRequest);
    const name = object(pull.repository).nameWithOwner;
    if (
      pull.number !== prNumber ||
      typeof name !== "string" ||
      name.toLowerCase() !== repo
    )
      return undefined;
    const isThread = node.__typename === "PullRequestReviewThread";
    const comments = object((isThread ? node : pull).comments);
    return {
      isThread,
      isResolved: node.isResolved === true,
      pullId: String(pull.id),
      count: comments.totalCount,
      comments: list(comments.nodes),
    };
  }

  const isReply = (mark: string) => (comment: Json | undefined) =>
    comment?.viewerDidAuthor === true && String(comment.body).includes(mark);

  const idOf = (value: unknown): string => {
    const { id } = object(value);
    if (typeof id !== "string")
      throw new Unanswered("GitHub did not say what it wrote");
    return id;
  };

  return {
    /** The ID of this account's reply that carries the mark. */
    async replied(
      place: ThreadPlace,
      mark: string,
    ): Promise<string | undefined> {
      const found = (await look(place))?.comments.find(isReply(mark));
      return found && idOf(found);
    },

    async reply(place: ThreadPlace, body: string): Promise<Written> {
      const thread = await look(place);
      if (!thread) return { refused: "It is not on the pull request" };
      const answer = thread.isThread
        ? await ask(REPLY, { id: place.threadId, body })
        : await ask(COMMENT, { id: thread.pullId, body });
      if ("refused" in answer) return answer;
      const { comment, commentEdge } = object(answer.data.made);
      return { id: idOf(comment ?? object(commentEdge).node) };
    },

    async resolved(place: ThreadPlace): Promise<string | undefined> {
      return (await look(place))?.isResolved ? place.threadId : undefined;
    },

    /** Resolve a thread that says nothing more than what the round was given,
     * its `threadRevision` comments, and the reply that carries the mark. */
    async resolve(
      place: ThreadPlace,
      { threadRevision, mark }: { threadRevision: number; mark: string },
    ): Promise<Written> {
      const thread = await look(place);
      if (!thread?.isThread) return { refused: "It is not a review thread" };
      if (
        thread.count !== threadRevision + 1 ||
        !isReply(mark)(thread.comments.at(-1))
      )
        return { refused: "Somebody wrote to it meanwhile" };
      const answer = await ask(RESOLVE, { id: place.threadId });
      if ("refused" in answer) return answer;
      return { id: idOf(object(answer.data.made).thread) };
    },
  };
}

/** Only branches that Jig's hosts name are ever moved. */
export function requireOwnBranch(branch: string): void {
  if (!/^jig\/issue-[A-Za-z0-9-]+$/.test(branch))
    throw person("round-branch-foreign");
}
