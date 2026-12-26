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
import {
  type IssueSites,
  linkTo,
  mergeTargetOf,
  pullState,
} from "./merge-facts.ts";

const MAX_LINKS = 64;

type NameOf = (item: SourceItemView) => string | undefined;

/** An issue by its tracker, or undefined when the tracker gave it no key. */
function issueRefOf(item: SourceItemView): IssueDependencyRef | undefined {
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

/** An item this one is linked to, and who says so. */
interface Peer {
  readonly peer: SourceItemView;
  readonly linkSource: LinkedPullSummary["linkSource"];
}

const sourceOf = ({ producers }: LinkedItem) =>
  producers.some(({ factFamily }) => factFamily === "closing-references")
    ? "pr-body"
    : "tracker";

const titled = ({ title }: SourceItemView) => (title === null ? {} : { title });

function linkedIssue(
  { peer, linkSource }: Peer,
  nameOf: NameOf,
  sites: IssueSites | undefined,
): LinkedIssueSummary | undefined {
  const ref = issueRefOf(peer);
  const repoId = nameOf(peer);
  if (!ref || !repoId) return undefined;
  return {
    ...ref,
    ...titled(peer),
    ...linkTo(workIdOf(peer) ?? "", repoId, peer, sites),
    ...(peer.workflow === null
      ? {}
      : {
          workflowState: peer.workflow as NonNullable<
            LinkedIssueSummary["workflowState"]
          >,
        }),
    ...(peer.closedAtMs === null ? {} : { closedAtMs: peer.closedAtMs }),
    linkSource,
  };
}

function linkedPull(
  { peer, linkSource }: Peer,
  nameOf: NameOf,
): LinkedPullSummary | undefined {
  const repoId = nameOf(peer);
  const target = repoId && mergeTargetOf(peer, repoId, peer.evidenceRevision);
  if (!target) return undefined;
  const { mergeableState, ciStatus, isDraft, author } = peer;
  return {
    ...target,
    ...titled(peer),
    ...linkTo(workIdOf(peer) ?? "", repoId, peer),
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
    linkSource,
  };
}

/** Whether the reader of a row may know that this host worked in this
 * repository. */
export type SeesHost = (repoId: string, hostId: string) => boolean;

/** One link to each peer, however many relations or producers state it. Who may
 * see the host learns that an attempt opened the pull request, also when the
 * source states the link too. A host may name only the repository that the peer
 * is in. An owner stated the link of a pull request that was handed over. */
function peersOf(
  { links, published }: LinkedItems,
  kind: SourceItemView["kind"],
  seesHost: SeesHost,
  nameOf: NameOf,
) {
  const peers = new Map<string, Peer>();
  const add = (found: Peer) => {
    const { partition, item } = found.peer;
    if (found.peer.kind === kind) peers.set(`${partition} ${item}`, found);
  };
  for (const link of links)
    if (link.relation !== "blocked-by")
      add({ peer: link.peer, linkSource: sourceOf(link) });
  for (const { peer, hostId, repoId } of published)
    if (hostId === undefined) add({ peer, linkSource: "manual" });
    else if (seesHost(repoId, hostId) && nameOf(peer) === repoId)
      add({ peer, linkSource: "dispatcher" });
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
  if (families.blockedBy?.coverage !== "complete") return {};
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

/** A merged or closed pull request. An open or draft one says that work on
 * the issue has begun, so a row that cannot carry every link keeps those. */
const ended = ({ state }: LinkedPullSummary) =>
  state === "merged" || state === "closed";

export function linkFacts(
  item: SourceItemView,
  linked: LinkedItems,
  nameOf: NameOf,
  seesHost: SeesHost,
  sites?: IssueSites,
): Partial<ViewerRowUpdate> {
  const issues = peersOf(linked, "issue", seesHost, nameOf)
    .map((link) => linkedIssue(link, nameOf, sites))
    .filter((link) => link !== undefined)
    .slice(0, MAX_LINKS);
  const pulls = peersOf(linked, "pull", seesHost, nameOf)
    .map((link) => linkedPull(link, nameOf))
    .filter((link) => link !== undefined)
    .sort((a, b) => Number(ended(a)) - Number(ended(b)))
    .slice(0, MAX_LINKS);
  const issueRef = issueRefOf(item);
  return {
    ...(issueRef ? { issueRef } : {}),
    ...(item.kind === "issue" ? blockedBy(item, linked) : {}),
    ...(issues.length ? { linkedIssues: issues } : {}),
    ...(pulls.length ? { linkedPulls: pulls } : {}),
  };
}
