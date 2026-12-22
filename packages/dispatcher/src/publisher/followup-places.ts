// Scope: what the follow-up of one merge is prepared with: its tracker, and
// what the repository's branches say of the merge and of closing its issue.
import type { OpsCheck } from "../../../../plugin/shared/ops-check.ts";
import type { OpsQuestion } from "../host/ops-check.ts";
import { type Places, takenBy } from "./followup.ts";
import type { githubForge } from "./forge.ts";
import type { gitRepository } from "./git.ts";
import { followupTrackerFor } from "./linear-tracker.ts";
import { closingRules } from "./operator-steps.ts";
import type { PublicationClaim } from "./proposal.ts";
import type { PublisherSettings, tokenUse } from "./settings.ts";

/** Runs a repository's ops check on this host. */
export type AskOpsCheck = (question: OpsQuestion) => Promise<OpsCheck>;

export function followupPlaces(
  { claim, signal }: { claim: PublicationClaim; signal: AbortSignal },
  followup: NonNullable<PublicationClaim["followup"]>,
  managedBase: string,
  options: {
    readonly directory: string;
    readonly settings: PublisherSettings;
    readonly askOpsCheck?: AskOpsCheck;
  },
  {
    forge,
    token,
    onBranch,
  }: {
    readonly forge: ReturnType<typeof githubForge>;
    readonly token: ReturnType<typeof tokenUse.of>;
    /** Fetch a branch and read from it. */
    readonly onBranch: <T>(
      branch: string,
      read: (git: ReturnType<typeof gitRepository>) => Promise<T>,
    ) => Promise<T>;
  },
): Places {
  const { repo, baseSha: mergeSha, leaseId } = claim;
  const { directory, settings, askOpsCheck } = options;
  const dest = followupTrackerFor(settings, repo, followup, token);
  return {
    ...dest,
    directory,
    origin: settings.forge.git,
    managedBase,
    isTaken: takenBy(forge, followup),
    isReverted: (mergedInto) =>
      onBranch(mergedInto, (git) =>
        git.isReverted(mergeSha, followup.prNumber),
      ),
    async rules() {
      const { sha: baseSha, text } = await onBranch(managedBase, (git) =>
        git.baseConfiguration(),
      );
      return closingRules(
        text,
        dest.issueWorkId !== undefined,
        askOpsCheck &&
          ((command, key) =>
            askOpsCheck({ repo, baseSha, command, key, leaseId, signal })),
      );
    },
  };
}
