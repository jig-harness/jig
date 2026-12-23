// Scope: recognize the tracker fields a pickup attempt wrote itself.
import { canonicalJson, parseStoredJson } from "./records.ts";

/** One claim write, and the issue update time returned by the tracker. */
export interface ClaimedField {
  readonly value: string;
  readonly revision: number;
}

/** Claim changes an open attempt itself applied to a tracker issue,
 * so a later poll observing those exact changes does not stale the attempt. */
export interface ClaimedTrackerFields {
  readonly stateMoved?: ClaimedField;
  readonly assignedTo?: ClaimedField;
  readonly githubAssignment?: true;
}

export const OPEN_WORKFLOWS = new Set(["backlogged", "queued", "in-progress"]);

export function assignmentMatches(
  issue: Readonly<Record<string, unknown>>,
  assignee: string,
  github?: true,
): boolean {
  if (!github) return issue.assigneeId === assignee;
  const { assignees } = issue;
  return (
    Array.isArray(assignees) &&
    assignees.length === 1 &&
    String(assignees[0]).toLowerCase() === assignee
  );
}

export function sameAfterClaim(
  admittedRaw: string,
  currentRaw: string,
  claims: ClaimedTrackerFields,
  readRevision: number,
): boolean {
  // A read that is older than a write shows the field as it was before, and
  // holds it to that. Between two writes the Hub often has only the first.
  const shown = (field?: ClaimedField) =>
    field && field.revision <= readRevision ? field.value : undefined;
  const claimed = {
    stateMoved: shown(claims.stateMoved),
    assignedTo: shown(claims.assignedTo),
  };
  const admitted = parseStoredJson(admittedRaw) as {
    observation?: Record<string, unknown>;
  };
  const current = parseStoredJson(currentRaw) as {
    observation?: Record<string, unknown>;
  };
  const aObs = admitted?.observation;
  const cObs = current?.observation;
  if (!aObs || !cObs) return false;
  if (
    cObs.closedAtMs !== null ||
    (claims.githubAssignment
      ? cObs.state !== "open"
      : !OPEN_WORKFLOWS.has(String(cObs.workflowState ?? "")))
  )
    return false;
  if (claimed.stateMoved !== undefined && cObs.state !== claimed.stateMoved)
    return false;
  if (
    claimed.assignedTo !== undefined &&
    !assignmentMatches(cObs, claimed.assignedTo, claims.githubAssignment)
  )
    return false;
  const strip = (obs: Record<string, unknown>) => {
    const copy = { ...obs };
    if (claimed.stateMoved !== undefined) {
      delete copy.state;
      delete copy.workflowState;
    }
    if (claimed.assignedTo !== undefined) {
      delete copy.assignee;
      delete copy.assigneeId;
      if (claims.githubAssignment) delete copy.assignees;
    }
    return copy;
  };
  return (
    canonicalJson({ ...admitted, observation: strip(aObs) }) ===
    canonicalJson({ ...current, observation: strip(cObs) })
  );
}
