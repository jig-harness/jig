import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../../../../../../plugin/shared/guards.ts";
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
import {
  keyOf,
  parseRef,
  repoOf,
  sameRepo,
} from "../../../../../../plugin/shared/tracker/github/refs.ts";
import { issueKeysOf } from "../../../../../../plugin/shared/tracker/keys.ts";

/** GitHub compares repository names without regard to case. */
const repositoryKey = (repository: string | null) =>
  repository?.toLowerCase() ?? null;

/**
 * The canonical form of the key a claim was given. A GitHub key can name
 * another repository's issue, which the policy remote's rules do not govern,
 * so a claim refuses it. `working` names its issue repository.
 */
export function claimKey(
  key: string,
  working: TrackerConfig,
): Outcome<string, "unreadable"> {
  const { repository } = working.github;
  if (working.adapter !== "github" || repository === null)
    return ok(issueKeysOf(working)?.normalize(key) ?? key);
  const home = repoOf(repository);
  const ref = parseRef(key, home);
  if (ref === null) return ok(key);
  return sameRepo(ref, home)
    ? ok(keyOf(ref, home))
    : failed(
        "unreadable",
        `${keyOf(ref, home)} is not an issue of ${repository}, whose claim policy this clone holds`,
      );
}

/**
 * Check the settings that choose which item a claim reads and how the
 * adapter interprets its state, labels and relations: the working tree's must be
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
    ["adapter", "team", "states", "labels", "github", "jira", "facets"],
  );
  if (!fields.ok) return fields;
  // Parsed whole: a priority facet's labels become the GitHub adapter's.
  // `review.taxonomy.epic_label` is the epic label's legacy spelling.
  const review = isRecord(policy.config) ? policy.config.review : undefined;
  const trusted = parseTrackerConfig({
    issue_tracker: fields.value.values,
    ...(review === undefined ? {} : { review }),
  });
  const checks: Array<[string, unknown, unknown]> = [
    ["issue_tracker.adapter", trusted.adapter, working.adapter],
    ["issue_tracker.team", trusted.team, working.team],
    ["issue_tracker.states", trusted.states, working.states],
    // A claim refuses an epic.
    ["issue_tracker.labels.epic", trusted.labels.epic, working.labels.epic],
    [
      "issue_tracker.labels.epic_types",
      trusted.labels.epicTypes,
      working.labels.epicTypes,
    ],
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
      ["link_types", "linkTypes"],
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
