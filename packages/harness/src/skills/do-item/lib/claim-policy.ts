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
  policyFields,
  type PolicyFailure,
  type PolicySnapshot,
} from "../../../../../../plugin/shared/repo-command.ts";
import {
  DEFAULT_ADAPTER,
  type TrackerConfig,
} from "../../../../../../plugin/shared/tracker/config.ts";
import { parseGitHubSettings } from "../../../../../../plugin/shared/tracker/github/settings.ts";
import { parseJiraSettings } from "../../../../../../plugin/shared/tracker/jira/settings.ts";
import { trackerStateNames } from "../../../../../../plugin/shared/tracker/state-names.ts";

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
  const urls = await read(
    "config",
    "--null",
    "--get-all",
    `remote.${name}.url`,
  );
  // Git fetches from the first URL when a remote lists several.
  const url = urls.stdout.split("\0", 1)[0]?.trim();
  return urls.code === 0 && url
    ? ok({ name, url })
    : failed(
        "unreadable",
        `the claim policy remote ${name} has no readable URL`,
      );
}

/** Check the effective settings the adapter uses to interpret an issue's state. */
export function claimStateMapping(
  policy: PolicySnapshot,
  working: TrackerConfig,
): Outcome<void, PolicyFailure> {
  const fields = policyFields(ok(policy), "issue_tracker", [
    "adapter",
    "states",
    "github",
    "jira",
  ]);
  if (!fields.ok) return fields;
  const { adapter, states, github, jira } = fields.value.values;
  const checks: Array<[string, unknown, unknown]> = [
    ["issue_tracker.adapter", adapter ?? DEFAULT_ADAPTER, working.adapter],
    ["issue_tracker.states", trackerStateNames(states), working.states],
  ];
  if (working.adapter === "github") {
    const trusted = parseGitHubSettings(github);
    for (const [field, key] of [
      ["states_from", "statesFrom"],
      ["project", "project"],
      ["status_field", "statusField"],
    ] as const)
      checks.push([
        `issue_tracker.github.${field}`,
        trusted[key],
        working.github[key],
      ]);
  }
  if (working.adapter === "jira") {
    const trusted = parseJiraSettings(jira);
    checks.push(
      [
        "issue_tracker.jira.states_by_type",
        trusted.statesByType,
        working.jira.statesByType,
      ],
      [
        "issue_tracker.jira.resolutions",
        trusted.resolutions,
        working.jira.resolutions,
      ],
    );
  }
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
