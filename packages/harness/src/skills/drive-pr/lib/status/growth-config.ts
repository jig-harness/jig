/**
 * The configuration the growth advisory reads: `drive.growth_rounds`,
 * `drive.growth_ratio` and `drive.growth_floor_lines` for the signal, and
 * `pull_requests.size_budget` for the each-round size-budget recheck.
 *
 * A driver pass reads the base branch's snapshot, never the pull request's
 * own checkout, for the same reason `churn-brake.ts` does: the change being
 * driven must not turn off the signal that watches it. For a stacked pull
 * request that is the integration branch's snapshot. A person's session
 * reads the working tree. Every value is best-effort here: an unreadable or
 * invalid setting leaves the advisory unmeasured and never changes the
 * gate's state or its exit code.
 */
import { configSource } from "../../../../../../../plugin/shared/consumer.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../../../plugin/shared/outcome.ts";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import {
  type PolicySnapshot,
  readPolicySnapshot,
} from "../../../../../../../plugin/shared/autonomy.ts";
import { readOptionalOverlay } from "../../../../../../../plugin/shared/drive/overlay.ts";
import { parsePrPolicy } from "../../../../../../../plugin/shared/drive/pr-policy.ts";
import {
  DEFAULT_GROWTH_FLOOR_LINES,
  DEFAULT_GROWTH_RATIO,
  DEFAULT_GROWTH_ROUNDS,
  type GrowthSettings,
  MAX_GROWTH_ROUNDS,
} from "./growth.ts";

const ROUNDS_RANGE = `a whole number from 1 to ${MAX_GROWTH_ROUNDS}`;

function inRange(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_GROWTH_ROUNDS
  );
}

function ratioInRange(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
  );
}

function floorInRange(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function driveValues(
  values: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!Object.hasOwn(values, "drive")) return {};
  return isRecord(values.drive) ? values.drive : null;
}

/** One repository file's growth settings, or why they cannot be used. */
function settingsIn(
  values: Record<string, unknown>,
): Outcome<GrowthSettings, "growth-config-invalid"> {
  const drive = driveValues(values);
  if (drive === null)
    return failed(
      "growth-config-invalid",
      `drive must be a mapping to hold the growth settings: ${configSource("drive.growth_rounds")}`,
    );
  const rounds = drive.growth_rounds ?? DEFAULT_GROWTH_ROUNDS;
  if (!inRange(rounds))
    return failed(
      "growth-config-invalid",
      `drive.growth_rounds must be ${ROUNDS_RANGE}: ${configSource("drive.growth_rounds")}`,
    );
  const ratio = drive.growth_ratio ?? DEFAULT_GROWTH_RATIO;
  if (!ratioInRange(ratio))
    return failed(
      "growth-config-invalid",
      `drive.growth_ratio must be a number from 0 to 1: ${configSource("drive.growth_ratio")}`,
    );
  const floorLines = drive.growth_floor_lines ?? DEFAULT_GROWTH_FLOOR_LINES;
  if (!floorInRange(floorLines))
    return failed(
      "growth-config-invalid",
      `drive.growth_floor_lines must be a whole number of at least 0: ${configSource("drive.growth_floor_lines")}`,
    );
  return ok({ rounds, ratio, floorLines });
}

/** The integration branch's values for a stacked pull request, whose own base nobody has reviewed yet, else the base's. */
function judgingValues(
  policy: Extract<PolicySnapshot, { from: "base" }>,
): Record<string, unknown> {
  return policy.bound?.values ?? policy.values;
}

/**
 * The growth signal's settings from the policy snapshot when a driver pass
 * names one, else the working tree's configuration. On any unreadable or
 * invalid value the caller reports the advisory unmeasured.
 */
export function growthSettings(
  env: Record<string, string | undefined> = process.env,
): Outcome<GrowthSettings, "growth-config-invalid"> {
  const policy = readPolicySnapshot(env);
  if (policy.from === "unreadable")
    return failed(
      "growth-config-invalid",
      `the base branch's policy cannot be read (${policy.reason}), so drive.growth_rounds cannot be trusted`,
    );
  if (policy.from === "base") return settingsIn(judgingValues(policy));
  return settingsIn(readOptionalOverlay());
}

/**
 * `pull_requests.size_budget` from the same policy layer, or `null` when no
 * budget is set. Distinguishes an unreadable base-branch policy from a
 * readable policy whose `pull_requests.size_budget` value is invalid.
 */
export function sizeBudgetSetting(
  env: Record<string, string | undefined> = process.env,
): Outcome<number | null, "policy-unreadable" | "size-budget-invalid"> {
  const policy = readPolicySnapshot(env);
  if (policy.from === "unreadable")
    return failed(
      "policy-unreadable",
      `the base branch's policy cannot be read (${policy.reason})`,
    );
  const values =
    policy.from === "base" ? judgingValues(policy) : readOptionalOverlay();
  try {
    return ok(parsePrPolicy(values).sizeBudget);
  } catch (error) {
    return failed(
      "size-budget-invalid",
      error instanceof Error ? error.message : String(error),
    );
  }
}
