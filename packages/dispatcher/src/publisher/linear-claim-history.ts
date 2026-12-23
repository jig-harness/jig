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
 * Linear user its token acts as, and the issue's update time and claimed
 * fields in the read right before the write, by Linear's clock. */
export interface ClaimIntent {
  readonly toId: string;
  readonly viewerId: string;
  readonly sinceMs: number;
  readonly seen: {
    readonly stateId: string;
    readonly assigneeId: string | null;
  };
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
    // Only a page that says it is the last one counts as complete.
    hasNextPage: linearObj(history.pageInfo).hasNextPage !== false,
  };
}

type Verdict = "mine" | "person" | "unknown";

const touches = (entry: ClaimHistoryEntry, field: ClaimField) =>
  field === "stateId" ? entry.touchesState : entry.touchesAssignee;
const setTo = (entry: ClaimHistoryEntry, field: ClaimField) =>
  field === "stateId" ? entry.toStateId : entry.toAssigneeId;

/** Whether anybody but the first intent's user changed `field` after that
 * intent's read; in the same millisecond only to a value the read did not
 * show. */
const changedByOther = (
  history: ClaimHistory,
  first: ClaimIntent,
  field: ClaimField,
) =>
  history.entries.some(
    (entry) =>
      touches(entry, field) &&
      entry.actorId !== first.viewerId &&
      (entry.createdAtMs > first.sinceMs ||
        (entry.createdAtMs === first.sinceMs &&
          setTo(entry, field) !== first.seen[field])),
  );

/** Whether an entry by the intent's user after its read set the value it asked
 * for. */
const setByIntent = (
  history: ClaimHistory,
  field: ClaimField,
  intent: ClaimIntent | undefined,
) =>
  intent !== undefined &&
  history.entries.some(
    (entry) =>
      entry.actorId === intent.viewerId &&
      entry.createdAtMs > intent.sinceMs &&
      setTo(entry, field) === intent.toId,
  );

/** Whose change each `written` field shows since the claim's first intent:
 * - `person` when anybody but the intents' user changed that field since;
 * - else `unknown` when the page may not reach back to the first intent;
 * - else `mine` for a field with a mutation answer, and for one of
 *   `unanswered` only when an entry by that user after its own intent's read
 *   set the value the claim asked for;
 * - else `unknown`.
 * A token that people also use reads their edits as the claim's. */
export function claimVerdict(
  history: ClaimHistory,
  intents: Partial<Record<ClaimField, ClaimIntent>>,
  written: readonly ClaimField[],
  unanswered: readonly ClaimField[],
): Partial<Record<ClaimField, Verdict>> {
  const all = Object.values(intents).filter((intent) => intent !== undefined);
  const first = all.toSorted((a, b) => a.sinceMs - b.sinceMs)[0];
  const known = first && all.every((i) => i.viewerId === first.viewerId);
  const reachesBack = !(
    history.hasNextPage &&
    history.entries.every(
      ({ createdAtMs }) => first && createdAtMs >= first.sinceMs,
    )
  );
  const verdict = (field: ClaimField): Verdict => {
    const answered = !unanswered.includes(field);
    if (!first || !known) return answered ? "mine" : "unknown";
    if (changedByOther(history, first, field)) return "person";
    if (!reachesBack) return "unknown";
    return answered || setByIntent(history, field, intents[field])
      ? "mine"
      : "unknown";
  };
  return Object.fromEntries(written.map((field) => [field, verdict(field)]));
}
