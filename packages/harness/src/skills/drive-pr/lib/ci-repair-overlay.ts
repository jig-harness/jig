/**
 * The configuration a CI-repair delegate reads: the repair skill it is told
 * to load and the policy its routing comes from.
 */
import { ciRepairPolicySource } from "../../../../../../plugin/shared/ci-repair-policy.ts";
import { ciRepairSettings } from "../../../../../../plugin/shared/ci-status.ts";
import { configSource } from "../../../../../../plugin/shared/consumer.ts";
import { DecodeError } from "../../../../../../plugin/shared/guards.ts";
import {
  attempt,
  ok,
  type Outcome,
} from "../../../../../../plugin/shared/outcome.ts";
import { readOptionalOverlay } from "../../../../../../plugin/shared/drive/overlay.ts";

/**
 * Configuration that controls a CI-repair delegate.  A driver reads the
 * repository layer of this control-plane choice from its reviewed base
 * snapshot (`shared/ci-repair-policy.ts`): the pull request it repairs must
 * not select its own repair skill or model.  The user and environment
 * layers still apply above that snapshot.  Outside a driver, retain the
 * ordinary working-tree configuration used by a manual repair.
 */
export function ciRepairPolicyOverlay(): Record<string, unknown> {
  const source = ciRepairPolicySource();
  if (source.from === "working-tree") return readOptionalOverlay();
  if (source.from === "trusted") return source.values;
  throw new DecodeError(
    configSource("routing.subagents.ci_repair"),
    "$.routing.subagents.ci_repair",
    `the ${source.branch} branch's configuration cannot be read (${source.reason})`,
  );
}

/**
 * `ci.repair_skill`: the skill a CI-repair pass is told to load before it
 * repairs, `undefined` when the repository names none; a failure when the
 * configuration cannot be read or the name is not a skill's.
 */
export function ciRepairSkillSetting(
  overlay: () => Record<string, unknown> = readOptionalOverlay,
): Outcome<string | undefined> {
  const config = attempt("invalid-config", "the configuration", () =>
    overlay(),
  );
  if (!config.ok) return config;
  const read = ciRepairSettings(config.value);
  return read.ok ? ok(read.value.repairSkill) : read;
}
