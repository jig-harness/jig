/** The fields every kind of machine-file account has: its name, its slots and the stages it serves. */
import { ok } from "../../shared/outcome.ts";
import { ACCOUNT_NAME } from "../../shared/address.ts";
import { accountStages, type ServedStage } from "./account-stages.ts";
import { type Checked, invalid, text } from "./machine-values.ts";

/** `accounts[i].name`: letters, digits, dot, dash or underscore. */
export function accountName(value: unknown, where: string): Checked<string> {
  const name = text(value, `${where}.name`);
  if (!name.ok) return name;
  return ACCOUNT_NAME.test(name.value)
    ? name
    : invalid(
        `${where}.name must be letters, digits, dot, dash or underscore: ${name.value}`,
      );
}

/** An account's `max_per_account` (default `maxPerAccount`) and `stages`, the account `name` named in a stage's reason. */
export function slotsAndStages(
  value: Record<string, unknown>,
  where: string,
  name: string,
  maxPerAccount: number,
): Checked<{ maxPerAccount: number; stages?: ServedStage[] }> {
  const slots = value.max_per_account ?? maxPerAccount;
  if (typeof slots !== "number" || !Number.isSafeInteger(slots) || slots < 0)
    return invalid(
      `${where}.max_per_account must be a non-negative whole number`,
    );
  const served = accountStages(value.stages, `${where}.stages (${name})`);
  if (!served.ok) return served;
  return ok({
    maxPerAccount: slots,
    ...(served.value === undefined ? {} : { stages: served.value }),
  });
}
