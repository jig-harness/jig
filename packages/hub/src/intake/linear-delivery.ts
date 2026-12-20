// Scope: the issue a signed Linear webhook body concerns (OP-SRC-02). The
// tracker instance is the signed organization, the namespace the issue's team.
import { object } from "../server/wire.ts";
import { trackerPartition } from "../storage/records.ts";
import {
  type DeliveryMapping,
  deliveryIdentity,
  INVALID,
  UNSCOPED,
} from "./delivery.ts";
import { issueTarget } from "./targets.ts";
import { type Json, stableId } from "./values.ts";

export interface LinearDeliveryContext {
  readonly bodyDigest: string;
}

/** The issue an event is about: itself, or the one its comment or other part
 * belongs to. */
function issueOf(type: unknown, data: Json) {
  const issue = type === "Issue" ? data : object(data.issue);
  return {
    issueId: stableId(issue?.id ?? data.issueId),
    teamId: stableId(issue?.teamId ?? object(issue?.team)?.id ?? data.teamId),
  };
}

/** The team an issue has just left. The Hub may still hold it there. */
function formerTeam(payload: Json, teamId: string): string | undefined {
  const former = stableId(object(payload.updatedFrom)?.teamId);
  return payload.type === "Issue" && former !== teamId ? former : undefined;
}

export function mapLinearDelivery(
  payload: Json,
  context: LinearDeliveryContext,
): DeliveryMapping {
  const organizationId = stableId(payload.organizationId);
  if (organizationId === undefined) return INVALID;
  const data = object(payload.data) ?? {};
  const { issueId, teamId } = issueOf(payload.type, data);
  if (payload.type === "Issue" && (issueId === undefined || !teamId))
    return INVALID;
  const subjectOf = (trackerNamespace: string) =>
    ({
      kind: "tracker",
      trackerInstanceId: organizationId,
      trackerNamespace,
    }) as const;
  // A source binding covers a team, so an event without one proves no scope.
  if (issueId === undefined)
    return teamId === undefined
      ? UNSCOPED
      : { kind: "untracked", subject: subjectOf(teamId) };
  const occurrence = {
    source: "linear",
    shape: typeof payload.type === "string" ? payload.type : "unknown",
    action: payload.action,
    part: data.id,
    changedAt: data.updatedAt ?? payload.createdAt,
  } as const;
  const partition = trackerPartition(organizationId);
  const itemIn = (namespace: string) => {
    const target = { partition, target: issueTarget(namespace, issueId) };
    return {
      subject: subjectOf(namespace),
      target,
      identity: deliveryIdentity(target, occurrence, context.bodyDigest),
    };
  };
  // An attachment names its issue and no team.
  if (teamId === undefined)
    return { kind: "unplaced", partition, issueId, itemIn };
  const former = formerTeam(payload, teamId);
  return {
    kind: "tracked",
    items: [itemIn(teamId), ...(former === undefined ? [] : [itemIn(former)])],
  };
}
