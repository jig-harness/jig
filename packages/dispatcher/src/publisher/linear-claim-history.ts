// Scope: reading a Linear issue's history back to tell whether a claim's own
// write changed a claimed field, when the write's answer never arrived. Linear's
// update takes no client ID and no precondition, so the entry's author is the
// only proof: the claim saves its intent before it sends.
import { ProgramFailed } from "../host/process.ts";
import {
  type LinearGraphql,
  linearEpochMs,
  linearNodes,
  linearObj,
  linearStr,
  verifyLinearTeam,
} from "./linear-graphql.ts";

/** The fields a claim writes. */
export type ClaimField = "stateId" | "assigneeId";

/** What a claim saved before it sent a write: the value it asked for, the
 * Linear user its token acts as, and the issue's update time in the read right
 * before the write, by Linear's clock. */
export interface ClaimIntent {
  readonly toId: string;
  readonly viewerId: string;
  readonly sinceMs: number;
}

interface ClaimHistoryEntry {
  readonly createdAtMs: number;
  readonly actorId: string | null;
  readonly touchesState: boolean;
  readonly touchesAssignee: boolean;
  readonly toStateId: string | null;
  readonly toAssigneeId: string | null;
}

/** One page of an issue's history, newest first, and its update time then. */
export interface ClaimHistory {
  readonly updatedAtMs: number;
  readonly entries: readonly ClaimHistoryEntry[];
  readonly hasNextPage: boolean;
}

const CLAIM_HISTORY_QUERY = `query JigHostLinearClaimHistory($team: String!, $issue: ID!) {
  organization { id }
  team(id: $team) {
    id
    issues(filter: { id: { eq: $issue } }, includeArchived: true, first: 1) {
      nodes {
        id
        updatedAt
        history(first: 50) {
          nodes { createdAt actorId fromStateId toStateId fromAssigneeId toAssigneeId }
          pageInfo { hasNextPage }
        }
      }
    }
  }
}`;

const idOrNull = (value: unknown) => linearStr(value) || null;

export async function readClaimHistory(
  graphql: LinearGraphql,
  organizationId: string,
  teamId: string,
  itemId: string,
): Promise<ClaimHistory> {
  const answer = await graphql(CLAIM_HISTORY_QUERY, {
    team: teamId,
    issue: itemId,
  });
  const { team } = verifyLinearTeam(
    answer,
    organizationId,
    teamId,
    `the history of issue ${itemId}`,
  );
  const node = linearNodes(team.issues)[0];
  if (!node || linearStr(node.id) !== itemId)
    throw new ProgramFailed(
      `Linear issue ${itemId} does not belong to team ${teamId}`,
    );
  const history = linearObj(node.history);
  return {
    updatedAtMs: linearEpochMs(node.updatedAt),
    entries: linearNodes(history).map((entry) => ({
      createdAtMs: linearEpochMs(entry.createdAt),
      actorId: idOrNull(entry.actorId),
      touchesState: Boolean(
        idOrNull(entry.fromStateId) ?? idOrNull(entry.toStateId),
      ),
      touchesAssignee: Boolean(
        idOrNull(entry.fromAssigneeId) ?? idOrNull(entry.toAssigneeId),
      ),
      toStateId: idOrNull(entry.toStateId),
      toAssigneeId: idOrNull(entry.toAssigneeId),
    })),
    hasNextPage: linearObj(history.pageInfo).hasNextPage === true,
  };
}

/** Whose change the claimed fields show since the claim's intents:
 * - `mine` when an entry by the intent's user after its read set each field to
 *   the value the claim asked for, and nobody else changed a claimed field
 *   since;
 * - `person` when anybody else changed the state or the assignee since;
 * - `unknown` otherwise, also when the page may not reach back to the intent.
 * A token that people also use reads their edits as `mine`. */
export function claimVerdict(
  history: ClaimHistory,
  intents: Partial<Record<ClaimField, ClaimIntent>>,
): "mine" | "person" | "unknown" {
  const all = Object.values(intents);
  const first = all[0];
  if (!first || all.some(({ viewerId }) => viewerId !== first.viewerId))
    return "unknown";
  const sinceMs = Math.min(...all.map((intent) => intent.sinceMs));
  const since = history.entries.filter(
    ({ createdAtMs }) => createdAtMs > sinceMs,
  );
  if (
    since.some(
      (entry) =>
        (entry.touchesState || entry.touchesAssignee) &&
        entry.actorId !== first.viewerId,
    )
  )
    return "person";
  if (since.length === history.entries.length && history.hasNextPage)
    return "unknown";
  const set = (field: ClaimField, intent: ClaimIntent) =>
    since.some(
      (entry) =>
        entry.actorId === intent.viewerId &&
        entry.createdAtMs > intent.sinceMs &&
        (field === "stateId" ? entry.toStateId : entry.toAssigneeId) ===
          intent.toId,
    );
  return Object.entries(intents).every(
    ([field, intent]) => intent && set(field as ClaimField, intent),
  )
    ? "mine"
    : "unknown";
}
