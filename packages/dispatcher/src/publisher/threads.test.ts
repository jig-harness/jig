// Scope: the answers to a review at a scripted GitHub: where each goes, how a
// lost one is found again, and what is never written to.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { Unanswered } from "./problem.ts";
import { githubThreads, requireOwnBranch } from "./threads.ts";

const REPO = "sample/widgets";
const MARK = "<!-- jig:reply 1 -->";
const place = { prNumber: 7, threadId: "thread-1" };
const answered = { threadRevision: 1, mark: MARK };
const pull = {
  id: "pull-id",
  number: 7,
  repository: { nameWithOwner: "Sample/Widgets" },
};
const said = (viewerDidAuthor: boolean) => ({
  nodes: [{ id: "comment-1", body: `Done.\n${MARK}`, viewerDidAuthor }],
});
const thread = (more: object = {}) => ({
  __typename: "PullRequestReviewThread",
  isResolved: false,
  comments: { nodes: [] },
  pullRequest: pull,
  ...more,
});

let node: object | null;
let failure: object | undefined;
let looked: string;
let writes: { name: string; variables: unknown }[];
beforeEach(() => {
  node = thread();
  failure = undefined;
  writes = [];
  looked = "";
});

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    if (new URL(request.url).pathname !== "/api/graphql")
      return new Response("", { status: 404 });
    const { query, variables } = (await request.json()) as {
      query: string;
      variables: unknown;
    };
    const [, kind, name = ""] = /^(\w+) (\w+)/.exec(query) ?? [];
    if (kind === "query") {
      looked = query;
      return Response.json({ data: { node } });
    }
    if (failure) return Response.json({ data: null, errors: [failure] });
    writes.push({ name, variables });
    const made = {
      JigReply: { comment: { id: "reply-1" } },
      JigComment: { commentEdge: { node: { id: "reply-2" } } },
      JigResolve: { thread: { id: "thread-1", isResolved: true } },
    }[name];
    return Response.json({ data: { made } });
  },
});
afterAll(() => server.stop(true));
const threads = githubThreads(
  `http://127.0.0.1:${server.port}/api/v3`,
  REPO,
  () => "sample-token",
);

test("a thread gets its reply, and a review's own text a comment", async () => {
  expect(await threads.reply(place, "Done.")).toEqual({ id: "reply-1" });
  node = {
    __typename: "PullRequestReview",
    pullRequest: { ...pull, comments: { nodes: [] } },
  };
  expect(await threads.reply(place, "Done.")).toEqual({ id: "reply-2" });
  expect(await threads.resolve(place, answered)).toHaveProperty("refused");
  expect(writes).toEqual([
    { name: "JigReply", variables: { id: "thread-1", body: "Done." } },
    { name: "JigComment", variables: { id: "pull-id", body: "Done." } },
  ]);
});

test("a summary comment is answered on its own pull request, once", async () => {
  const summary = (comments: object, more: object = {}) => ({
    __typename: "IssueComment",
    pullRequest: { ...pull, comments, ...more },
  });
  node = summary({ nodes: [] });
  expect(looked).toBe("");
  expect(await threads.replied(place, MARK)).toBeUndefined();
  expect(looked).toContain("... on IssueComment { pullRequest {");
  expect(await threads.reply(place, "Done.")).toEqual({ id: "reply-2" });
  node = summary(said(true));
  expect(await threads.replied(place, MARK)).toBe("comment-1");
  // One of another pull request, or of an issue, gets nothing.
  node = summary({ nodes: [] }, { number: 8 });
  expect(await threads.reply(place, "Done.")).toHaveProperty("refused");
  node = { __typename: "IssueComment", pullRequest: null };
  expect(await threads.reply(place, "Done.")).toHaveProperty("refused");
  expect(writes).toHaveLength(1);
});

test("a reply is found by its mark only when this account wrote it", async () => {
  expect(await threads.replied(place, MARK)).toBeUndefined();
  node = thread({ comments: said(false) });
  expect(await threads.replied(place, MARK)).toBeUndefined();
  node = thread({ comments: said(true) });
  expect(await threads.replied(place, MARK)).toBe("comment-1");
});

test("a thread is resolved only while the reply is the last word in it", async () => {
  const { nodes } = said(true);
  const [ours] = nodes;
  const theirs = { id: "comment-2", body: "No.", viewerDidAuthor: false };
  for (const comments of [
    // They wrote before the reply, after it, or instead of it.
    { totalCount: 3, nodes: [theirs, theirs, ours] },
    { totalCount: 2, nodes: [ours, theirs] },
    { totalCount: 2, nodes: [theirs, theirs] },
  ]) {
    node = thread({ comments });
    expect(await threads.resolve(place, answered)).toHaveProperty("refused");
  }
  expect(writes).toEqual([]);
  node = thread({ comments: { totalCount: 2, nodes: [theirs, ours] } });
  expect(await threads.resolve(place, answered)).toEqual({ id: "thread-1" });
});

test("nothing is written to another pull request or repository", async () => {
  for (const changed of [
    { ...pull, number: 8 },
    { ...pull, repository: { nameWithOwner: "sample/other" } },
  ]) {
    node = thread({ pullRequest: changed });
    expect(await threads.reply(place, "Done.")).toHaveProperty("refused");
    expect(await threads.resolve(place, answered)).toHaveProperty("refused");
  }
  node = null;
  expect(await threads.reply(place, "Done.")).toHaveProperty("refused");
  expect(writes).toEqual([]);
});

test("a refusal is told apart from an answer that says nothing", async () => {
  failure = { type: "FORBIDDEN" };
  expect(await threads.reply(place, "Done.")).toEqual({ refused: "FORBIDDEN" });
  failure = { type: "RATE_LIMITED" };
  await expect(threads.reply(place, "Done.")).rejects.toThrow(Unanswered);
});

test("only a branch that a host of Jig named is moved", () => {
  expect(() => requireOwnBranch("jig/issue-12-1")).not.toThrow();
  for (const branch of ["main", "jig/issue-", "jig/issue-1/../main"])
    expect(() => requireOwnBranch(branch)).toThrow("not one that a host");
});
