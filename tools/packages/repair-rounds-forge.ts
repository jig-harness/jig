// Scope: the review and the checks of one pull request on the loopback forge,
// as the three programs that read them see them: the Hub's reader, the host's
// own `gh` and the publisher, which replies and resolves.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../plugin/shared/guards.ts";
import { list } from "./hub-read-fixture.ts";

interface Comment {
  readonly id: string;
  readonly body: string;
  readonly isJigs: boolean;
  readonly privateMember?: true;
}
interface Thread {
  readonly id: string;
  readonly comments: Comment[];
  isResolved: boolean;
}
type Conclusion = "PENDING" | "SUCCESS" | "FAILURE";

/** One job of the checks, whose ID its log goes by. */
export const JOB = 901;
const APP = { app: { slug: "github-actions" } };

export interface ReviewedPull {
  readonly number: number;
  readonly repo: string;
  /** The commit the branch is at, read anew each time. */
  readonly head: () => string;
  /** The tip of its base branch, read anew each time too. */
  readonly base: () => string;
  /** Whether the two of them conflict now. */
  readonly conflicts: () => boolean;
  readonly baseBranch?: string;
}

export function openReview({
  number,
  repo,
  head,
  base,
  conflicts,
  baseBranch = "main",
}: ReviewedPull) {
  const threads: Thread[] = [];
  const checks = new Map<string, Conclusion>();
  const pull = {
    id: "PR_sample",
    number,
    state: "OPEN",
    labels: {
      nodes: [] as { name: string }[],
      pageInfo: { hasNextPage: false },
    },
    repository: { nameWithOwner: repo },
  };
  const state = {
    baseBranch,
    recordedBase: undefined as string | undefined,
    state: "OPEN",
    /** What happens after a reply is there and before the forge says so. */
    afterReply: (() => undefined) as () => Promise<void> | void,
    /** The same for a thread that was resolved. */
    afterResolve: (() => undefined) as () => Promise<void> | void,
    /** How many requests resolved a thread. */
    resolutions: 0,
  };
  const commentsOf = ({ comments }: Thread) =>
    comments.map(({ id, body, isJigs }) => ({
      id,
      body,
      createdAt: "2026-12-16T10:00:00Z",
      viewerDidAuthor: isJigs,
      author: { login: isJigs ? "jig" : "reviewer" },
    }));
  const shown = (thread: Thread) => ({
    __typename: "PullRequestReviewThread",
    id: thread.id,
    isResolved: thread.isResolved,
    path: "README.md",
    line: 1,
    pullRequest: pull,
    comments: {
      ...list(commentsOf(thread)),
      totalCount: thread.comments.length,
    },
  });
  const find = (id: unknown) => threads.find((thread) => thread.id === id);

  async function reply(thread: Thread, body: string) {
    const id = `PRRC_${thread.id}_${thread.comments.length}`;
    thread.comments.push({ id, body, isJigs: true });
    await state.afterReply();
    return { comment: { id } };
  }

  return Object.assign(state, {
    open(id: string, body: string, privateMember?: true) {
      threads.push({
        id,
        isResolved: false,
        comments: [
          {
            id: `PRRC_${id}_0`,
            body,
            isJigs: false,
            ...(privateMember ? { privateMember } : {}),
          },
        ],
      });
    },
    /** How the required check of the head ended. */
    check: (conclusion: Conclusion) => checks.set(head(), conclusion),
    /** The replies Jig wrote, by thread. */
    replies: () =>
      threads.map(({ id, isResolved, comments }) => ({
        id,
        isResolved,
        replies: comments
          .filter(({ isJigs }) => isJigs)
          .map(({ body }) => body.split("\n")[0]),
      })),

    /** What the Hub's reader gets for the pull request. */
    read() {
      const oid = head();
      const baseOid = state.recordedBase ?? base();
      const isConflicting = conflicts();
      const conclusion = checks.get(oid) ?? "PENDING";
      const isPending = conclusion === "PENDING";
      const job = {
        __typename: "CheckRun",
        databaseId: JOB,
        name: "gates",
        isRequired: true,
        startedAt: "2026-12-16T11:00:00Z",
        status: isPending ? "IN_PROGRESS" : "COMPLETED",
        conclusion: isPending ? null : conclusion,
        checkSuite: APP,
      };
      return {
        number,
        isDraft: true,
        headRefOid: oid,
        baseRefOid: baseOid,
        baseRefName: state.baseBranch,
        state: state.state,
        mergeable: isConflicting ? "CONFLICTING" : "MERGEABLE",
        reviewDecision: null,
        witnessComments: list([]),
        latestOpinionatedReviews: list([]),
        reviewThreads: {
          ...list(
            threads.map(({ id, isResolved, comments }) => ({
              id,
              isResolved,
              comments: {
                totalCount: comments.length,
                nodes: comments.map(({ privateMember }) =>
                  privateMember
                    ? {
                        authorAssociation: "CONTRIBUTOR",
                        author: { __typename: "User" },
                        reviewActor: {
                          __typename: "User",
                          login: "reviewer",
                          databaseId: 42,
                        },
                      }
                    : { authorAssociation: "MEMBER" },
                ),
              },
            })),
          ),
          totalCount: threads.length,
        },
        headRef: {
          target: {
            oid,
            // Nothing checks a pull request that cannot be merged.
            statusCheckRollup: { contexts: list(isConflicting ? [] : [job]) },
          },
        },
        baseRef: { target: { oid: baseOid } },
      };
    },

    /** Write what the host's `gh` prints, as its stand-in finds it. */
    publish(directory: string, log: string) {
      writeFileSync(
        join(directory, "threads.json"),
        JSON.stringify({ data: { nodes: threads.map(shown) } }),
      );
      writeFileSync(join(directory, "job.log"), log);
    },

    /** The publisher's one look and two mutations. */
    async graphql(request: Request) {
      const asked: unknown = await request.json();
      const variables = isRecord(asked) ? asked.variables : undefined;
      const query = isRecord(asked) ? String(asked.query) : "";
      const { id, body } = isRecord(variables) ? variables : {};
      const thread = find(id);
      if (!thread)
        return Response.json({ data: null, errors: [{ type: "NOT_FOUND" }] });
      if (query.startsWith("query JigThread"))
        return Response.json({ data: { node: shown(thread) } });
      if (query.startsWith("mutation JigReply"))
        return Response.json({
          data: { made: await reply(thread, String(body)) },
        });
      thread.isResolved = true;
      state.resolutions += 1;
      await state.afterResolve();
      return Response.json({
        data: { made: { thread: { id, isResolved: true } } },
      });
    },
  });
}

export type Review = ReturnType<typeof openReview>;
