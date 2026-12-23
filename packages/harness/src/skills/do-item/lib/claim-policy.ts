import { isDeepStrictEqual } from "node:util";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../../plugin/shared/outcome.ts";
import {
  type BranchConfig,
  policyFields,
  type PolicyFailure,
} from "../../../../../../plugin/shared/repo-command.ts";
import {
  parseTrackerConfig,
  type TrackerConfig,
} from "../../../../../../plugin/shared/tracker/config.ts";

/** GitHub compares repository names without regard to case. */
const repositoryKey = (repository: string | null) =>
  repository?.toLowerCase() ?? null;

/**
 * Check the settings that choose which item a claim reads and how the
 * adapter interprets its state and labels: the working tree's must be
 * `policy`'s. `remoteRepository` is the policy remote's `owner/name`, the
 * issue repository of a configuration that names none.
 */
export function claimTrackerBinding(
  policy: BranchConfig,
  working: TrackerConfig,
  remoteRepository: string | null,
): Outcome<void, PolicyFailure> {
  const fields = policyFields(
    ok({ ...policy, fromBase: false }),
    "issue_tracker",
    ["adapter", "team", "states", "github", "jira", "facets"],
  );
  if (!fields.ok) return fields;
  // Parsed whole: a priority facet's labels become the GitHub adapter's.
  const trusted = parseTrackerConfig({ issue_tracker: fields.value.values });
  const checks: Array<[string, unknown, unknown]> = [
    ["issue_tracker.adapter", trusted.adapter, working.adapter],
    ["issue_tracker.team", trusted.team, working.team],
    ["issue_tracker.states", trusted.states, working.states],
  ];
  if (working.adapter === "github") {
    checks.push([
      "issue_tracker.github.repository",
      repositoryKey(trusted.github.repository ?? remoteRepository),
      repositoryKey(working.github.repository ?? remoteRepository),
    ]);
    for (const [field, key] of [
      ["states_from", "statesFrom"],
      ["project", "project"],
      ["status_field", "statusField"],
      ["priority_labels", "priorityLabels"],
    ] as const)
      checks.push([
        `issue_tracker.github.${field}`,
        trusted.github[key],
        working.github[key],
      ]);
  }
  if (working.adapter === "jira")
    for (const [field, key] of [
      ["site", "site"],
      ["api_base", "apiBase"],
      ["states_by_type", "statesByType"],
      ["resolutions", "resolutions"],
      ["field_labels", "fieldLabels"],
    ] as const)
      checks.push([
        `issue_tracker.jira.${field}`,
        trusted.jira[key],
        working.jira[key],
      ]);
  const changed = checks.find(
    ([, trustedValue, workingValue]) =>
      !isDeepStrictEqual(trustedValue, workingValue),
  );
  return changed === undefined
    ? ok(undefined)
    : failed(
        "unreadable",
        `${changed[0]} differs from ${policy.ref}, which supplies the claim policy`,
      );
}
