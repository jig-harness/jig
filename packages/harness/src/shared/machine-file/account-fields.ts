/** The fields every kind of machine-file account has: its name, its slots, the stages and pickup tiers it serves, and whether it escalates repairs. */
import { ok } from "../../../../../plugin/shared/outcome.ts";
import { ACCOUNT_NAME } from "../../../../../plugin/shared/address.ts";
import { accountStages, type ServedStage } from "./stages.ts";
import { accountEscalation } from "./escalation.ts";
import { accountStageCaps, type StageCaps } from "./stage-caps.ts";
import { accountTiers, type Tier } from "./tiers.ts";
import { duration } from "../duration.ts";
import { type Checked, invalid, text } from "./values.ts";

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

/** An account's `reserve_for_workers`: absent, or a non-negative whole number no greater than `max` when `max` is above 0 (a zero `max_per_account` holds the account). */
function reserveForWorkers(
  value: unknown,
  where: string,
  max: number,
): Checked<number | undefined> {
  if (value === undefined) return ok(undefined);
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    return invalid(
      `${where}.reserve_for_workers must be a non-negative whole number`,
    );
  return max > 0 && value > max
    ? invalid(
        `${where}.reserve_for_workers must not exceed max_per_account (${max})`,
      )
    : ok(value === 0 ? undefined : value);
}

/**
 * An account's `max_per_account` (default `maxPerAccount`),
 * `reserve_for_workers` (default 0), `stages`, `stage_caps`, `tiers`,
 * `escalate_repairs` and `pass_timeout`, the account `name` named in reasons.
 */
export function slotsAndStages(
  value: Record<string, unknown>,
  where: string,
  name: string,
  maxPerAccount: number,
): Checked<{
  maxPerAccount: number;
  reserveForWorkers?: number;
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
  const reserve = reserveForWorkers(value.reserve_for_workers, where, slots);
  if (!reserve.ok) return reserve;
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
    ...(reserve.value === undefined
      ? {}
      : { reserveForWorkers: reserve.value }),
    ...(served.value === undefined ? {} : { stages: served.value }),
    ...(caps.value === undefined ? {} : { stageCaps: caps.value }),
    ...(tiers.value === undefined ? {} : { tiers: tiers.value }),
    ...(escalates.value === undefined
      ? {}
      : { escalateRepairs: escalates.value }),
    ...(timeout.value === undefined ? {} : { passTimeoutSec: timeout.value }),
  });
}
