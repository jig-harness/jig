// Scope: the exact workflow labels an issue may change when it parks or closes
// after merge. The publisher builds the move and the Hub reads the same policy
// from its own copy of the managed branch before admitting it.
import { isRecord } from "../../guards.ts";
import { attempt } from "../../outcome.ts";
import { gitHubModel } from "./model.ts";
import { parseGitHubSettings } from "./settings.ts";
import { trackerStateNames } from "../state-names.ts";

const MAX_EFFECT_LABEL = 64;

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
  if (
    removeLabels.length > MAX_EFFECT_LABEL ||
    [targetState, ...removeLabels].some(
      (name) => name.length === 0 || name.length > MAX_EFFECT_LABEL,
    )
  )
    return undefined;
  return { targetState, removeLabels };
}

/** Workflow state labels a GitHub close may remove: every state label of
 * `model` except `protectedLabels`, or `undefined` if any exceeds the effect limit. */
export function githubCloseLabels(
  model: Pick<ReturnType<typeof gitHubModel>, "stateLabels">,
  protectedLabels: readonly string[] = [],
): readonly string[] | undefined {
  const keep = new Set(protectedLabels.map((name) => name.toLowerCase()));
  const removeLabels = model.stateLabels.filter(
    (name) => !keep.has(name.toLowerCase()),
  );
  if (
    removeLabels.length > MAX_EFFECT_LABEL ||
    removeLabels.some(
      (name) => name.length === 0 || name.length > MAX_EFFECT_LABEL,
    )
  )
    return undefined;
  return removeLabels;
}

function githubModelFrom(
  config: unknown,
  code: string,
): ReturnType<typeof gitHubModel> | undefined {
  const root = config ?? {};
  if (!isRecord(root)) return undefined;
  const tracker = root.issue_tracker ?? {};
  if (!isRecord(tracker) || (tracker.adapter ?? "github") !== "github")
    return undefined;
  const parsed = attempt(code, "The GitHub workflow labels", () =>
    gitHubModel(
      trackerStateNames(tracker.states),
      parseGitHubSettings(tracker.github),
    ),
  );
  return parsed.ok ? parsed.value : undefined;
}

/** A missing configuration has the same defaults as the tracker adapter.
 * Invalid data authorizes no label writes. */
export function githubParkingFrom(config: unknown): GitHubParking | undefined {
  const model = githubModelFrom(config, "invalid-parking-policy");
  return model ? githubParking(model) : undefined;
}

/** A missing configuration has the same defaults as the tracker adapter.
 * Invalid data authorizes no label writes. */
export function githubCloseLabelsFrom(
  config: unknown,
  protectedLabels: readonly string[] = [],
): readonly string[] | undefined {
  const model = githubModelFrom(config, "invalid-close-policy");
  return model ? githubCloseLabels(model, protectedLabels) : undefined;
}
