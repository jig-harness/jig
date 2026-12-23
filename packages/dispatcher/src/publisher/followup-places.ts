// Scope: what the follow-up of one merge is prepared with: its tracker, and
// what the repository's branches say of the merge and of closing its issue.
import type { OpsCheck } from "../../../../plugin/shared/ops-check.ts";
import type { OpsQuestion } from "../host/ops-check.ts";
import { carryFollowup, FollowupChanged } from "./followup-carry.ts";
import { type Places, takenBy } from "./followup.ts";
import type { githubForge } from "./forge.ts";
import type { gitRepository } from "./git.ts";
import { followupTrackerFor } from "./linear-tracker.ts";
import { closingRules } from "./operator-steps.ts";
import { person, PublicationProblem } from "./problem.ts";
import type { Ended, Prepared, PreparedFollowup } from "./publications.ts";
import type { PublicationClaim } from "./proposal.ts";
import type { PublisherSettings, tokenUse } from "./settings.ts";
import type { Work } from "./work.ts";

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
): Places & Pick<ReturnType<typeof followupTrackerFor>, "token" | "label"> {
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
      const rules = closingRules(
        text,
        dest.issueWorkId !== undefined,
        askOpsCheck &&
          ((command, key) =>
            askOpsCheck({ repo, baseSha, command, key, leaseId, signal })),
        followup.pickupLabel,
      );
      if (!followup.clearStateLabels && "stateLabels" in rules)
        return { ...rules, stateLabels: [], baseSha };
      return { ...rules, baseSha };
    },
  };
}

/** A stale eligible-to-close proposal can be replaced only before its write
 * is sent. Give the replacement its own approval before acting on it. */
export async function carryPreparedFollowup(
  first: Prepared,
  actions: {
    approve: (prepared: Prepared) => Promise<unknown>;
    carry: (prepared: Prepared, followup: PreparedFollowup) => Promise<Ended>;
    reprepare: () => Promise<Prepared>;
  },
): Promise<Ended> {
  let current = first;
  for (let tries = 0; current.followup; tries += 1) {
    await actions.approve(current);
    try {
      return await actions.carry(current, current.followup);
    } catch (error) {
      if (!(error instanceof FollowupChanged)) throw error;
      if (tries >= 2) throw person("issue-changed", error.message);
      current = await actions.reprepare();
    }
  }
  throw new PublicationProblem(
    "failed",
    "The follow-up preparation is missing",
  );
}

export function carryFollowupOnBranch(
  work: Work,
  prepared: Prepared,
  followup: PreparedFollowup,
  options: Parameters<typeof followupPlaces>[3] & {
    readonly now: () => number;
  },
  branches: Parameters<typeof followupPlaces>[4],
): Promise<Ended> {
  const { claim } = work.request;
  const { baseBranch } = prepared;
  const place = followupPlaces(
    work.request,
    { ...claim.followup, prNumber: followup.prNumber },
    claim.baseBranch ?? baseBranch,
    options,
    branches,
  );
  return carryFollowup(work, followup, {
    ...place,
    isReverted: () => place.isReverted(baseBranch),
    now: options.now,
  });
}
