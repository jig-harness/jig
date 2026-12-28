// Scope: the owner's spend caps for metered accounts, as the configuration file
// writes them: decimal US dollars, held as whole micro-dollars.
import { isAccountBudgetName } from "@jig/protocol/contract";
import { isRecord } from "../../../../plugin/shared/guards.ts";
import type {
  ModelPrice,
  SpendCap,
  SpendCaps,
} from "../storage/launch-spend.ts";
import { exact, fail, list } from "./fields.ts";

const MICROS = 1_000_000;
/** More than any day or million tokens costs, and small enough to add up. */
const MOST_DOLLARS = 100_000;

function micros(value: unknown, field: string, least = 0): number {
  const match =
    typeof value === "string"
      ? /^(\d{1,6})(?:\.(\d{1,6}))?$/.exec(value)
      : null;
  if (!match) return fail(`Invalid ${field}`);
  const [, whole = "", fraction = ""] = match;
  const amount = Number(whole) * MICROS + Number(fraction.padEnd(6, "0"));
  return amount >= least && amount <= MOST_DOLLARS * MICROS
    ? amount
    : fail(`Invalid ${field}`);
}

function timeZone(value: unknown): string {
  if (value === undefined) return "UTC";
  if (typeof value === "string")
    try {
      return new Intl.DateTimeFormat("en", {
        timeZone: value,
      }).resolvedOptions().timeZone;
    } catch {
      // An unknown zone is a mistake like any other.
    }
  return fail("Invalid spendCaps timeZone");
}

function modelPrice(value: unknown): readonly [string, ModelPrice] {
  if (!isRecord(value)) return fail("Invalid spendCaps model");
  const { cacheRead, cacheWrite, ...required } = value;
  exact(required, ["model", "input", "output"]);
  const { model } = required;
  if (typeof model !== "string" || !/^[\x21-\x7e]{1,128}$/.test(model))
    return fail("Invalid spendCaps model");
  const input = micros(required.input, "spendCaps input price");
  const output = micros(required.output, "spendCaps output price");
  if (input + output === 0) return fail("Invalid spendCaps price");
  const cached = (price: unknown, field: string) =>
    price === undefined ? input : micros(price, `spendCaps ${field} price`);
  return [
    model,
    {
      input,
      output,
      cacheRead: cached(cacheRead, "cacheRead"),
      cacheWrite: cached(cacheWrite, "cacheWrite"),
    },
  ];
}

function accountCap(value: unknown): readonly [string, SpendCap] {
  if (!isRecord(value)) return fail("Invalid spendCaps");
  const { timeZone: zone, ...required } = value;
  exact(required, ["account", "daily", "perRun", "models"]);
  const { account } = required;
  if (!isAccountBudgetName(account)) return fail("Invalid spendCaps account");
  const dailyMicros = micros(required.daily, "spendCaps daily amount", 1);
  const perRunMicros = micros(required.perRun, "spendCaps perRun amount", 1);
  if (perRunMicros > dailyMicros)
    return fail("A spendCaps perRun amount is above its daily amount");
  return [
    account,
    {
      dailyMicros,
      perRunMicros,
      timeZone: timeZone(zone),
      prices: new Map(
        list(
          required.models,
          "spendCaps models",
          64,
          modelPrice,
          ([model]) => model,
        ),
      ),
    },
  ];
}

export const readSpendCaps = (value: unknown): SpendCaps =>
  value === undefined
    ? new Map()
    : new Map(list(value, "spendCaps", 64, accountCap, ([account]) => account));
