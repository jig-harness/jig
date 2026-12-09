/**
 * The `plan_epic` section of `.config/jig.yaml`, read through the shared
 * configuration reader (`shared/consumer.ts`), never from the file directly.
 */

import { splitCommandWords } from "../../../../shared/command-words.ts";
import { readConfig, withSource } from "../../../../shared/consumer.ts";
import { JigError } from "../../../../shared/errors.ts";
import { isRecord } from "./model.ts";

export const DEFAULT_MAX_PLAN_AGE_DAYS = 30;

export interface PlanEpicSettings {
  /** The words of `plan_epic.ops_check_command`; `null` when the repository has none. */
  opsCheckCommand: string[] | null;
  /** Days after which `lint` calls a plan old. */
  maxPlanAgeDays: number;
}

const KNOWN = new Set(["ops_check_command", "max_plan_age_days"]);

/** A `plan_epic` setting that cannot be used, naming the field. */
class SettingError extends JigError<"plan-epic-setting"> {
  override name = "SettingError";
  constructor(reason: string) {
    super("plan-epic-setting", reason);
  }
}

/** The words of the ops check command, from a command line or a list of words. */
function commandWords(command: unknown): string[] {
  let words: string[];
  if (typeof command === "string") {
    const split = splitCommandWords(command);
    if (!split.ok)
      throw new SettingError(
        `plan_epic.ops_check_command has an ${split.failure.reason}`,
      );
    words = split.value;
  } else if (
    Array.isArray(command) &&
    command.every((w) => typeof w === "string")
  )
    words = command as string[];
  else
    throw new SettingError(
      "plan_epic.ops_check_command must be a command line or a list of words",
    );
  if (words.length === 0)
    throw new SettingError("plan_epic.ops_check_command must name a program");
  return words;
}

function planAgeDays(value: unknown): number {
  const age = value ?? DEFAULT_MAX_PLAN_AGE_DAYS;
  if (typeof age !== "number" || !Number.isFinite(age) || age < 0)
    throw new SettingError(
      "plan_epic.max_plan_age_days must be a non-negative number",
    );
  return age;
}

function parse(values: Record<string, unknown>): PlanEpicSettings {
  const section = values.plan_epic;
  if (section === undefined || section === null)
    return { opsCheckCommand: null, maxPlanAgeDays: DEFAULT_MAX_PLAN_AGE_DAYS };
  if (!isRecord(section)) throw new SettingError("plan_epic must be a mapping");
  for (const key of Object.keys(section))
    if (!KNOWN.has(key))
      throw new SettingError(
        `plan_epic.${key} is not a setting (known: ${[...KNOWN].join(", ")})`,
      );
  const command = section.ops_check_command;
  return {
    opsCheckCommand:
      command === undefined || command === null ? null : commandWords(command),
    maxPlanAgeDays: planAgeDays(section.max_plan_age_days),
  };
}

/** The planner's settings; an error names the file or variable that set the field at fault. */
export function planEpicSettings(
  values: Record<string, unknown> = readConfig(),
): PlanEpicSettings {
  try {
    return parse(values);
  } catch (error) {
    throw withSource(values, ["plan_epic"], error);
  }
}
