// Scope: the title and the text of a pickup's draft beyond what its agent
// wrote: the key of a Linear or Jira issue, and the line that says the issue's
// description changed after the claim.
import { attemptBranch, issueOfBranch } from "@jig/protocol/attempt-branch";
import { issueSourceKind } from "@jig/protocol/source-kind";
import { snapshotBody } from "../host/issue.ts";
import { githubApi } from "./forge.ts";
import { jiraRouteOf } from "../host/jira-claim.ts";
import { withIssueKey } from "./linear.ts";
import { linearPickupIssue } from "./linear-tracker.ts";
import { jiraClient } from "./jira.ts";
import { Unanswered } from "./problem.ts";
import type { PublicationClaim } from "./proposal.ts";
import { type PublisherSettings, tokenUse } from "./settings.ts";

const DESCRIPTION_CHANGED =
  "> The issue's description changed after this attempt claimed it.";

/** The description that GitHub shows now, or undefined when it shows none. The
 * Hub decides about an issue that is gone, so that keeps no draft waiting. */
async function githubDescription(
  settings: PublisherSettings,
  { workId, attempt, repo }: PublicationClaim,
  signal: AbortSignal,
): Promise<string | undefined> {
  const number = issueOfBranch(attemptBranch(workId, attempt));
  if (!number) return undefined;
  const { status, body } = await githubApi(
    settings.forge.api,
    repo,
    tokenUse.for(settings, repo),
  ).ask(`/issues/${number}`, undefined, "GET", signal);
  if (status === 401 || status === 408 || status === 429 || status >= 500)
    throw new Unanswered(`GitHub answered ${status}`);
  const shown = (body as { readonly body?: unknown } | undefined)?.body;
  if (shown === null) return "";
  return typeof shown === "string" ? snapshotBody(shown) : undefined;
}

/** The same for an issue of Jira's as `linearPickupIssue` gives it. */
async function jiraPickupIssue(
  settings: PublisherSettings,
  { workId, repo }: PublicationClaim,
  title: string,
  signal: AbortSignal,
) {
  const { siteId, site, projectId, itemId } = jiraRouteOf(
    settings,
    workId,
    repo,
  );
  const client = jiraClient(site, tokenUse.ofJira(settings, siteId));
  const { key, description } = await client.readText(
    projectId,
    itemId,
    { most: 0 },
    signal,
  );
  return {
    title: withIssueKey(title, key),
    description: snapshotBody(description),
  };
}

/** The title and text of the draft. `description` is what the issue said at the
 * claim. A person decides what a later one means for the change, so the draft
 * says only that there is one. */
export async function pickupText(
  settings: PublisherSettings,
  {
    claim,
    description,
    signal,
  }: {
    readonly claim: PublicationClaim;
    readonly description?: string;
    readonly signal: AbortSignal;
  },
  draft: { readonly title: string; readonly body: string },
): Promise<{ readonly title: string; readonly body: string }> {
  const { workId, repo } = claim;
  const read =
    issueSourceKind(workId) === "jira"
      ? await jiraPickupIssue(settings, claim, draft.title, signal)
      : await linearPickupIssue(settings, workId, repo, draft.title);
  const title = read?.title ?? draft.title;
  if (description === undefined) return { title, body: draft.body };
  const now = read
    ? read.description
    : await githubDescription(settings, claim, signal);
  return {
    title,
    body:
      now === undefined || now === description
        ? draft.body
        : `${DESCRIPTION_CHANGED}\n\n${draft.body}`,
  };
}
