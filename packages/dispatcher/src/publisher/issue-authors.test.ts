// Scope: whose issue GitHub says it is, and what happens when it does not say.
import { expect, test } from "bun:test";
import { issueAuthors } from "./issue-authors.ts";
import { GitHubRateLimited, Unanswered } from "./problem.ts";

/** What the publisher makes of one answer of GitHub's, and what it asked. */
async function ask(nodeIds: readonly string[], answer: object, status = 200) {
  const asked: unknown[] = [];
  await using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const { variables } = (await request.json()) as { variables: unknown };
      asked.push(new URL(request.url).pathname, variables);
      return Response.json(answer, { status });
    },
  });
  const api = `${server.url.origin}/api/v3`;
  const own = await issueAuthors(api, () => "sample-token")(nodeIds);
  return { own: [...own], asked };
}
const said = (...nodes: unknown[]) => ({ data: { nodes } });
const mine = { id: "a", viewerDidAuthor: true };
const theirs = { id: "b", viewerDidAuthor: false };

test("only the issues that this account wrote are its own", async () => {
  expect(await ask(["a", "b"], said(theirs, mine))).toEqual({
    own: ["a"],
    asked: ["/api/graphql", { ids: ["a", "b"] }],
  });
  expect(await ask([], said())).toEqual({ own: [], asked: [] });
});

test("an author that GitHub does not name is neither Jig nor somebody else", async () => {
  for (const answer of [
    said(mine),
    said(mine, null),
    said(mine, { id: "b" }),
    said(mine, { id: "b", viewerDidAuthor: "false" }),
    { ...said(mine, null), errors: [{ type: "NOT_FOUND" }] },
    { data: null, errors: [{ type: "FORBIDDEN" }] },
    { data: null },
  ])
    await expect(ask(["a", "b"], answer)).rejects.toThrow(Unanswered);
  await expect(ask(["a"], said(mine), 502)).rejects.toThrow(Unanswered);
  await expect(
    ask(["a"], { data: null, errors: [{ type: "RATE_LIMITED" }] }),
  ).rejects.toThrow(GitHubRateLimited);
});
