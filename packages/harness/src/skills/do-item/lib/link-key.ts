import {
  issueLinkLine,
  type IssueLink,
} from "../../../../../../plugin/shared/drive/pr-templates.ts";
import {
  type MergedIssue,
  owedStep,
} from "../../../../../../plugin/shared/operator-steps.ts";
import { opsCheckFrom } from "../../../../../../plugin/shared/ops-check.ts";
import { readConfig } from "../../../../../../plugin/shared/consumer.ts";
import { linkLineKey } from "../../../shared/pickup/linked-pr.ts";
import { trackerConfigFrom } from "../../../../../../plugin/shared/tracker/config.ts";
import {
  homeRepo,
  remoteUrl,
  repoFromRemote,
  slug,
} from "../../../../../../plugin/shared/tracker/github/refs.ts";

/**
 * The issue as the link line names it: qualified when the tracker is another
 * repository. A tracker repository the configuration names stays qualified
 * even when the code repository cannot be read, since a bare number would
 * then name the code repository's own issue.
 */
function linkKeyFor(root: string, issue: string): string {
  try {
    const config = trackerConfigFrom(readConfig());
    if (config.adapter !== "github") return issue;
    const url = remoteUrl(root);
    const repo = url === null ? null : repoFromRemote(url);
    if (repo === null)
      return config.github.repository === null
        ? issue
        : linkLineKey(
            issue,
            slug(homeRepo(config.github.repository, () => url)),
            "",
          );
    const tracker = slug(homeRepo(config.github.repository, () => url));
    return linkLineKey(issue, tracker, slug(repo));
  } catch {
    return issue;
  }
}

/** GitHub can close the linked issue at merge, before follow-up runs. */
export function plannedIssueLink(
  root: string,
  issue: string,
  link: IssueLink,
  snapshot: MergedIssue | null,
) {
  const key = linkKeyFor(root, issue);
  if (link !== "closes") return issueLinkLine(link, key);
  const config = readConfig();
  const tracker = trackerConfigFrom(config);
  if (tracker.adapter !== "github") return issueLinkLine(link, key);
  const check = opsCheckFrom(config.plan_epic);
  const mayClose =
    check.ok &&
    check.value === null &&
    snapshot !== null &&
    !owedStep(snapshot, tracker.labels.manualOps);
  return issueLinkLine(mayClose ? link : "refs", key);
}
