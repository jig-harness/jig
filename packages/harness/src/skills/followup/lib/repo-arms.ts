/**
 * The repository's own follow-up arms (`followup.arms[]` in
 * `.config/jig.yaml`): obligations one repository has after a merge and no
 * other does, settled under the same record-and-settle rules as the core
 * arms. Each arm names when it applies (`when`, change areas; absent: every
 * merge) and what settles it, in one of three forms:
 *
 * - `instructions`: a path to an instructions (prompt) file the agent
 *   carries out, read from the integration branch, never the pull request's
 *   tree, so a pull request cannot rewrite the arm that follows it up;
 * - `check_command`: a read-only command a repository supplies
 *   (`shared/repo-command.ts`): the facts JSON on standard input, a verdict
 *   JSON on standard output, run from the repository root without the
 *   tracker and forge tokens, bounded in time and output. A run past its
 *   limit, a nonzero exit or output that does not read as a verdict is
 *   `unread`, never `not-owed`;
 * - `skill`: the slash command of a skill from any source, which the agent
 *   runs and then records the arm's verdict.
 *
 * An arm may pair an instructions file with a check command: the check
 * reads the verdict, the instructions say what to carry out. A skill stands
 * alone. Configuration never widens the fixed authority table: what an arm
 * carries out is an act of that table like any other.
 */
import { ok, type Outcome } from "../../../../../../plugin/shared/outcome.ts";
import { readTimeoutEnv } from "../../../../../../plugin/shared/proc.ts";
import {
  oneLine,
  type RepoCommand,
  type RepoCommandResult,
} from "../../../../../../plugin/shared/repo-command.ts";
import { FOLLOWUP_VERDICT_SHAPE } from "../../../../../../plugin/shared/repo-command-shapes.ts";
import { matches } from "../../../../../../plugin/shared/shapes.ts";
import {
  DEFAULT_FOLLOWUP_CHECK_TIMEOUT_SEC,
  FOLLOWUP_CHECK_TIMEOUT_ENV,
} from "../../../../../../plugin/shared/repo-commands.ts";
import {
  FIELD,
  invalid,
  type RepoArm,
} from "../../../shared/followup/repo-arm-parse.ts";
import type { ArmPlan } from "../../../shared/followup/arms.ts";
import type { ChangeAreas, Facts } from "./facts.ts";
import { type RecordFailure, recordVerdict, type RunFile } from "./run.ts";

/** How to read a file at a revision: its text, `null` when the revision has no such file, `undefined` when it cannot be read. */
type ShowFile = (
  ref: string,
  path: string,
) => Promise<string | null | undefined>;

/**
 * Refused when an arm names an instructions file `ref` does not hold. A
 * revision that cannot be read refuses nothing here: reading the file is
 * what fails, and the arm is recorded `unread` then.
 */
export async function checkInstructionFiles(
  values: Record<string, unknown>,
  arms: readonly RepoArm[],
  ref: string,
  show: ShowFile,
): Promise<Outcome<null, "config-invalid">> {
  for (const arm of arms) {
    if (arm.instructions === null) continue;
    if ((await show(ref, arm.instructions)) === null)
      return invalid(
        values,
        `${FIELD} (${arm.id}) names the instructions file ${arm.instructions}, which ${ref} does not have: commit it to the integration branch first`,
      );
  }
  return ok(null);
}

/** The repository arms a run settles, in order, and the ones it skips with why. */
interface RepoArmPlan {
  apply: string[];
  skipped: Array<{ id: string; reason: string }>;
}

/** Why `arm` does not apply to a run of `mode` over `areas`; null when it does. */
function skipReason(
  arm: RepoArm,
  mode: Facts["mode"],
  areas: ChangeAreas,
): string | null {
  if (arm.skill !== null && mode === "preview")
    return "a skill arm runs only after the merge: a preview carries out nothing";
  // Change areas that could not be read never skip an arm on a guess.
  if (arm.when === null || !areas.known) return null;
  const touched = new Set([...areas.seedAreas, ...areas.areas]);
  return arm.when.some((a) => touched.has(a))
    ? null
    : `the merge touches none of its change areas (${arm.when.join(", ")})`;
}

/** Which repository arms apply to a run of `mode` whose change touches `areas`. */
function planRepoArms(
  arms: readonly RepoArm[],
  mode: Facts["mode"],
  areas: ChangeAreas,
): RepoArmPlan {
  const plan: RepoArmPlan = { apply: [], skipped: [] };
  for (const arm of arms) {
    const reason = skipReason(arm, mode, areas);
    if (reason === null) plan.apply.push(arm.id);
    else plan.skipped.push({ id: arm.id, reason });
  }
  return plan;
}

/** The core arm the repository arms run before: the next step weighs what they found owed. */
const BEFORE = "next-step";

/**
 * The run's whole plan: the core arms with the repository arms that apply
 * placed before the next step (after the last core arm when the next step
 * is off), and every repository arm's declaration, for the ledger.
 */
export function withRepoArms(
  core: ArmPlan,
  arms: readonly RepoArm[],
  mode: Facts["mode"],
  areas: ChangeAreas,
): ArmPlan {
  const repo = planRepoArms(arms, mode, areas);
  const at = core.apply.indexOf(BEFORE);
  const cut = at < 0 ? core.apply.length : at;
  return {
    apply: [
      ...core.apply.slice(0, cut),
      ...repo.apply,
      ...core.apply.slice(cut),
    ],
    skipped: [...core.skipped, ...repo.skipped],
    repository: [...arms],
  };
}

/** What one arm runs, for a person reading the list of arms. */
export function describeArm(arm: RepoArm): string {
  const parts = [
    arm.checkCommand === null ? null : `check command \`${arm.checkCommand}\``,
    arm.instructions === null ? null : `instructions ${arm.instructions}`,
    arm.skill === null ? null : `skill ${arm.skill}`,
  ].filter((p) => p !== null);
  const when = arm.when === null ? "" : ` (when ${arm.when.join(", ")})`;
  return `repository arm: ${parts.join(", then ")}${when}`;
}

/** A check command's answer, as the ledger records it. */
export interface CheckAnswer {
  verdict: "owed" | "not-owed" | "pending" | "unread";
  evidence: string;
  items: string[];
}

function unread(reason: string): CheckAnswer {
  return { verdict: "unread", evidence: reason, items: [] };
}

/** The verdict a check command printed, or `unread` with why its output does not read as one. */
export function readCheckOutput(name: string, stdout: string): CheckAnswer {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return unread(
      `${name} printed no verdict JSON: ${oneLine(stdout, 120) || "nothing"}`,
    );
  }
  if (!matches(FOLLOWUP_VERDICT_SHAPE, parsed))
    return unread(
      `${name} printed JSON that is no verdict ({"verdict": "owed"|"not-owed"|"pending"|"unread", "items": [...], "evidence": "..."})`,
    );
  return {
    verdict: parsed.verdict,
    evidence: parsed.evidence.trim(),
    items: (parsed.items ?? []).map((i) => i.trim()).filter((i) => i !== ""),
  };
}

/**
 * `run` with arm `id`'s check answer recorded through the same ledger as
 * every verdict. An answer whose evidence is empty or checks nothing ("nothing
 * found") is recorded `unread`: a verdict nobody can check settles nothing.
 */
export function recordCheck(
  run: RunFile,
  id: string,
  answer: CheckAnswer,
): Outcome<RunFile, RecordFailure> {
  const { verdict, evidence, items } = answer;
  const recorded = recordVerdict(run, id, verdict, evidence, items, "check");
  if (recorded.ok || recorded.failure.code !== "empty-evidence")
    return recorded;
  return recordVerdict(
    run,
    id,
    "unread",
    `its check command answered ${verdict} with no checkable evidence (${JSON.stringify(oneLine(evidence, 80))})`,
    [],
    "check",
  );
}

/** Runs a repository's command: `runRepoCommand`, or a stand-in in a test. */
export type CommandRunner = (spec: RepoCommand) => Promise<RepoCommandResult>;

/**
 * Run `arm`'s check command from `root`, a copy of the integration branch's
 * files (`withPolicyTree`), with the run's facts on its standard input, and
 * read its verdict. Every way it does not answer is `unread`, with the
 * reason.
 */
export async function runCheck(
  arm: RepoArm & { checkCommand: string },
  facts: Facts,
  root: string,
  runner: CommandRunner,
): Promise<CheckAnswer> {
  const name = `the check command of ${FIELD} (${arm.id})`;
  const timeout = readTimeoutEnv(
    FOLLOWUP_CHECK_TIMEOUT_ENV,
    DEFAULT_FOLLOWUP_CHECK_TIMEOUT_SEC,
  );
  if (!timeout.ok)
    return unread(
      `${FOLLOWUP_CHECK_TIMEOUT_ENV} must be a whole number of seconds from 1 to 2147483, not ${JSON.stringify(timeout.raw)}, so ${name} was not run`,
    );
  const result = await runner({
    command: arm.checkCommand,
    cwd: root,
    stdin: JSON.stringify(facts),
    timeoutSec: timeout.seconds,
    name,
    policyTree: true,
  });
  if (result.kind === "failed")
    return unread(
      /still running/.test(result.reason)
        ? `${result.reason}; ${FOLLOWUP_CHECK_TIMEOUT_ENV} sets the bound`
        : result.reason,
    );
  if (result.code !== 0)
    return unread(
      `${name} exited ${result.code}${result.stderrTail === "" ? "" : `: ${result.stderrTail}`}`,
    );
  return readCheckOutput(name, result.stdout);
}
