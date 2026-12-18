/**
 * The machine file's `progress_review:` section: whether the owner host runs
 * the progress review trial
 * ([design](../../../design/priorities-and-overview.md#progress-review-proposals-after-mechanical-facts)),
 * how often, and the host's review policy. Off unless the file says
 * `enabled: true`. The stage's deadline and its cap of starts in a rolling
 * hour are fixed (`progress-review.ts`), not settings.
 *
 * ```yaml
 * progress_review:
 *   enabled: false
 *   every: 6h
 *   policy:
 *     no_movement: 72h      # how long ready work may sit without a stage change
 *     epics_factor: 2       # recommend fewer epics in progress above factor x closed in 28 days
 *     epics_floor: 3        # and never below this many
 * ```
 */
import { isMapping } from "../../shared/config-layers.ts";
import { ok } from "../../shared/outcome.ts";
import { duration } from "../../shared/machine-file/duration.ts";
import {
  type Checked,
  count,
  flag,
  invalid,
  only,
} from "../../shared/machine-file/values.ts";

/** The host's review policy: the no-movement threshold and the epics-in-flight measure's numbers. */
export interface ReviewPolicy {
  /** How long work that could move may go without a stage change before a review says it did not move. */
  noMovementMs: number;
  /** In-progress epics above `epicsFactor` times the epics closed in the trailing 28 days are a recommendation. */
  epicsFactor: number;
  /** The epics-in-flight threshold is never below this. */
  epicsFloor: number;
}

export interface ProgressReviewSettings {
  enabled: boolean;
  /** How long after a review's start the next scheduled one is due. */
  everyMs: number;
  policy: ReviewPolicy;
}

export const DEFAULT_REVIEW_POLICY: ReviewPolicy = {
  noMovementMs: 72 * 3_600_000,
  epicsFactor: 2,
  epicsFloor: 3,
};

const DEFAULT_EVERY_MS = 6 * 3_600_000;

const DEFAULT_PROGRESS_REVIEW: ProgressReviewSettings = {
  enabled: false,
  everyMs: DEFAULT_EVERY_MS,
  policy: DEFAULT_REVIEW_POLICY,
};

export function progressReviewSettings(
  value: unknown,
): Checked<ProgressReviewSettings> {
  if (value === undefined || value === null) return ok(DEFAULT_PROGRESS_REVIEW);
  if (!isMapping(value)) return invalid("progress_review must be a mapping");
  const known = only(value, ["enabled", "every", "policy"], "progress_review");
  if (!known.ok) return known;
  const enabled = flag(value.enabled, "progress_review.enabled", false);
  if (!enabled.ok) return enabled;
  const every = optionalDuration(
    value.every,
    "progress_review.every",
    DEFAULT_EVERY_MS,
  );
  if (!every.ok) return every;
  const policy = reviewPolicy(value.policy);
  if (!policy.ok) return policy;
  return ok({
    enabled: enabled.value,
    everyMs: every.value,
    policy: policy.value,
  });
}

function reviewPolicy(value: unknown): Checked<ReviewPolicy> {
  if (value === undefined || value === null) return ok(DEFAULT_REVIEW_POLICY);
  if (!isMapping(value))
    return invalid("progress_review.policy must be a mapping");
  const known = only(
    value,
    ["no_movement", "epics_factor", "epics_floor"],
    "progress_review.policy",
  );
  if (!known.ok) return known;
  const noMovement = optionalDuration(
    value.no_movement,
    "progress_review.policy.no_movement",
    DEFAULT_REVIEW_POLICY.noMovementMs,
  );
  if (!noMovement.ok) return noMovement;
  const factor = count(
    value.epics_factor,
    "progress_review.policy.epics_factor",
    DEFAULT_REVIEW_POLICY.epicsFactor,
  );
  if (!factor.ok) return factor;
  const floor = count(
    value.epics_floor,
    "progress_review.policy.epics_floor",
    DEFAULT_REVIEW_POLICY.epicsFloor,
  );
  if (!floor.ok) return floor;
  return ok({
    noMovementMs: noMovement.value,
    epicsFactor: factor.value,
    epicsFloor: floor.value,
  });
}

function optionalDuration(
  value: unknown,
  where: string,
  fallback: number,
): Checked<number> {
  return value === undefined || value === null
    ? ok(fallback)
    : duration(value, where);
}
