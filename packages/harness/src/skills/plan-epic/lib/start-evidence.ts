/**
 * Whether a child has started, beyond its tracker state: a live claim on it,
 * or a pull request linked to it. A move never takes a child that has
 * started (ADR-0031), so apply asks this before it writes anything for the
 * move, and an answer it cannot read refuses the move.
 */

import {
  consumerRoot,
  readConfig,
} from "../../../../../../plugin/shared/consumer.ts";
import { baseBranch } from "../../../../../../plugin/shared/drive/overlay.ts";
import { prPolicy } from "../../../../../../plugin/shared/drive/pr-policy.ts";
import {
  isTerminalClaimOutcome,
  readClaimMarker,
  readClaimOutcome,
} from "../../../shared/pickup/claim-marker.ts";
import { UNKNOWN_ASSOCIATION } from "../../../../../../plugin/shared/tracker/comment-port.ts";
import { readLinkedPr } from "../../../shared/pickup/linked-pr.ts";
import { trackerConfigFrom } from "../../../../../../plugin/shared/tracker/config.ts";
import {
  homeRepo,
  remoteUrl,
  repoFromRemote,
  slug,
} from "../../../../../../plugin/shared/tracker/github/refs.ts";
import { openTracker } from "../../../shared/tracker/index.ts";
import { issueKeysOrNull } from "../../../../../../plugin/shared/tracker/keys.ts";
import type {
  IssueComment,
  Tracker,
} from "../../../../../../plugin/shared/tracker/port.ts";
import { trustedComment } from "./move-record.ts";
import { forgeReads } from "../../../shared/pickup/forge-reads.ts";

/**
 * Why a child counts as started, or why that cannot be told; `null` when
 * nothing shows it has started. Any text refuses the move.
 */
export type StartEvidence = (key: string) => Promise<string | null>;

/** What the comments say about a claim marker on the child. */
export type ClaimStatus = "none" | "live" | "indeterminate";

function unverifiedComment(c: IssueComment): boolean {
  return (
    c.self !== true &&
    (c.authorAssociation === undefined ||
      c.authorAssociation === "" ||
      c.authorAssociation === UNKNOWN_ASSOCIATION)
  );
}

/** The attempts a trusted comment recorded a terminal claim outcome for. */
function endedAttempts(comments: readonly IssueComment[]): Set<string> {
  const ended = new Set<string>();
  for (const c of comments) {
    // Only the planner's credential or a trusted author can end a claim; a
    // marker-shaped outcome from anyone else must not free a live one.
    if (!trustedComment(c)) continue;
    const outcome = readClaimOutcome(c.body);
    if (outcome !== null && isTerminalClaimOutcome(outcome.outcome))
      ended.add(outcome.attempt);
  }
  return ended;
}

/**
 * Whether the comments hold a claim marker no terminal outcome (`released` or
 * `unresolved`, matching `claim-token.ts`) ended. Both a claim and the outcome
 * that ends it count only from the planner's credential or a trusted author.
 * A verified non-writer's comment is ignored, while an unended claim-shaped
 * comment whose authorship cannot be verified yields `indeterminate` so the
 * planner does not proceed as though no claim exists.
 */
export function claimStatus(comments: readonly IssueComment[]): ClaimStatus {
  const ended = endedAttempts(comments);
  let sawIndeterminate = false;
  for (const c of comments) {
    const marker = readClaimMarker(c.body);
    if (marker === null || ended.has(marker.attempt ?? "")) continue;
    if (trustedComment(c)) return "live";
    if (unverifiedComment(c)) sawIndeterminate = true;
  }
  return sawIndeterminate ? "indeterminate" : "none";
}

/** Whether a verified live claim marker holds the child. */
export function liveClaim(comments: readonly IssueComment[]): boolean {
  return claimStatus(comments) === "live";
}

/** The reading of the item's pull requests as a reason, or `null` when none is open or merged. */
async function linkedPullRequest(
  tracker: Tracker,
  key: string,
): Promise<string | null> {
  const root = consumerRoot();
  const url = remoteUrl(root);
  const repo = url === null ? null : repoFromRemote(url);
  if (repo === null)
    return `its pull requests cannot be read: the git remote (${url ?? "none"}) is not a github.com repository`;
  const trunk = await baseBranch(root);
  if (trunk === null)
    return "its pull requests cannot be read: the integration branch is unknown";
  const keys = issueKeysOrNull();
  if (keys === null)
    return "its pull requests cannot be read: the tracker configuration cannot be read";
  const config = trackerConfigFrom(readConfig());
  const found = await readLinkedPr(key, {
    reads: forgeReads(tracker, root, slug(repo)),
    repository: slug(repo),
    keySource: keys.source,
    trunk,
    trackerRepository:
      config.adapter === "github"
        ? slug(homeRepo(config.github.repository, () => url))
        : undefined,
    bodyLinkRequired: prPolicy().issueLink !== "none",
  });
  return found.pullRequest === "none" ? null : found.reason;
}

/** The check the planner runs: the claim markers on the item, then its linked pull requests. */
export function defaultStartEvidence(
  open: () => Tracker = openTracker,
): StartEvidence {
  return async (key) => {
    const tracker = open();
    const status = claimStatus(await tracker.listComments(key));
    if (status === "live") return "a live claim marker is on it";
    if (status === "indeterminate")
      return "a claim marker is on it whose author cannot be verified";
    return linkedPullRequest(tracker, key);
  };
}
