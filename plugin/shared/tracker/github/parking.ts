// Scope: the exact workflow labels an issue may change when it parks after
// merge. The publisher builds the move and the Hub reads the same policy from
// its own copy of the managed branch before admitting it.
import { isRecord } from "../../guards.ts";
import { attempt } from "../../outcome.ts";
import { gitHubModel } from "./model.ts";
import { parseGitHubSettings } from "./settings.ts";
import { trackerStateNames } from "../state-names.ts";

export interface GitHubParking {
  readonly targetState: string;
  readonly removeLabels: readonly string[];
}

export function githubParking(
  model: Pick<ReturnType<typeof gitHubModel>, "stateLabel" | "stateLabels">,
): GitHubParking | undefined {
  const targetState = model.stateLabel("ops_pending");
  if (targetState === null) return undefined;
  const removeLabels = model.stateLabels.filter(
    (name) => name.toLowerCase() !== targetState.toLowerCase(),
  );
  if ([targetState, ...removeLabels].some((name) => name.length > 64))
    return undefined;
  return { targetState, removeLabels };
}

/** A missing configuration has the same defaults as the tracker adapter.
 * Invalid data authorizes no label writes. */
export function githubParkingFrom(config: unknown): GitHubParking | undefined {
  const root = config ?? {};
  if (!isRecord(root)) return undefined;
  const tracker = root.issue_tracker ?? {};
  if (!isRecord(tracker) || (tracker.adapter ?? "github") !== "github")
    return undefined;
  const parsed = attempt(
    "invalid-parking-policy",
    "The GitHub workflow labels",
    () =>
      githubParking(
        gitHubModel(
          trackerStateNames(tracker.states),
          parseGitHubSettings(tracker.github),
        ),
      ),
  );
  return parsed.ok ? parsed.value : undefined;
}
