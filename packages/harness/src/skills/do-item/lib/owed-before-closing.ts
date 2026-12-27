/**
 * The guard of a post-merge move to `done`: whether an operator step of the
 * issue is still owed. `do-item`, `followup` and `work-batch` close a merged
 * issue through `tracker transition <KEY> done --post-merge`, so all of them
 * keep the Hub's rule (`plugin/shared/operator-steps.ts`).
 */
import { run } from "../../../../../../plugin/shared/proc.ts";
import { closingAnswer } from "../../../../../../plugin/shared/operator-steps.ts";
import {
  opsCheckFrom,
  type OpsRunner,
  runOpsCheck,
} from "../../../../../../plugin/shared/ops-check.ts";
import { JigError } from "../../../../../../plugin/shared/outcome.ts";
import {
  CLOSED_STATE_TYPES,
  type Tracker,
} from "../../../../../../plugin/shared/tracker/port.ts";

class OpsCheckConfigError extends JigError<"invalid-ops-check"> {
  override name = "OpsCheckConfigError";
  constructor(reason: string) {
    super("invalid-ops-check", reason);
  }
}

/** A refused close: why, where the issue parks instead, and its open steps. */
export interface RefusedClose {
  refused: string;
  moveTo: "ops_pending";
  steps: readonly string[];
}

/**
 * Why `key` may not move to `done` after its merge, or `null` when it may. An
 * issue that is closed already is left as it is, since nothing reopens it only
 * to park it. One that cannot be found is left to the move itself to report.
 */
export async function owedBeforeClosing(
  tracker: Pick<Tracker, "getIssue">,
  key: string,
  overlay: Record<string, unknown>,
  manualOpsLabel: string,
  runner: OpsRunner = run,
): Promise<RefusedClose | null> {
  const words = opsCheckFrom(overlay.plan_epic);
  if (!words.ok) throw new OpsCheckConfigError(words.failure.reason);
  const command = words.value;
  const issue = await tracker.getIssue(key);
  if (
    issue === null ||
    (CLOSED_STATE_TYPES as readonly string[]).includes(issue.state.type)
  )
    return null;
  const answer = await closingAnswer(
    {
      labels: issue.labels,
      body: issue.description,
      labelsIncomplete: issue.labelsIncomplete === true,
      bodyIncomplete: issue.descriptionIncomplete === true,
    },
    manualOpsLabel,
    command === null
      ? undefined
      : () => runOpsCheck(command, issue.identifier, runner),
  );
  return answer.closes
    ? null
    : {
        refused: `${key} may still owe an operator step, so it does not close: ${answer.why}`,
        moveTo: "ops_pending",
        steps: answer.steps,
      };
}
