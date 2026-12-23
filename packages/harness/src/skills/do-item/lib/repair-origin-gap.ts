/**
 * Warn when bug-type work is a repair whose branch commits carry no
 * `Repair-Origin` statement. `unknown` is accepted, and nothing is refused:
 * the plan reports the missing statement and the three values.
 */
import { git } from "../../../../../../plugin/shared/drive/proc.ts";
import { JigError } from "../../../../../../plugin/shared/errors.ts";
import {
  checkRepairOrigin,
  REPAIR_ORIGIN_GUIDANCE,
} from "../../../../../../plugin/shared/repair-origin.ts";
import { deriveType, typeSettings } from "../determine_type.ts";

/** What the check reads of the issue JSON. */
export interface RepairOriginIssue {
  labels: string[];
  title: string | null;
  type: string | null;
  nativeType: string | null;
}

const errorText = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

export async function checkRepairOriginStatement(
  root: string,
  baseRef: string,
  issueJson: RepairOriginIssue | null,
  warnings: string[],
): Promise<void> {
  if (issueJson === null) return;
  let workType: string;
  try {
    const { workTypes, titleConvention } = typeSettings();
    const verdict = await deriveType(
      {
        type: issueJson.type,
        labels: issueJson.labels,
        title: issueJson.title ?? "",
        nativeType: issueJson.nativeType,
      },
      workTypes,
      titleConvention,
    );
    workType = verdict.type;
  } catch (e) {
    throw new JigError(
      "work-type-unreadable",
      `could not derive the issue's work type: ${errorText(e)}`,
    );
  }
  if (workType !== "bug") return;
  // Follow only first-parent commits so foreign work merged into the branch
  // does not supply or conflict with this change's Repair-Origin statement.
  const logged = await git(
    [
      "-C",
      root,
      "log",
      "--first-parent",
      "--format=%B%x00",
      `${baseRef}..HEAD`,
    ],
    { stderr: "pipe" },
  );
  if (logged.code !== 0)
    throw new JigError(
      "repair-origin-unreadable",
      `could not read the branch's commits to check the Repair-Origin statement (git log exited ${logged.code}${logged.stderrTail.trim() === "" ? "" : `: ${logged.stderrTail.trim()}`})`,
    );
  const messages = logged.stdout
    .split("\0")
    .map((message) => message.trim())
    .filter((message) => message !== "");
  const report = checkRepairOrigin(messages);
  for (const problem of report.problems) warnings.push(problem.message);
  if (!report.stated)
    warnings.push(
      `this bug-type pull request is a repair with no Repair-Origin statement in its commits; ${REPAIR_ORIGIN_GUIDANCE}`,
    );
}
