import { existsSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DEFAULT_REMOTE } from "../../../../../../plugin/shared/consumer.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../../plugin/shared/outcome.ts";
import { git, gitIdentityEnv } from "../../../../../../plugin/shared/proc.ts";
import {
  type BranchConfig,
  policyFields,
  type PolicyFailure,
} from "../../../../../../plugin/shared/repo-command.ts";
import {
  parseTrackerConfig,
  type TrackerConfig,
} from "../../../../../../plugin/shared/tracker/config.ts";

const REMOTE_KEY = "jig.policyRemote";
const NO_REMOTE = { name: DEFAULT_REMOTE, url: null };

/** Git metadata selects the policy remote. A clone with several must name one locally. */
export async function claimPolicyRemote(
  root: string,
): Promise<Outcome<{ name: string; url: string | null }, "unreadable">> {
  if (!existsSync(join(root, ".git"))) return ok(NO_REMOTE);
  const read = (...args: string[]) =>
    git(["-C", root, ...args], {
      env: gitIdentityEnv(),
      timeoutSec: 10,
      stderr: "pipe",
    });
  const configured = await read(
    "config",
    "--local",
    "--no-includes",
    "--get-all",
    REMOTE_KEY,
  );
  const listed = await read("remote");
  if ((configured.code !== 0 && configured.code !== 1) || listed.code !== 0)
    return failed(
      "unreadable",
      "the clone's claim policy remote could not be read",
    );
  const remotes = listed.stdout.trim().split("\n").filter(Boolean);
  if (configured.code === 1 && remotes.length === 0) return ok(NO_REMOTE);
  const name =
    configured.code === 0
      ? configured.stdout.trimEnd()
      : remotes.length === 1
        ? remotes[0]
        : undefined;
  if (name === undefined || name.startsWith("-") || !remotes.includes(name))
    return failed(
      "unreadable",
      `set ${REMOTE_KEY} in the clone's local Git configuration to the trusted remote's name`,
    );
  // The address `git fetch` contacts: `url.*.insteadOf` applied, and the first
  // when the remote lists several.
  const resolved = await read("remote", "get-url", name);
  const url = resolved.stdout.trimEnd();
  return resolved.code === 0 && url
    ? ok({ name, url })
    : failed(
        "unreadable",
        `the claim policy remote ${name} has no readable URL`,
      );
}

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
