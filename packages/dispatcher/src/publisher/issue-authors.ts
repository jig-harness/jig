// Scope: which issues the publisher's own account wrote. A hidden mark finds an
// issue, but anybody who has read one can copy it, so GitHub is asked who wrote
// the issue. The question works for a person's token and for an app's.
import { githubGraphql, list } from "./github-graphql.ts";
import { Unanswered } from "./problem.ts";

const AUTHORS = `query JigIssueAuthors($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Issue { id viewerDidAuthor } } }`;
const SILENCE = "GitHub did not say who wrote an issue";

/** Those of up to 100 issues, by node ID, that this account wrote. An issue
 * whose author GitHub does not name is an error: taken for somebody else's it
 * could be filed twice, and taken for Jig's it could be a stranger's. */
export function issueAuthors(api: string, token: () => string) {
  const ask = githubGraphql(api, token, SILENCE);
  return async (
    nodeIds: readonly string[],
    ending?: AbortSignal,
  ): Promise<ReadonlySet<string>> => {
    if (!nodeIds.length) return new Set();
    const answer = await ask(AUTHORS, { ids: nodeIds }, ending);
    const nodes = "refused" in answer ? [] : list(answer.data.nodes);
    const isOwn = new Map(
      nodes.map(({ id, viewerDidAuthor }) => [id, viewerDidAuthor]),
    );
    return new Set(
      nodeIds.filter((id) => {
        const own = isOwn.get(id);
        if (typeof own !== "boolean") throw new Unanswered(SILENCE);
        return own;
      }),
    );
  };
}
