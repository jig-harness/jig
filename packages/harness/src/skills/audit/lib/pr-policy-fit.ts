/**
 * Whether the pull-request policy fits what the forge shows: the labels it
 * adds exist (`label-fit.ts`) and each base `pull_requests.base_rules` names
 * is a branch of the repository. And, offline, whether
 * `pull_requests.trusted_automation` can do anything in this configuration and
 * whether the hosted Hub can use `pull_requests.merge.protected_paths`.
 */
import { globProblem } from "@jig/hub/eligibility";
import { protectionGlob } from "@jig/protocol/protected-paths";
import { ghJson } from "../../../shared/detect.ts";
import { isRecord } from "../../../../../../plugin/shared/guards.ts";
import { localSection } from "../../../shared/pickup/dispatch-section.ts";
import { trustedAutomationOf } from "../../../shared/drive/trusted-automation.ts";
import { labelFindings } from "./label-fit.ts";
import { at, type Finding } from "./schema.ts";

type Config = Record<string, unknown>;

/** Each base a rule names that the repository does not have, a warning: the planner refuses an item that rule chooses. */
async function baseRuleFindings(
  config: Config,
  root: string,
  slug: string,
): Promise<Finding[]> {
  const rules = at(config, "pull_requests.base_rules");
  if (!Array.isArray(rules)) return [];
  const findings: Finding[] = [];
  for (const [i, rule] of rules.entries()) {
    const base = isRecord(rule) ? rule.base : undefined;
    if (typeof base !== "string") continue;
    const branch = await ghJson(
      ["api", `repos/${slug}/branches/${encodeURIComponent(base)}`],
      root,
    );
    if (branch.ok) continue;
    findings.push(
      /HTTP 404|Not Found/i.test(branch.reason)
        ? {
            id: `derivation:pull_requests.base_rules:${base}`,
            severity: "warning",
            message: `pull_requests.base_rules[${i}] names ${base}, which does not exist in ${slug}: do-item pr-plan refuses to open an item that rule chooses until it does`,
          }
        : {
            id: `unchecked:pull_requests.base_rules:${base}`,
            severity: "info",
            message: `whether ${slug} has ${base}, which pull_requests.base_rules[${i}] names, could not be read`,
          },
    );
  }
  return findings;
}

/** What the forge shows of the pull-request policy: labels and bases. */
export async function policyFindings(
  config: Config,
  root: string,
  slug: string,
): Promise<Finding[]> {
  return [
    ...(await labelFindings(config, root, slug)),
    ...(await baseRuleFindings(config, root, slug)),
  ];
}

const TRUSTED_AUTOMATION_PROCEDURE =
  "the Trusted automation section of CONFIGURATION.md at the installed plugin's root";

/**
 * What `pull_requests.trusted_automation` does in this configuration: a list
 * that does not read trusts nobody; with no `review.reviewer_app` a person's
 * approval is still the review witness, so the list changes no approval
 * requirement; and when adoption or its trusted-bot rule is off, a
 * listed bot's pull request with no ledger is not adopted by its author.
 * With only author-based adoption off (no opt-out), a person's label (where
 * labels are on), a hand-armed drive or an eligible pickup handoff can still
 * start its first drive. With the explicit opt-out, none of those starts is
 * left: a person starts every listed bot's drive, directly.
 */
function trustedFit(config: Config): Finding[] {
  if (at(config, "pull_requests.trusted_automation") === undefined) return [];
  const list = trustedAutomationOf(config);
  if (!list.ok)
    return [
      {
        id: "rule:pull_requests.trusted_automation",
        severity: "error",
        message: `${list.failure.reason}. The trusted automation exception is disabled.`,
      },
    ];
  if (list.value.length === 0) return [];
  const findings: Finding[] = [];
  const app = at(config, "review.reviewer_app");
  if (typeof app !== "string" || app.trim() === "")
    findings.push({
      id: "derivation:pull_requests.trusted_automation:witness",
      severity: "warning",
      message:
        "pull_requests.trusted_automation does not change the approval requirement for merge now without review.reviewer_app: a person's approval is then the witness of every review and also satisfies the author condition",
    });
  const dispatch = localSection(config);
  if (!dispatch.ok) return findings;
  const { adopt, labels } = dispatch.value;
  if (adopt.excludeTrusted === true)
    findings.push({
      id: "derivation:pull_requests.trusted_automation:adopt",
      severity: "info",
      message: `dispatch.adopt.trusted_automation is false: no automatic start is left for a listed bot's pull request. Its first drive, a restart of an eligible stopped drive after a head that moved (a drive a person stopped stays stopped; a head moved by a clean base merge can be refreshed automatically on an eligible mergeable pull request) and a conflict repair all wait for a person, and a converged drive left stale by a conflict needs a manual re-drive, and a pickup handoff cannot start it. Before switching, pause dispatch on every host that dispatches this repository, let active ticks finish, stop any drive already running on a listed bot's pull request and retire every outstanding drive and rearm request${
        labels.enabled ? "" : " (labels are off, so no label starts a drive)"
      }. Review the install inputs and every command a start or restart would run, then, for each listed bot's pull request you decide should be driven, start its first drive directly, and restart each stopped drive directly where the procedure's restart rules call for one (they say which stops need none and how a head moved by a clean base merge is refreshed); resume dispatch once the policy is in effect on every host. The full procedure, which names the trusted baseline and the restart rules, is in ${TRUSTED_AUTOMATION_PROCEDURE}`,
    });
  else if (!adopt.enabled)
    findings.push({
      id: "derivation:pull_requests.trusted_automation:adopt",
      severity: "info",
      message: `Author-based adoption is off, so a listed bot's pull request with no ledger is not adopted by its author. Its first drive starts when a person ${
        labels.enabled ? "labels it drive or " : ""
      }arms it by hand, or when a completed process pickup starts it for its own same-repository pull request; a drive that stopped in an eligible state can restart from its ledger. Set dispatch.adopt.trusted_automation: false to require a person to start every listed bot's drive, and review its install inputs first.`,
    });
  return findings;
}

/**
 * Most entries the hosted Hub reads in `pull_requests.merge.protected_paths`.
 * With more it drops the whole dashboard merge policy.
 */
const MOST_PROTECTED_GLOBS = 200;

/**
 * What the hosted Hub cannot use in `pull_requests.merge.protected_paths`:
 * too long a list, or a glob it cannot compile. Either leaves the Hub unable to
 * tell protected paths, so it offers no dashboard merge.
 */
function protectedPathFindings(config: Config): Finding[] {
  const field = "pull_requests.merge.protected_paths";
  const globs = at(config, field);
  if (!Array.isArray(globs)) return [];
  const problems = globs.flatMap((glob: unknown, i) => {
    if (typeof glob !== "string") return [];
    const problem = glob.startsWith("!!")
      ? "starts with more than one !"
      : globProblem(protectionGlob(glob));
    return problem === null
      ? []
      : [`${field}[${i}] ${JSON.stringify(glob)}: ${problem}`];
  });
  if (globs.length > MOST_PROTECTED_GLOBS)
    problems.push(
      `${field} lists ${globs.length} globs, more than the ${MOST_PROTECTED_GLOBS} the Hub reads`,
    );
  return problems.map((problem) => ({
    id: `rule:${field}`,
    severity: "error" as const,
    message: `${problem}; the hosted Hub offers no dashboard merge while the base branch holds this`,
  }));
}

/** The offline pull-request policy findings: trusted automation and protected paths. */
export function offlinePolicyFindings(config: Config): Finding[] {
  return [...trustedFit(config), ...protectedPathFindings(config)];
}
