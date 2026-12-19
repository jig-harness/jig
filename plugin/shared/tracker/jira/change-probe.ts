/** The dispatcher's existence check, kept separate from a tick's change read. */
import { stringList, keyList, KEY } from "./jql.ts";
import { record } from "./read.ts";
import { JiraApiError, type JiraTransport } from "./transport.ts";

export interface JiraChangeQuery {
  identities: readonly string[];
  keys: readonly string[];
  since: number;
  before: number;
}

/** One bounded search. Epoch milliseconds keep the bounds independent of the Jira profile's time zone. */
export async function jiraChange(
  transport: JiraTransport,
  project: string,
  query: JiraChangeQuery,
  signal?: AbortSignal,
): Promise<boolean> {
  const keys = query.keys.filter((key) => KEY.test(key));
  const clauses = [
    ...(query.identities.length === 0
      ? []
      : [
          `(project = ${project} AND assignee in ${stringList(query.identities)})`,
        ]),
    ...(keys.length === 0 ? [] : [`key in ${keyList(keys)}`]),
  ];
  if (clauses.length === 0) return false;
  const jql = [
    `(${clauses.join(" OR ")})`,
    `updated >= ${Math.trunc(query.since)}`,
    `updated < ${Math.trunc(query.before)}`,
  ].join(" AND ");
  const answer = record(
    await transport(
      {
        method: "POST",
        path: "search/jql",
        body: { jql, maxResults: 1 },
        idempotent: true,
        probe: true,
      },
      signal,
    ),
    "Jira change search",
  );
  if (!Array.isArray(answer.issues) || answer.issues.length > 1)
    throw new JiraApiError(
      "Jira change search returned an invalid issue list",
      {
        code: "unreachable",
      },
    );
  return answer.issues.length === 1;
}
