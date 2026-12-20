/**
 * An account's `stage_caps`: the most slots each launching stage may hold on
 * it. What admission does with them lives in the dispatcher.
 */
import { isMapping } from "../../../../../plugin/shared/config-layers.ts";
import { ok } from "../../../../../plugin/shared/outcome.ts";
import {
  aliasHint,
  canonicalStage,
  repeatedStage,
} from "../../../../../plugin/shared/stage-aliases.ts";
import { SERVED_STAGES, type ServedStage } from "./stages.ts";
import { type Checked, invalid } from "./values.ts";

/** The configured cap per launching stage; a stage left out has none. */
export type StageCaps = Partial<Record<ServedStage, number>>;

const KNOWN = SERVED_STAGES.join(", ");

/**
 * An account's `stage_caps`: absent or `null` is none; else a mapping from
 * distinct launching stages to whole numbers within `maxPerAccount`.
 */
export function accountStageCaps(
  value: unknown,
  where: string,
  maxPerAccount: number,
): Checked<StageCaps | undefined> {
  if (value === undefined || value === null) return ok(undefined);
  if (!isMapping(value))
    return invalid(
      `${where} must be a mapping from a launching stage (${KNOWN}) to a non-negative whole number`,
    );
  const caps: StageCaps = {};
  const written = new Map<string, string>();
  for (const [name, cap] of Object.entries(value)) {
    const stage = canonicalStage(name);
    if (!(SERVED_STAGES as readonly string[]).includes(stage))
      return invalid(
        `${where} names an unknown stage ${name}: a cap applies to ${KNOWN}${aliasHint()}`,
      );
    const earlier = written.get(stage);
    if (earlier !== undefined)
      return invalid(repeatedStage(where, earlier, name));
    written.set(stage, name);
    if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 0)
      return invalid(`${where}.${name} must be a non-negative whole number`);
    if (maxPerAccount > 0 && cap > maxPerAccount)
      return invalid(
        `${where}.${name} is ${cap}, above the account's max_per_account of ${maxPerAccount}`,
      );
    caps[stage as ServedStage] = cap;
  }
  return ok(Object.keys(caps).length === 0 ? undefined : caps);
}
