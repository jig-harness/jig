/**
 * The `plan_epic` section of `.config/jig.yaml`, read through the shared
 * configuration reader (`shared/consumer.ts`), never from the file directly.
 */

import {
  readConfig,
  withSource,
} from "../../../../../../plugin/shared/consumer.ts";
import { JigError } from "../../../../../../plugin/shared/errors.ts";
import { opsCheckWords } from "../../../../../../plugin/shared/ops-check.ts";
import { isRecord } from "./model.ts";
import { parseSizePolicy } from "../../../../../../plugin/shared/drive/pr-policy.ts";
import type { SizeRange } from "../../../../../../plugin/shared/drive/size-budget.ts";

export const DEFAULT_MAX_PLAN_AGE_DAYS = 30;

/** The values of each `plan_epic.scope` setting (ADR-0031); the first is the default. */
export const SCOPE_CANDIDATES = ["propose", "report"] as const;
export const SCOPE_DESTINATIONS = ["follow_up_epic", "backlog"] as const;
export const SCOPE_SIGNS = [
  "both",
  "priority_rule",
  "outside_work",
  "none",
] as const;
/** The fixed values `plan_epic.scope.follow_up_type` accepts beside a mapping. */
export const SCOPE_FOLLOW_UP_TYPES = ["chosen"] as const;

/**
 * How strictly the planner applies the scope rule. No setting turns off the
 * approval of a move: that is not a field here.
 */
export interface PlanEpicScope {
  /** What the planner does with a candidate: propose its move, or only report it. */
  candidates: (typeof SCOPE_CANDIDATES)[number];
  /** Where a moved child goes. */
  destination: (typeof SCOPE_DESTINATIONS)[number];
  /** Which mechanical signs make a child a candidate beside the planning session's judgment. */
  signs: (typeof SCOPE_SIGNS)[number];
  /** The type of a follow-up epic: chosen when it is filed, or a fixed mapping from the original's type. */
  followUpType: "chosen" | Record<string, string>;
}

export const DEFAULT_SCOPE: PlanEpicScope = {
  candidates: "propose",
  destination: "follow_up_epic",
  signs: "both",
  followUpType: "chosen",
};

export interface PlanEpicSettings {
  /** The words of `plan_epic.ops_check_command`; `null` when the repository has none. */
  opsCheckCommand: string[] | null;
  /** Days after which `lint` calls a plan old. */
  maxPlanAgeDays: number;
  /** `plan_epic.scope`: how strictly the planner proposes moving work an epic may not need. */
  scope: PlanEpicScope;
  /** `pull_requests.size_budget`, for warning when a child's size implies a pull request over it. */
  sizeBudget?: number | null;
  /** `pull_requests.size_ranges`, from the repository's merged history. */
  sizeRanges?: SizeRange[];
}

const KNOWN = new Set(["ops_check_command", "max_plan_age_days", "scope"]);
const SCOPE_KNOWN = [
  "candidates",
  "destination",
  "signs",
  "follow_up_type",
] as const;

/** A `plan_epic` setting that cannot be used, naming the field. */
class SettingError extends JigError<"plan-epic-setting"> {
  override name = "SettingError";
  constructor(reason: string) {
    super("plan-epic-setting", reason);
  }
}

/** The words of the ops check command, or null; throws on a value that names none. */
function commandWords(command: unknown): string[] | null {
  const words = opsCheckWords(command);
  if (!words.ok) throw new SettingError(words.failure.reason);
  return words.value;
}

function planAgeDays(value: unknown): number {
  const age = value ?? DEFAULT_MAX_PLAN_AGE_DAYS;
  if (typeof age !== "number" || !Number.isFinite(age) || age < 0)
    throw new SettingError(
      "plan_epic.max_plan_age_days must be a non-negative number",
    );
  return age;
}

/** One enumerated `plan_epic.scope` setting: its default when absent, or an error naming the field. */
function scopeChoice<T extends string>(
  field: string,
  value: unknown,
  allowed: readonly T[],
): T {
  if (value === undefined) return allowed[0] as T;
  if (
    typeof value !== "string" ||
    !(allowed as readonly string[]).includes(value)
  )
    throw new SettingError(
      `plan_epic.scope.${field} must be one of ${allowed.join(", ")}`,
    );
  return value as T;
}

/** `plan_epic.scope.follow_up_type`: `chosen`, or a mapping of the original epic's type to the follow-up's. */
function followUpType(value: unknown): PlanEpicScope["followUpType"] {
  if (
    value === undefined ||
    (SCOPE_FOLLOW_UP_TYPES as readonly unknown[]).includes(value)
  )
    return "chosen";
  const fail = () =>
    new SettingError(
      "plan_epic.scope.follow_up_type must be chosen or a mapping of an epic type to its follow-up's type, each a non-empty string",
    );
  if (!isRecord(value)) throw fail();
  const mapping: Record<string, string> = {};
  for (const [from, to] of Object.entries(value)) {
    if (from.trim() === "" || typeof to !== "string" || to.trim() === "")
      throw fail();
    mapping[from] = to;
  }
  return mapping;
}

function parseScope(value: unknown): PlanEpicScope {
  if (value === undefined || value === null) return DEFAULT_SCOPE;
  if (!isRecord(value))
    throw new SettingError("plan_epic.scope must be a mapping");
  for (const key of Object.keys(value))
    if (!(SCOPE_KNOWN as readonly string[]).includes(key))
      throw new SettingError(
        `plan_epic.scope.${key} is not a setting (known: ${SCOPE_KNOWN.join(", ")})`,
      );
  return {
    candidates: scopeChoice("candidates", value.candidates, SCOPE_CANDIDATES),
    destination: scopeChoice(
      "destination",
      value.destination,
      SCOPE_DESTINATIONS,
    ),
    signs: scopeChoice("signs", value.signs, SCOPE_SIGNS),
    followUpType: followUpType(value.follow_up_type),
  };
}

function parse(values: Record<string, unknown>): PlanEpicSettings {
  const section = values.plan_epic;
  if (section === undefined || section === null) {
    const policy = parseSizePolicy(values);
    return {
      opsCheckCommand: null,
      maxPlanAgeDays: DEFAULT_MAX_PLAN_AGE_DAYS,
      scope: DEFAULT_SCOPE,
      sizeBudget: policy.sizeBudget,
      sizeRanges: policy.sizeRanges,
    };
  }
  if (!isRecord(section)) throw new SettingError("plan_epic must be a mapping");
  for (const key of Object.keys(section))
    if (!KNOWN.has(key))
      throw new SettingError(
        `plan_epic.${key} is not a setting (known: ${[...KNOWN].join(", ")})`,
      );
  const policy = parseSizePolicy(values);
  return {
    opsCheckCommand: commandWords(section.ops_check_command),
    maxPlanAgeDays: planAgeDays(section.max_plan_age_days),
    scope: parseScope(section.scope),
    sizeBudget: policy.sizeBudget,
    sizeRanges: policy.sizeRanges,
  };
}

/** The planner's settings; an error names the file or variable that set the field at fault. */
export function planEpicSettings(
  values: Record<string, unknown> = readConfig(),
): PlanEpicSettings {
  try {
    return parse(values);
  } catch (error) {
    throw withSource(values, ["plan_epic", "pull_requests"], error);
  }
}
