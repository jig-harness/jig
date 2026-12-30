/**
 * The change areas a pull request's files touch, as the follow-up's policy
 * branch classifies them: a preview's working tree decides nothing.
 */
import {
  shellArgv,
  validationPlanCommand,
} from "../../../../../../plugin/shared/drive/overlay.ts";
import {
  run,
  type RunOptions,
  type RunResult,
} from "../../../../../../plugin/shared/proc.ts";
import { runSibling } from "../../self.ts";
import { areasFromPlan, type ChangeAreas } from "./facts.ts";

const AREAS_TIMEOUT_SEC = 120;

/** Runs the command that resolves changed files to change areas, and says what to call it. */
async function resolvedAreas(
  options: RunOptions,
  policyCommit: string,
): Promise<{ r: RunResult; by: string }> {
  const command = validationPlanCommand({ workingTree: true });
  if (command !== undefined)
    return {
      r: await run(shellArgv(command), options),
      by: "drive.validation_plan_command",
    };
  return {
    r: await runSibling(
      "change-areas",
      "resolve",
      [
        "--files",
        "-",
        "--format",
        "json",
        "--no-validation",
        "--base",
        policyCommit,
      ],
      options,
    ),
    by: "the change-areas resolver",
  };
}

/**
 * The change areas `files` touch: from the repository's validation plan
 * command (`drive.validation_plan_command`) where it names one, as a drive
 * reads them, else from the change-areas skill's resolver, which reads the
 * catalog and its fields at `policyCommit`, never from the working tree.
 */
export async function changeAreasOf(
  dir: string,
  files: string[],
  policyCommit: string,
): Promise<ChangeAreas> {
  const { r, by } = await resolvedAreas(
    {
      cwd: dir,
      stdin: `${files.join("\n")}\n`,
      timeoutSec: AREAS_TIMEOUT_SEC,
    },
    policyCommit,
  );
  if (r.code === 0) return areasFromPlan(r.stdout, by);
  const said = (r.stderrTail || r.stderr).trim().split("\n")[0] ?? "";
  return { known: false, reason: `${by} exited ${r.code}: ${said}` };
}
