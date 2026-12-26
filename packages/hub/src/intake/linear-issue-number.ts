// Scope: ask Linear which issue of a team has a number, for a key such as
// `ENG-42` that a pull request names and the Hub has not read yet. The answer
// also says the team's own key, which no stored team ID shows.
import { object } from "../server/wire.ts";
import { answerErrors } from "./graphql.ts";
import { type GovernedSource, startRead } from "./read.ts";
import { stableId, text } from "./values.ts";

const NUMBERED = `query JigLinearIssueNumber($team: String!, $number: Float!) {
  organization { id }
  team(id: $team) {
    id key
    issues(filter: { number: { eq: $number } }, includeArchived: true, first: 1) {
      nodes { id }
    }
  }
}`;

export interface NumberedIssue {
  /** What the team's issue keys begin with, in upper case. */
  readonly teamKey: string;
  /** Absent when the team has no issue with this number. */
  readonly itemId?: string;
  /** Upper-case key prefix from before a rename that resolved to `itemId`. */
  readonly matchedPrefix?: string;
}

/** What the answer says, or undefined when it does not show the whole team. */
function numberedIssue(
  answer: unknown,
  organizationId: string,
  teamId: string,
): NumberedIssue | undefined {
  const data = object(answer);
  const team = object(data?.team);
  const teamKey = text(team?.key, 100)?.toUpperCase();
  const nodes = object(team?.issues)?.nodes;
  if (
    stableId(object(data?.organization)?.id) !== organizationId ||
    stableId(team?.id) !== teamId ||
    !teamKey ||
    !Array.isArray(nodes)
  )
    return undefined;
  if (nodes.length === 0) return { teamKey };
  const itemId = stableId(object(nodes[0])?.id);
  return itemId === undefined ? undefined : { teamKey, itemId };
}

/** Undefined when Linear gave no whole answer about the team. */
export function createLinearIssueNumber(
  source: GovernedSource,
  organizationId: string,
) {
  return async (
    teamId: string,
    number: number,
    signal: AbortSignal,
  ): Promise<NumberedIssue | undefined> => {
    const answer = await startRead(
      source,
      {
        kind: "tracker",
        trackerInstanceId: organizationId,
        trackerNamespace: teamId,
      },
      signal,
    ).page({
      operation: "JigLinearIssueNumber",
      query: NUMBERED,
      variables: { team: teamId, number },
    });
    return answer.ok && !answerErrors(answer.value).length
      ? numberedIssue(answer.value.data, organizationId, teamId)
      : undefined;
  };
}
