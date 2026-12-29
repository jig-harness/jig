/**
 * The driver's own refresh of the policy it judges by (`policy-base.ts`):
 * before every gate and every pass, and right before a signal it would send.
 *
 * A base that cannot be read stops the drive, but not at the first failed
 * call: a short outage is waited out, and so is a spent forge rate limit
 * whose caller can wait for the reset.
 */
import { ExitError, fail } from "../../../../../../../plugin/shared/cli.ts";
import { POLICY_UNREADABLE_VARIABLE } from "../../../../../../../plugin/shared/ci-repair-policy.ts";
import {
  POLICY_BASE_VARIABLE,
  POLICY_BOUND_VARIABLE,
} from "../../../../../../../plugin/shared/autonomy.ts";
import { sleep } from "../../../../../../../plugin/shared/drive/cli.ts";
import {
  changedDriveJudgmentFields,
  drivesStackedLayer,
  POLICY_INTEGRATION_BRANCH,
} from "../../../../../../../plugin/shared/drive/judgment-policy.ts";
import { type ForgeLimit, forgeLimitHeld } from "../forge-limit.ts";
import { validateDriveJudgmentPolicy } from "../judgment-policy.ts";
import { stopOnLimit } from "./forge-limit-wait.ts";
import { exportPolicyBase } from "./policy-base.ts";

/** The waits, in seconds, before a base that did not read is read again. */
const READ_AGAIN_AFTER = [2, 10, 30];

const POLICY_VARIABLES = [
  POLICY_BASE_VARIABLE,
  POLICY_BOUND_VARIABLE,
  POLICY_INTEGRATION_BRANCH,
  POLICY_UNREADABLE_VARIABLE,
];

/** The policy variables of the last valid policy this process read; never what it inherited. */
let lastValid: Map<string, string> | undefined;

function restoreLastPolicy(): void {
  for (const [name, value] of lastValid ?? []) process.env[name] = value;
}

const announcedFields = new Set<string>();

/** Say once which settings the pull request, or a layer below it, proposes to change. */
function announceChangedFields(): void {
  const changed = changedDriveJudgmentFields().filter(
    (field) => !announcedFields.has(field),
  );
  if (changed.length === 0) return;
  for (const field of changed) announcedFields.add(field);
  const [branch, stack] = drivesStackedLayer()
    ? ["integration branch", " or a layer below it"]
    : ["base", ""];
  console.error(
    `drive policy: using ${branch} values for settings changed by this pull request${stack}: ${changed.join(", ")}`,
  );
}

/**
 * Refresh the policy, reading the base again after a failure. Returns the
 * forge's spent rate limit when that is what refused the read, for a caller
 * that can wait for its reset; `null` once the policy is in force. Any other
 * lasting failure stops the drive.
 *
 * A failed refresh, and one that brought an invalid policy, leave the last
 * valid policy of this drive in place: the stop still has to release the CI
 * hold, whose label that policy names. No round is judged by it.
 */
export async function refreshDrivePolicy(
  pr: string,
  wait: (seconds: number) => Promise<unknown> = sleep,
): Promise<ForgeLimit | null> {
  for (let attempt = 0; ; attempt++) {
    const resolved = await exportPolicyBase(pr);
    if (!("error" in resolved)) break;
    const limit = forgeLimitHeld();
    const again = READ_AGAIN_AFTER[attempt];
    if (limit === null && again !== undefined) {
      console.error(
        `drive policy: ${resolved.error}; reading it again in ${again}s`,
      );
      await wait(again);
      continue;
    }
    restoreLastPolicy();
    if (limit !== null) return limit;
    fail(
      1,
      `drive policy cannot read the base configuration: ${resolved.error}`,
    );
  }
  try {
    validateDriveJudgmentPolicy();
  } catch (error) {
    restoreLastPolicy();
    throw error;
  }
  lastValid = new Map(
    POLICY_VARIABLES.map((name) => [name, process.env[name] ?? ""]),
  );
  announceChangedFields();
  return null;
}

/** Refresh the policy before a decision or a pass; a spent rate limit stops the drive until its reset. */
export async function announcePolicyBase(pr: string): Promise<void> {
  const limit = await refreshDrivePolicy(pr);
  if (limit !== null)
    throw new ExitError(
      stopOnLimit(pr, limit, "met while the drive read its base policy"),
    );
}
