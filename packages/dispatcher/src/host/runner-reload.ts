import { isDeepStrictEqual } from "node:util";
import { EnrollmentFailure } from "@jig/protocol/enrollment-failure";
import type { HostConfig, Runner } from "./config.ts";

function hostSettings({
  isPaused: _,
  runners: _runners,
  ...settings
}: HostConfig) {
  return settings;
}

function fixedRunnerSettings({
  stages: _,
  tiers: _tiers,
  stageCaps: _caps,
  reserve: _reserve,
  weight: _weight,
  ...settings
}: Runner) {
  return settings;
}

/** Keep account and slot identities stable while old offers use their settings. */
export function reloadedRunners(
  current: HostConfig,
  next: HostConfig,
): readonly Runner[] {
  if (
    !isDeepStrictEqual(hostSettings(current), hostSettings(next)) ||
    current.runners.length !== next.runners.length
  )
    throw new EnrollmentFailure(
      "invalid-arguments",
      "Only runner stages, tiers, stageCaps, reserve and weight can be reloaded",
    );

  const changed = next.runners.map((runner, index) => {
    const prior = current.runners[index];
    if (
      !prior ||
      !isDeepStrictEqual(
        fixedRunnerSettings(prior),
        fixedRunnerSettings(runner),
      )
    )
      throw new EnrollmentFailure(
        "invalid-arguments",
        `Only stages, tiers, stageCaps, reserve and weight can be reloaded for runner ${prior?.name ?? runner.name}`,
      );
    if (isDeepStrictEqual(prior, runner)) return prior;
    // A changed route still uses the same reserve hold if its reserve is equal.
    return prior.reserve && isDeepStrictEqual(prior.reserve, runner.reserve)
      ? { ...runner, reserve: prior.reserve }
      : runner;
  });
  return changed.every((runner, index) => runner === current.runners[index])
    ? current.runners
    : changed;
}
