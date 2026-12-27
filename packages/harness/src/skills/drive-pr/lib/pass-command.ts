/**
 * The documented pass commands: the agent process `drive.ts` starts for
 * each round, one per agent tool the drive documents. Anything else after
 * `drive.ts`'s `--` is a person's own command, run as given.
 *
 *   claude  claude -p "/jig:drive-pr --bots-only <PR> <role>"
 *   codex   codex exec "Use the jig:drive-pr skill: /jig:drive-pr --bots-only <PR> <role>"
 *
 * Claude Code runs a plugin skill from its slash command; Codex runs one
 * when the prompt names it, so its prompt names the skill and carries the
 * same invocation. The invocation alone is the words a person or the
 * dispatcher uses to arm a drive, so each prompt goes on to state the pass
 * role (`passRole`): an agent that settles its role from the first words it
 * reads takes the right one. `$DRIVE_PR_TARGET` stays the discriminator the
 * skill routes on. At each spawn the driver adds the deadline it enforces
 * on that pass as the prompt's next line (`withPassDeadline`). Neither
 * command takes a permission of its own. A pass
 * pushes, calls the forge and writes the worktree's git directory, which
 * Codex's sandboxes refuse, and nobody is there to approve, so a Codex pass
 * needs `--dangerously-bypass-approvals-and-sandbox`; a host opts in to it
 * with `drive.codex_bypass`, after checking what its account can reach, and
 * without that Codex's own configuration decides. The model each one runs
 * on is decided by `pass-model.ts`, and each one's extra arguments
 * (`drive.pass_args` for Claude Code, `drive.codex_pass_args` for Codex) by
 * `pass-args.ts`.
 *
 * The turn-budget hook reports the Codex response count for information.
 * Codex has no turn cap, so the pass deadline
 * (`DRIVE_PR_PASS_TIMEOUT`, `--pass-timeout`) bounds one that runs on.
 */
import { driveScript, scriptCommand } from "./scripts.ts";

import {
  harnessFor,
  harnessOfProgram,
  harnesses,
} from "../../../../../../plugin/shared/agent-harness/index.ts";
import type { HarnessName } from "../../../../../../plugin/shared/agent-harness/index.ts";
import { deadlineLine } from "../../../shared/session-deadline.ts";
import type { RepairTask } from "./driver/settings.ts";

/** The command that runs drive-pr's script `name`, as a pass types it. */
const script = (name: string): string => scriptCommand(driveScript(name));

/** The agent tools the drive documents a pass command for: every registered harness. */
export const PASS_VENDORS: readonly HarnessName[] = harnesses().map(
  (h) => h.name,
);

/**
 * The setting a headless pass runs under so that it starts no background
 * task: a pass has no next turn to receive one's result, so a task still
 * running when its turn ends is lost with it. Claude Code removes its
 * background tool parameters and auto-backgrounding under this variable;
 * Codex does not read it, so a Codex pass's prompt carries the rule alone.
 */
export const NO_BACKGROUND_TASKS: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
};

/** The variables by which a person chooses how long Claude Code's prompt cache lasts. */
const CACHE_CHOICES = [
  "CLAUDE_CODE_PROMPT_CACHE_TTL",
  "ENABLE_PROMPT_CACHING_1H",
  "FORCE_PROMPT_CACHING_5M",
] as const;

/**
 * The setting that keeps a Claude Code pass's prompt cache for an hour. A pass
 * waits on gates and pushes for longer than the five minutes that an API key
 * or usage credits get, and would then write its whole context again. A
 * subscription has the hour already. A person's own choice in `env` stays, and
 * an endpoint of another provider may not know the longer cache.
 */
export function hourCache(
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  return env.ANTHROPIC_BASE_URL || CACHE_CHOICES.some((name) => env[name])
    ? {}
    : { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" };
}

/**
 * A skill's invocation as `vendor` takes it in a prompt: Claude Code's
 * slash command as written; for Codex, the skill named, then the same
 * invocation, since Codex runs a skill the prompt names. `invocation`
 * starts with the skill's slash command (`/jig:drive-pr --bots-only 7`).
 */
export function skillPrompt(vendor: HarnessName, invocation: string): string {
  return harnessFor(vendor).skillPrompt(invocation);
}

/** How the pass role opens: what marks the argument holding a documented pass's prompt. */
export const PASS_ROLE_OPENING =
  "You are a pass: one round of the drive already running on pull request ";

/**
 * What a pass is, in the words its prompt carries after the invocation: one
 * round of the drive already running on `pr`, under the driver that started
 * it, not an arm, and what finishing the round takes. One line with no
 * quote, `$` or backtick, so it survives the arm's printed command in any
 * shell unchanged.
 */
export function passRole(pr: number | string): string {
  return (
    `${PASS_ROLE_OPENING}${pr}, ` +
    "started by its driver (the process whose id DRIVE_PR_SESSION holds), " +
    "not a request to arm, watch or hand off a drive. " +
    "A drive or lock that the drives.ts listing marks self is that driver, not a competitor; " +
    "any other live drive on this pull request is one, and then you stop. " +
    "Read the skill section Driver pass, then finish the round yourself in this turn: " +
    "commit, merge the base when the round says so, push through finish-round.ts, " +
    "reply or park each finding, and end with the round report; " +
    "a round with work to do that ends without these names which it could not do and why."
  );
}

/**
 * The prompt of `vendor`'s documented pass for `pr`: the skill's invocation
 * as `vendor` takes it (`--bots-only` unless `botsOnly` is false), then the
 * pass role.
 */
export function passPrompt(
  vendor: HarnessName,
  pr: number | string,
  botsOnly = true,
): string {
  const mode = botsOnly ? " --bots-only" : "";
  return `${skillPrompt(vendor, `/jig:drive-pr${mode} ${pr}`)} ${passRole(pr)}`;
}

/**
 * The documented pass command of `vendor` for pull request `pr`, its model
 * left to `pass-model.ts`: a Codex pass with the bypass when `codexBypass`
 * says the host opted in, then `codexPassArgs` (the host's
 * `drive.codex_pass_args`) before the prompt; Claude Code's ignores both.
 */
export function passCommand(
  vendor: HarnessName,
  pr: number | string,
  codexBypass = false,
  codexPassArgs: readonly string[] = [],
): string[] {
  const harness = harnessFor(vendor);
  return harness.passCommand({
    prompt: passPrompt(vendor, pr),
    bypass: harness.capabilities.bypassOptIn && codexBypass,
    hostArgs:
      harness.capabilities.hostArgsAt === "admission" ? codexPassArgs : [],
  });
}

/**
 * `argv` with the deadline line (`shared/session-deadline.ts`) for a pass
 * spawned now under `deadlineSec` added, on a line of its own, to the end of
 * the argument that holds a documented pass's prompt (the one carrying the
 * pass role), after the skill's invocation. The deadline is the one the
 * driver enforces on this spawn, after the wall-clock cap's cut, and the
 * line's time-left check is this skill's `time-left`. A command
 * with no documented prompt (a person's own) and a spawn without a deadline
 * are returned unchanged.
 */
export function withPassDeadline(
  argv: readonly string[],
  deadlineSec: number | undefined,
  nowMs?: number,
): string[] {
  const out = [...argv];
  const line = deadlineLine(deadlineSec, script("time-left"), nowMs);
  if (line === null) return out;
  for (let i = out.length - 1; i >= 0; i--) {
    const word = out[i] as string;
    if (!word.includes(PASS_ROLE_OPENING)) continue;
    out[i] = `${word}\n${line}`;
    return out;
  }
  return out;
}

/** The drive skill owns task admission; repair skills are guidance after its gate. */
function repairSkillInvocation(
  _task: RepairTask,
  _repairSkill?: string,
): string {
  return "/jig:drive-pr";
}

/** Compact one-line role and pass footer for a non-review task, carrying `PASS_ROLE_OPENING`. */
function repairPassRole(
  task: RepairTask,
  pr: number | string,
  opts: { botsOnly: boolean },
): string {
  const gate = "the drive-pr skill's references/round-gate.md";
  const bots = opts.botsOnly ? " --bots-only" : "";
  const header = `${PASS_ROLE_OPENING}${pr}, started by its driver (DRIVE_PR_SESSION), tasked with ${task}`;
  switch (task) {
    case "ci-repair":
      return (
        `${header} (DRIVE_PR_ROUND_TASK=ci-repair; failing checks in DRIVE_PR_ROUND_TASK_DETAIL, ` +
        "failed runs in DRIVE_PR_ROUND_FAILED_RUNS, statuses in DRIVE_PR_ROUND_FAILED_STATUSES, " +
        "repair skill in DRIVE_PR_ROUND_REPAIR_SKILL). " +
        "Do not run background tasks or arm another drive. " +
        `First run the round gate: ${script("drive-status")} ${pr} --json --once --bump-attempt ` +
        "and proceed only on CONVERGED (any other exit stands down cleanly without pushing). " +
        "Triage logs with parse-ci-log.ts; for infra failures rerun only runs listed in DRIVE_PR_ROUND_FAILED_RUNS and stop; " +
        `for code failures run ${script("base-sync")}, perform its dependency check before reproducing, then load DRIVE_PR_ROUND_REPAIR_SKILL or /jig:fix-ci as guidance; before any inner repair delegation resolve ci_repair from the trusted base and stop on failure. Run every check emitted by ${script("round-plan")}, ` +
        `commit, push via ${script("finish-round")}${bots}, never mark Ready, and end with ${script("round-report")}. ` +
        `Full edge cases: ${gate} section 0.`
      );
    case "ci-diagnose":
      return (
        `${header} (DRIVE_PR_ROUND_TASK=ci-diagnose; failing checks in DRIVE_PR_ROUND_TASK_DETAIL, ` +
        "head in DRIVE_PR_CI_DIAGNOSIS_HEAD, receipt path in DRIVE_PR_CI_DIAGNOSIS_REPORT). " +
        "Do not run background tasks or arm another drive. " +
        `First run the round gate: ${script("drive-status")} ${pr} --json --once --bump-attempt ` +
        "(on non-CONVERGED write standDown receipt and stop; on moved head write staleHead receipt and stop). " +
        `Follow ${gate} section 0 ci-diagnose to compare earlier attempts, file or park the cause, ` +
        `repair and push via ${script("finish-round")}${bots}, write the JSON receipt to DRIVE_PR_CI_DIAGNOSIS_REPORT, ` +
        `never mark Ready, and end with ${script("round-report")}.`
      );
    case "conflict-resolve":
      return (
        `${header} (DRIVE_PR_ROUND_TASK=conflict-resolve; base branch in DRIVE_PR_ROUND_TASK_DETAIL). ` +
        "Do not run background tasks or arm another drive. " +
        `First run the round gate: ${script("drive-status")} ${pr} --json --once --bump-attempt ` +
        "and proceed only on PR_CONFLICTING (any other exit stands down cleanly without pushing). " +
        `Run ${script("base-sync")} --json to merge an advanced base after a successful fetch, even on a clean tree, as resolve-conflicts Step 1 merges it: it converts the branch's changelog edits first where the repository opted in, and compares from where the branch left an earlier base the pull request was stacked on. ` +
        "On exit 0 with action merged the commit already exists. With action none stop and report the reason and unresolved repair. Never merge on fetch-failed. " +
        "On exit 9 start resolve-conflicts Step 1 with DRIVE_PR_ROUND_TASK_DETAIL as the base. On exit 3 with inherited MERGE_HEAD follow section 0 recovery. For other errors follow section 5 before proceeding. " +
        `Refresh dependencies as needed, run every check emitted by ${script("round-plan")}, conclude any open merge and push via ${script("finish-round")}${bots}, ` +
        `never mark Ready, and end with ${script("round-report")}. ` +
        `Full edge cases: ${gate} section 0.`
      );
    case "backlog-verify":
      return (
        `${header} (DRIVE_PR_ROUND_TASK=backlog-verify; expected head in DRIVE_PR_ROUND_TASK_DETAIL, ` +
        "finding fingerprints in DRIVE_PR_BACKLOG_VERIFY_KEYS). " +
        "Do not run background tasks, edit files, commit, push, or arm another drive. " +
        `First run the round gate: ${script("drive-status")} ${pr} --json --once --no-count --backlog-verify ` +
        "and proceed only on ROUND_READY when work.backlogVerification.head equals DRIVE_PR_ROUND_TASK_DETAIL. " +
        "Verify only the fingerprints in DRIVE_PR_BACKLOG_VERIFY_KEYS against committed content, " +
        `post an answer only with the required pushed-sha and fixing/removal evidence (or the held-finding claim); leave inconclusive evidence unanswered. Use ${script("answer-summary-finding")} and end with ${script("round-report")}. ` +
        `Details: ${gate} section 0 and section 2.`
      );
  }
}

/**
 * Compact prompt for a non-review driver pass (`ci-repair`, `ci-diagnose`,
 * `conflict-resolve`, `backlog-verify`): routes directly to the task's own
 * skill (or no skill at all for `backlog-verify`) plus a compact pass footer
 * rather than loading the review-round `drive-pr/SKILL.md`.
 */
export function repairPassPrompt(
  vendor: HarnessName | null,
  task: RepairTask,
  pr: number | string,
  options: {
    botsOnly?: boolean;
    repairSkill?: string;
  } = {},
): string {
  const invocation = repairSkillInvocation(task, options.repairSkill);
  const role = repairPassRole(task, pr, {
    botsOnly: options.botsOnly ?? true,
  });
  const prefix = vendor === null ? invocation : skillPrompt(vendor, invocation);
  return `${prefix} ${role}`;
}

const PR_AFTER_OPENING = new RegExp(
  `${PASS_ROLE_OPENING.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\d+)`,
);

/**
 * Rewrite a documented pass command's prompt for a non-review task so the
 * spawned pass does not load the review-round `drive-pr` skill solely to
 * branch at section 0. A custom command with no documented pass prompt is
 * returned unchanged.
 */
export function withRepairPassPrompt(
  argv: readonly string[],
  options: {
    task: RepairTask;
    pr: number | string;
    repairSkill?: string;
  },
): string[] {
  const out = [...argv];
  for (let i = out.length - 1; i >= 0; i--) {
    const word = out[i] as string;
    const harness = harnessOfProgram(argv[0]);
    if (!word.includes(PASS_ROLE_OPENING) || harness === null) continue;
    const pr =
      String(options.pr).trim() !== ""
        ? options.pr
        : (PR_AFTER_OPENING.exec(word)?.[1] ?? "");
    const botsOnly = word.includes("--bots-only");
    out[i] = repairPassPrompt(harness?.name ?? null, options.task, pr, {
      botsOnly,
      ...(options.repairSkill === undefined
        ? {}
        : { repairSkill: options.repairSkill }),
    });
    return out;
  }
  return out;
}
