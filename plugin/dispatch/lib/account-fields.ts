/** The fields every kind of machine-file account has: its name, its slots, the stages and pickup tiers it serves, and whether it escalates repairs. */
import { ok } from "../../shared/outcome.ts";
import { ACCOUNT_NAME } from "../../shared/address.ts";
import { accountStages, type ServedStage } from "./account-stages.ts";
import { accountEscalation } from "./account-escalation.ts";
import { accountStageCaps, type StageCaps } from "./account-stage-caps.ts";
import { accountTiers, type Tier } from "./account-tiers.ts";
import { duration } from "./duration.ts";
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

/** An account's `pass_timeout` in whole seconds; absent or `null` is unset. */
function passTimeout(
  value: unknown,
  where: string,
  name: string,
): Checked<number | undefined> {
  if (value === undefined || value === null) return ok(undefined);
  const parsed = duration(value, `${where}.pass_timeout (${name})`);
  return parsed.ok
    ? ok(Math.floor(parsed.value / 1000))
    : invalid(parsed.failure.reason);
}

/** An account's `max_per_account` (default `maxPerAccount`), `stages`, `stage_caps`, `tiers`, `escalate_repairs` and `pass_timeout`, the account `name` named in reasons. */
export function slotsAndStages(
  value: Record<string, unknown>,
  where: string,
  name: string,
  maxPerAccount: number,
): Checked<{
  maxPerAccount: number;
  stages?: ServedStage[];
  stageCaps?: StageCaps;
  tiers?: Tier[];
  escalateRepairs?: boolean;
  passTimeoutSec?: number;
}> {
  const slots = value.max_per_account ?? maxPerAccount;
  if (typeof slots !== "number" || !Number.isSafeInteger(slots) || slots < 0)
    return invalid(
      `${where}.max_per_account must be a non-negative whole number`,
    );
  const served = accountStages(value.stages, `${where}.stages (${name})`);
  if (!served.ok) return served;
  const caps = accountStageCaps(
    value.stage_caps,
    `${where}.stage_caps (${name})`,
    slots,
  );
  if (!caps.ok) return caps;
  const tiers = accountTiers(value.tiers, `${where}.tiers (${name})`);
  if (!tiers.ok) return tiers;
  const escalates = accountEscalation(
    value.escalate_repairs,
    `${where}.escalate_repairs (${name})`,
  );
  if (!escalates.ok) return escalates;
  const timeout = passTimeout(value.pass_timeout, where, name);
  if (!timeout.ok) return timeout;
  return ok({
    maxPerAccount: slots,
    ...(served.value === undefined ? {} : { stages: served.value }),
    ...(caps.value === undefined ? {} : { stageCaps: caps.value }),
    ...(tiers.value === undefined ? {} : { tiers: tiers.value }),
    ...(escalates.value === undefined
      ? {}
      : { escalateRepairs: escalates.value }),
    ...(timeout.value === undefined ? {} : { passTimeoutSec: timeout.value }),
  });
}
