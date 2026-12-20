// Scope: the items a row of work is linked to. A peer outside the viewer's
// repositories is left out without a trace, and so is one that lacks a fact
// the contract requires of it.
import type {
  IssueDependencyRef,
  LinkedIssueSummary,
  LinkedPullSummary,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import {
  type LinkedItem,
  type LinkedItems,
  type SourceItemView,
  workIdOf,
} from "../../storage/index.ts";
import { linkTo, mergeTargetOf, pullState } from "./merge-facts.ts";

const MAX_LINKS = 64;

type NameOf = (item: SourceItemView) => string | undefined;

/** An issue by its tracker, or undefined when the tracker gave it no key. */
export function issueRefOf(
  item: SourceItemView,
): IssueDependencyRef | undefined {
  const [kind, trackerInstanceId, namespace, issueId] = (
    workIdOf(item) ?? ""
  ).split(":");
  const { issueKey } = item;
  return kind === "issue" &&
    trackerInstanceId &&
    namespace &&
    issueId &&
    issueKey
    ? { trackerInstanceId, namespace, issueId, issueKey }
    : undefined;
}

const sourceOf = ({ producers }: LinkedItem) =>
  producers.some(({ factFamily }) => factFamily === "closing-references")
    ? "pr-body"
    : "tracker";

const titled = ({ title }: SourceItemView) => (title === null ? {} : { title });

function linkedIssue(
  link: LinkedItem,
  nameOf: NameOf,
): LinkedIssueSummary | undefined {
  const { peer } = link;
  const ref = issueRefOf(peer);
  const repoId = nameOf(peer);
  if (!ref || !repoId) return undefined;
  return {
    ...ref,
    ...titled(peer),
    ...linkTo(workIdOf(peer) ?? "", repoId),
    ...(peer.workflow === null
      ? {}
      : {
          workflowState: peer.workflow as NonNullable<
            LinkedIssueSummary["workflowState"]
          >,
        }),
    ...(peer.closedAtMs === null ? {} : { closedAtMs: peer.closedAtMs }),
    linkSource: sourceOf(link),
  };
}

function linkedPull(
  link: LinkedItem,
  nameOf: NameOf,
): LinkedPullSummary | undefined {
  const { peer } = link;
  const repoId = nameOf(peer);
  const target = repoId && mergeTargetOf(peer, repoId, peer.evidenceRevision);
  if (!target) return undefined;
  const { mergeableState, ciStatus, isDraft, author } = peer;
  return {
    ...target,
    ...titled(peer),
    ...linkTo(workIdOf(peer) ?? "", repoId),
    state: pullState(peer),
    ...(isDraft === null ? {} : { isDraft }),
    ...(author === null ? {} : { author }),
    ...(mergeableState === null
      ? {}
      : {
          mergeableState: mergeableState as NonNullable<
            LinkedPullSummary["mergeableState"]
          >,
        }),
    ...(ciStatus === null
      ? {}
      : { ciStatus: ciStatus as NonNullable<LinkedPullSummary["ciStatus"]> }),
    linkSource: sourceOf(link),
  };
}

/** One link to each peer, however many relations or producers state it. */
function peersOf(links: readonly LinkedItem[], kind: SourceItemView["kind"]) {
  const peers = new Map<string, LinkedItem>();
  for (const link of links)
    if (link.relation !== "blocked-by" && link.peer.kind === kind)
      peers.set(`${link.peer.partition} ${link.peer.item}`, link);
  return [...peers.values()];
}

/** What blocks an issue. A list this reader cannot see in full is left out,
 * because a shorter one would say that the rest does not exist. */
function blockedBy(
  { presence, families }: SourceItemView,
  { links, unseenBlocker }: LinkedItems,
): Pick<ViewerRowUpdate, "blockedBy"> {
  const stated = presence.blockedBy;
  if (stated === undefined || stated === "absent" || unseenBlocker) return {};
  if (families.blockedBy?.coverage === "unknown") return {};
  const blockers = links
    .filter(
      ({ relation, direction }) =>
        relation === "blocked-by" && direction !== "incoming",
    )
    .map(({ peer }) => issueRefOf(peer));
  return blockers.length <= MAX_LINKS && blockers.every((ref) => ref)
    ? { blockedBy: blockers.filter((ref) => ref !== undefined) }
    : {};
}

export function linkFacts(
  item: SourceItemView,
  linked: LinkedItems,
  nameOf: NameOf,
): Partial<ViewerRowUpdate> {
  const issues = peersOf(linked.links, "issue")
    .map((link) => linkedIssue(link, nameOf))
    .filter((link) => link !== undefined)
    .slice(0, MAX_LINKS);
  const pulls = peersOf(linked.links, "pull")
    .map((link) => linkedPull(link, nameOf))
    .filter((link) => link !== undefined)
    .slice(0, MAX_LINKS);
  const issueRef = issueRefOf(item);
  return {
    ...(issueRef ? { issueRef } : {}),
    ...(item.kind === "issue" ? blockedBy(item, linked) : {}),
    ...(issues.length ? { linkedIssues: issues } : {}),
    ...(pulls.length ? { linkedPulls: pulls } : {}),
  };
}
