// Scope: what a claim asks about a repository: whether an issue is an epic to
// it, and which values it lists. Both come from the configuration that the Hub
// last read whole on that repository's managed base. It reads nothing itself,
// so a claim never waits for it.
import { isEpic } from "../../../../plugin/shared/tracker-labels.ts";
import type { ClaimRules } from "../storage/claim-item.ts";
import type { IssueSource } from "./issue-offers.ts";

export function claimRulesFor(
  source:
    | {
        readonly repositories: IssueSource["repositories"];
        readonly reader: Pick<IssueSource["reader"], "knownPolicy">;
      }
    | undefined,
): ClaimRules {
  const policyOf = (repositoryId: string) => {
    const repository = source?.repositories.find(
      (each) => each.repositoryId === repositoryId,
    );
    return repository && source?.reader.knownPolicy?.(repository);
  };
  return {
    isEpic(repositoryId, { labels, nativeType }) {
      const marks = policyOf(repositoryId)?.pickupMarks;
      if (!marks) return undefined;
      if (isEpic({ labels, nativeType: nativeType ?? null }, marks))
        return true;
      // A type that nobody read may be one of those that make an epic.
      return nativeType === undefined && marks.epicTypes.length > 0
        ? undefined
        : false;
    },
    listedValues: (repositoryId) => policyOf(repositoryId)?.listed,
  };
}

/** What the repositories of a tracker list, by the reader of their forge. */
export const listedValuesBy = (
  github: Pick<IssueSource, "repositories"> | undefined,
  reader: IssueSource["reader"] | undefined,
): ClaimRules["listedValues"] =>
  claimRulesFor(
    github && reader && { repositories: github.repositories, reader },
  ).listedValues;
