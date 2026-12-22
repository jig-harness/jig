// Scope: the item a signed GitHub webhook body concerns (OP-SRC-01). The event
// is derived from the shape of the body, because its name travels only in an
// unsigned header.
import { object } from "../server/wire.ts";
import {
  canonicalJson,
  repoPartition,
  trackerPartition,
} from "../storage/records.ts";
import type { BaseMove } from "../storage/base-mergeability.ts";
import type { SourceTarget } from "../storage/source-model.ts";
import {
  type DeliveryMapping,
  deliveryIdentity,
  INVALID,
  type Occurrence,
  UNSCOPED,
} from "./delivery.ts";
import { commitTarget, issueTarget, pullTarget } from "./targets.ts";
import { commitSha, itemNumber, type Json, stableId, text } from "./values.ts";

export interface GithubDeliveryContext {
  /** The stable ID of the forge this webhook's secret belongs to. */
  readonly forgeId: string;
  readonly bodyDigest: string;
}

interface Repository {
  readonly forgeId: string;
  readonly ownerId: string;
  readonly repoId: string;
}

interface GithubEvent {
  /** Undefined when the item has no valid number or commit. */
  readonly target: SourceTarget | undefined;
  readonly occurrence: Occurrence;
  readonly baseMove?: BaseMove;
  readonly baseOnly?: boolean;
}

/** Parts of an event that can change while its item keeps its update time. */
const PARTS = ["review", "comment", "thread"] as const;

function changedPart(payload: Json) {
  for (const name of PARTS) {
    const value = object(payload[name]);
    if (value) return { name, value };
  }
  return undefined;
}

function pullAt(repository: Repository, number: unknown) {
  const prNumber = itemNumber(number);
  return prNumber === undefined
    ? undefined
    : {
        partition: repoPartition(repository.forgeId, repository.repoId),
        target: pullTarget(prNumber),
      };
}

function issueAt(repository: Repository, number: unknown) {
  const issueNumber = itemNumber(number);
  return issueNumber === undefined
    ? undefined
    : {
        partition: trackerPartition(repository.forgeId),
        target: issueTarget(repository.repoId, String(issueNumber)),
      };
}

function commitAt(repository: Repository, sha: unknown) {
  const headSha = commitSha(sha);
  return headSha === undefined
    ? undefined
    : {
        partition: repoPartition(repository.forgeId, repository.repoId),
        target: commitTarget(headSha),
      };
}

function itemEvent(
  payload: Json,
  kind: "pull" | "issue",
  item: Json,
  target: SourceTarget | undefined,
): GithubEvent {
  const part = changedPart(payload);
  return {
    target,
    occurrence: {
      source: "github",
      shape: part ? `${kind}-${part.name}` : kind,
      action: payload.action,
      part: part?.value.id ?? part?.value.node_id,
      commit: object(item.head)?.sha,
      changedAt: item.updated_at,
    },
  };
}

function pullEvent(
  payload: Json,
  repository: Repository,
): GithubEvent | undefined {
  const pull = object(payload.pull_request);
  if (!pull) return undefined;
  const event = itemEvent(
    payload,
    "pull",
    pull,
    pullAt(repository, pull.number),
  );
  const base = object(pull.base);
  const ref = text(base?.ref, 255);
  const sha = commitSha(pull.merge_commit_sha);
  return payload.action === "closed" &&
    pull.merged === true &&
    ref &&
    sha &&
    stableId(object(base?.repo)?.id) === repository.repoId
    ? { ...event, baseMove: { ref, sha } }
    : event;
}

function pushEvent(
  payload: Json,
  repository: Repository,
): GithubEvent | undefined {
  const name = text(payload.ref, 266);
  const sha = commitSha(payload.after);
  const before = commitSha(payload.before);
  if (
    !name?.startsWith("refs/heads/") ||
    !sha ||
    !before ||
    sha === before ||
    name.length === 11 ||
    typeof payload.deleted !== "boolean"
  )
    return undefined;
  const ref = name.slice(11);
  return {
    target: {
      partition: repoPartition(repository.forgeId, repository.repoId),
      target: canonicalJson(["base", ref]),
    },
    occurrence: { source: "github", shape: "push", action: null, commit: sha },
    baseMove: { ref, sha },
    baseOnly: true,
  };
}

/** The issue whose blockers or parent changed. An event sent for the other end
 * of the relation names this issue's own repository separately. */
function relatedIssue(payload: Json, repository: Repository) {
  for (const name of ["blocked_issue", "sub_issue"] as const) {
    const issue = object(payload[name]);
    const home = object(payload[`${name}_repo`]);
    if (issue && (!home || stableId(home.id) === repository.repoId))
      return issue;
  }
  return undefined;
}

/** An issue event. A comment on a pull request arrives as one too, with a
 * `pull_request` member, and concerns the pull. */
function issueEvent(
  payload: Json,
  repository: Repository,
): GithubEvent | undefined {
  const issue = object(payload.issue) ?? relatedIssue(payload, repository);
  if (!issue) return undefined;
  return object(issue.pull_request)
    ? itemEvent(payload, "pull", issue, pullAt(repository, issue.number))
    : itemEvent(payload, "issue", issue, issueAt(repository, issue.number));
}

function checkEvent(
  payload: Json,
  repository: Repository,
): GithubEvent | undefined {
  for (const shape of ["check_run", "check_suite"] as const) {
    const check = object(payload[shape]);
    if (check)
      return {
        target: commitAt(repository, check.head_sha),
        occurrence: {
          source: "github",
          shape: shape.replace("_", "-"),
          action: payload.action,
          part: check.id,
          commit: check.head_sha,
          changedAt: check.completed_at ?? check.updated_at ?? check.started_at,
        },
      };
  }
  return undefined;
}

/** A commit status has no object of its own: its fields are the body's. */
function statusEvent(
  payload: Json,
  repository: Repository,
): GithubEvent | undefined {
  if (typeof payload.context !== "string" || payload.sha === undefined)
    return undefined;
  return {
    target: commitAt(repository, payload.sha),
    occurrence: {
      source: "github",
      shape: "status",
      action: payload.state,
      part: payload.id,
      commit: payload.sha,
      changedAt: payload.updated_at,
    },
  };
}

const EVENTS = [pullEvent, issueEvent, checkEvent, statusEvent, pushEvent];

export function mapGithubDelivery(
  payload: Json,
  context: GithubDeliveryContext,
): DeliveryMapping {
  const source = object(payload.repository);
  if (!source) return UNSCOPED;
  const repoId = stableId(source.id);
  const ownerId = stableId(object(source.owner)?.id);
  if (repoId === undefined || ownerId === undefined) return INVALID;
  const repository = { forgeId: context.forgeId, ownerId, repoId };
  const subject = { kind: "repository", ...repository } as const;
  for (const read of EVENTS) {
    const event = read(payload, repository);
    if (!event) continue;
    const { target, occurrence, baseMove, baseOnly } = event;
    if (!target) return INVALID;
    const identity = deliveryIdentity(target, occurrence, context.bodyDigest);
    return {
      kind: "tracked",
      items: [
        {
          subject,
          target,
          identity,
          ...(baseMove ? { baseMove } : {}),
          ...(baseOnly ? { baseOnly } : {}),
        },
      ],
    };
  }
  return { kind: "untracked", subject };
}
