// What a dispatch from Work asks Linear itself: whether the issue can start
// before the offer, and the pickup label after the Hub commits it. Both
// use the source credential and budget. The additive mutation is sent at most
// once.
import { object } from "../server/wire.ts";
import { answerErrors } from "./graphql.ts";
import {
  type GovernedSource,
  startRead,
  type SourceTransport,
} from "./read.ts";
import { stableId } from "./values.ts";

const STATE = `query JigLinearIssueState($issue: String!) {
  organization { id }
  issue(id: $issue) { id team { id } state { type } assignee { id } }
}`;

const LOOKUP = `query JigLinearPickupLabel($issue: String!, $label: String!) {
  organization { id }
  issue(id: $issue) {
    id trashed completedAt canceledAt team { id }
    labels(filter: { name: { eq: $label } }, first: 1) { nodes { id } }
  }
  issueLabels(filter: { name: { eq: $label } }, first: 50) {
    nodes { id team { id } isGroup }
    pageInfo { hasNextPage }
  }
}`;

const ADD = `mutation JigLinearAddPickupLabel($issue: String!, $label: String!) {
  issueAddLabel(id: $issue, labelId: $label) { success }
}`;

function labelId(connection: unknown, teamId: string): string | undefined {
  const labels = object(connection);
  if (
    !Array.isArray(labels?.nodes) ||
    object(labels.pageInfo)?.hasNextPage !== false
  )
    return undefined;
  const team: string[] = [];
  const workspace: string[] = [];
  for (const raw of labels.nodes as unknown[]) {
    const node = object(raw);
    const id = stableId(node?.id);
    if (!id || node?.isGroup !== false) continue;
    if (node.team === null) workspace.push(id);
    else if (object(node.team)?.id === teamId) team.push(id);
  }
  const eligible = team.length ? team : workspace;
  return eligible.length === 1 ? eligible[0] : undefined;
}

function currentIssue(
  data: unknown,
  organizationId: string,
  teamId: string,
  issueId: string,
) {
  const found = object(data);
  const issue = object(found?.issue);
  if (
    object(found?.organization)?.id !== organizationId ||
    issue?.id !== issueId ||
    object(issue.team)?.id !== teamId
  )
    return undefined;
  return issue;
}

function canLabel(issue: Record<string, unknown>) {
  return (
    (issue.trashed === false || issue.trashed === null) &&
    issue.completedAt === null &&
    issue.canceledAt === null
  );
}

export type LinearStart = "ready" | "triage" | "taken" | "closed";

const STARTS: ReadonlyMap<unknown, LinearStart> = new Map([
  ["backlog", "ready"],
  ["unstarted", "ready"],
  ["triage", "triage"],
  ["started", "taken"],
  ["completed", "closed"],
  ["canceled", "closed"],
  ["duplicate", "closed"],
]);

/** Whether the issue can start now, or undefined when Linear doesn't say. The
 * Hub keeps Triage as a backlog, and hears of a change only with its webhook. */
export function createLinearStartCheck(
  source: GovernedSource,
  organizationId: string,
) {
  return async (
    teamId: string,
    issueId: string,
    signal: AbortSignal,
  ): Promise<LinearStart | undefined> => {
    const found = await startRead(
      { ...source, priority: true },
      {
        kind: "tracker",
        trackerInstanceId: organizationId,
        trackerNamespace: teamId,
      },
      signal,
    ).page({
      operation: "JigLinearIssueState",
      query: STATE,
      variables: { issue: issueId },
    });
    if (!found.ok || answerErrors(found.value).length) return undefined;
    const issue = currentIssue(
      found.value.data,
      organizationId,
      teamId,
      issueId,
    );
    const start = STARTS.get(object(issue?.state)?.type);
    if (start !== "ready" || issue?.assignee === null) return start;
    return stableId(object(issue?.assignee)?.id) ? "taken" : undefined;
  };
}

export function createLinearPickupLabel(
  source: GovernedSource & { readonly write: SourceTransport },
  organizationId: string,
  label: string,
) {
  return async (
    teamId: string,
    issueId: string,
    write: boolean,
    signal: AbortSignal,
  ) => {
    const subject = {
      kind: "tracker",
      trackerInstanceId: organizationId,
      trackerNamespace: teamId,
    } as const;
    const reader = { ...source, priority: true };
    const reading = startRead(reader, subject, signal);
    const found = await reading.page({
      operation: "JigLinearPickupLabel",
      query: LOOKUP,
      variables: { issue: issueId, label },
    });
    if (!found.ok || answerErrors(found.value).length) return false;
    const data = object(found.value.data);
    const issue = currentIssue(data, organizationId, teamId, issueId);
    if (!issue) return false;
    const current = object(issue.labels)?.nodes;
    if (!Array.isArray(current)) return false;
    if (current.length) return true;
    if (!write || !canLabel(issue)) return false;
    const id = labelId(data?.issueLabels, teamId);
    if (!id) return false;
    const writing = startRead(
      { ...reader, transport: source.write },
      subject,
      signal,
      {
        startedAtMs: reading.startedAtMs,
        authorityGeneration: found.value.authorityGeneration,
      },
    );
    const applied = await writing.page({
      operation: "JigLinearAddPickupLabel",
      query: ADD,
      variables: { issue: issueId, label: id },
    });
    return (
      applied.ok &&
      !answerErrors(applied.value).length &&
      object(object(applied.value.data)?.issueAddLabel)?.success === true
    );
  };
}
