// Scope: turn one Linear issue into the observation and links the contract can
// carry. A value the source did not state, or that does not fit, is left out.
import { object } from "../server/wire.ts";
import { repoPartition } from "../storage/records.ts";
import type { LinkAssertion, SourceItemRef } from "../storage/source-model.ts";
import type { GithubRepository } from "./github-reader.ts";
import { isTracker } from "./github-facts.ts";
import { members, named, wholeList } from "./graphql.ts";
import type { TargetAnswer } from "./read.ts";
import { pullTarget } from "./targets.ts";
import {
  count,
  instantMs,
  itemNumber,
  type Json,
  stableId,
  stated,
  text,
} from "./values.ts";

/** The forge whose pull requests an issue may link to. An attachment holds
 * only a web address, so its repository needs a stable ID from here. */
export interface LinkedForge {
  readonly forgeId: string;
  /** For example `https://forge.example`. */
  readonly webOrigin: string;
  readonly repositories: readonly GithubRepository[];
}

export interface LinearContext {
  readonly organizationId: string;
  readonly teamId: string;
  readonly observedAtMs: number;
  readonly forge?: LinkedForge;
  readonly repositoryId?: string;
}

type Found = Extract<TargetAnswer, { readonly kind: "found" }>;
const MAX_MEMBERS = 64;

export const LINEAR_WORKFLOW = {
  triage: "backlogged",
  backlog: "backlogged",
  unstarted: "queued",
  started: "in-progress",
  completed: "done",
  canceled: "cancelled",
  duplicate: "cancelled",
} as const;

const WORKFLOW = LINEAR_WORKFLOW;

/** The part of a connection whose nodes pass `keep`. A hidden node stays in,
 * because it may be one of them. */
function only(connection: unknown, keep: (node: Json) => boolean) {
  const list = object(connection);
  if (!list || !Array.isArray(list.nodes)) return undefined;
  const nodes = list.nodes.filter((node) => {
    const fields = object(node);
    return !fields || keep(fields);
  });
  return { ...list, nodes };
}

export function linearBlockers(issue: Json, organizationId: string) {
  return members(
    only(issue.inverseRelations, ({ type }) => type === "blocks"),
    (relation) => {
      const blocking = object(relation.issue);
      const namespace = stableId(object(blocking?.team)?.id);
      const issueId = stableId(blocking?.id);
      const issueKey = stableId(blocking?.identifier);
      return namespace && issueId && issueKey
        ? { trackerInstanceId: organizationId, namespace, issueId, issueKey }
        : undefined;
    },
    MAX_MEMBERS,
  );
}

/** The pull request a web address names, if it is one of this forge's. */
function pullAddress(url: unknown, webOrigin: string) {
  const address = typeof url === "string" ? URL.parse(url) : null;
  const path = /^\/([^/]+\/[^/]+)\/pull\/(\d{1,8})(?:\/|$)/.exec(
    address?.origin === webOrigin ? address.pathname : "",
  );
  const prNumber = itemNumber(Number(path?.[2]));
  return path?.[1] && prNumber
    ? { repo: path[1].toLowerCase(), prNumber }
    : undefined;
}

interface PullLinks {
  readonly links: readonly LinkAssertion[];
  readonly complete: boolean;
}

/**
 * The pulls an issue links to. The assertion is the producer's whole set, so it
 * is made only when every linked pull can be named. A list that was cut, or a
 * pull of a repository without a known stable ID, makes the read partial.
 */
function pullLinks(issue: Json, context: LinearContext): PullLinks {
  const { forge, organizationId, teamId } = context;
  // Without a forge to resolve them, links are not this reader's to state.
  if (!forge) return { links: [], complete: true };
  const { forgeId, webOrigin, repositories } = forge;
  const addresses = members(
    only(
      issue.attachments,
      ({ url }) => pullAddress(url, webOrigin) !== undefined,
    ),
    ({ url }) => pullAddress(url, webOrigin),
    MAX_MEMBERS,
  );
  if (!addresses.complete) return { links: [], complete: false };
  const known = new Map(
    repositories.map(({ owner, name, repositoryId }) => [
      `${owner}/${name}`.toLowerCase(),
      repositoryId,
    ]),
  );
  const peers = new Map<string, SourceItemRef>();
  for (const { repo, prNumber } of addresses.values) {
    const repositoryId = known.get(repo);
    if (repositoryId === undefined) return { links: [], complete: false };
    const partition = repoPartition(forgeId, repositoryId);
    peers.set(`${partition} ${prNumber}`, {
      partition,
      item: pullTarget(prNumber),
    });
  }
  const links = [
    {
      producer: organizationId,
      scope: teamId,
      factFamily: "attachments",
      relation: "links",
      peers: [...peers.values()],
    } as const,
  ];
  return { links, complete: true };
}

/** The state, where it sits in the workflow and when it closed. An open issue
 * is confirmed not closed. A state of an unknown type says neither. */
function progress(issue: Json) {
  const state = object(issue.state);
  const workflowState = named(WORKFLOW, state?.type);
  const closed = workflowState === "done" || workflowState === "cancelled";
  return {
    state: state?.name,
    ...stated("workflowState", workflowState),
    ...stated(
      "closedAtMs",
      closed
        ? instantMs(issue.completedAt ?? issue.canceledAt)
        : workflowState && null,
    ),
  };
}

/** `null` from the source is a confirmed "none", unlike a missing value. */
function nullable<Value>(value: unknown, read: (value: Json) => Value) {
  return value === null ? null : read(object(value) ?? {});
}

/** Linear ranks from 1 (urgent) to 4 (low) and writes "No priority" as 0: a
 * confirmed "none", not a rank ahead of urgent. */
function priority(value: unknown) {
  const rank = count(value, 4);
  return rank === 0 ? null : rank;
}

function attribution(creator: unknown) {
  const externalActorId = stableId(object(creator)?.id);
  return externalActorId === undefined
    ? undefined
    : ({
        sourceSystem: "linear",
        externalActorId,
        principalId: null,
      } as const);
}

/** The labels of one Linear issue, if the answer holds them all. */
export const linearLabels = (issue: Json) =>
  wholeList(members(issue.labels, ({ name }) => text(name, 64), MAX_MEMBERS));

export const linearParent = (issue: Json) =>
  nullable(issue.parent, ({ id }) => stableId(id));

export function linearFacts(
  issue: Json,
  context: LinearContext,
): Found | undefined {
  const { organizationId, teamId, observedAtMs, repositoryId } = context;
  const labels = members(
    issue.labels,
    ({ name }) => text(name, 64),
    MAX_MEMBERS,
  );
  const blockedBy = linearBlockers(issue, organizationId);
  const pulls = pullLinks(issue, context);
  const sourceUpdatedAtMs = instantMs(issue.updatedAt);
  const observation = {
    sourceInstanceId: organizationId,
    namespace: teamId,
    itemId: issue.id,
    observedAtMs,
    ...progress(issue),
    ...stated("issueKey", stableId(issue.identifier)),
    ...stated("title", text(issue.title, 256)),
    ...stated("url", text(issue.url, 512)),
    ...stated("priority", priority(issue.priority)),
    ...stated(
      "assignee",
      nullable(issue.assignee, ({ displayName }) => text(displayName, 256)),
    ),
    ...stated(
      "assigneeId",
      nullable(issue.assignee, ({ id }) => stableId(id)),
    ),
    ...stated("parentIssueId", linearParent(issue)),
    ...stated("issueLabels", wholeList(labels)),
    ...stated("blockedBy", wholeList(blockedBy)),
    ...stated("actorAttribution", attribution(issue.creator)),
  };
  if (sourceUpdatedAtMs === undefined || !isTracker(observation))
    return undefined;
  const whole = labels.complete && blockedBy.complete && pulls.complete;
  return {
    kind: "found",
    sourceUpdatedAtMs,
    coverage: whole ? "complete" : "partial",
    reads: [
      {
        kind: "tracker",
        observation,
        ...(repositoryId === undefined
          ? {}
          : { verifiedRepositoryId: repositoryId }),
      },
    ],
    links: pulls.links,
    // Linear has no issue types.
    issueType: null,
  };
}
