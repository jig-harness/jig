import { expect, test } from "bun:test";
import { readSpendCaps } from "../spend-caps.ts";

const model = { model: "vendor/model-a", input: "0.60", output: "2.2" };
const cap = {
  account: "Cedar",
  daily: "10.00",
  perRun: "2.50",
  models: [model],
};

test("a Hub without the setting has no caps", () => {
  expect(readSpendCaps(undefined).size).toBe(0);
});

test("amounts are held as whole micro-dollars", () => {
  const price = { input: 600_000, output: 2_200_000 };
  expect(readSpendCaps([cap]).get("Cedar")).toEqual({
    dailyMicros: 10_000_000,
    perRunMicros: 2_500_000,
    timeZone: "UTC",
    // A price for cached tokens that is not given is that of new input.
    prices: new Map([
      ["vendor/model-a", { ...price, cacheRead: 600_000, cacheWrite: 600_000 }],
    ]),
  });
  const cached = { ...model, cacheRead: "0.000001", cacheWrite: "0" };
  const other = {
    ...cap,
    account: "Birch",
    timeZone: "Europe/Amsterdam",
    models: [cached],
  };
  expect(readSpendCaps([cap, other]).get("Birch")).toMatchObject({
    timeZone: "Europe/Amsterdam",
    prices: new Map([
      ["vendor/model-a", { ...price, cacheRead: 1, cacheWrite: 0 }],
    ]),
  });
});

test("a setting that could let spending pass is refused", () => {
  const { daily: _, ...undated } = cap;
  for (const wrong of [
    {},
    [],
    [null],
    [undated],
    [cap, cap],
    [{ ...cap, extra: 1 }],
    [{ ...cap, account: "" }],
    [{ ...cap, timeZone: "Mars/Base" }],
    [{ ...cap, models: [] }],
    [{ ...cap, models: [model, model] }],
    [{ ...cap, models: [{ ...model, model: "two words" }] }],
    [{ ...cap, models: [{ ...model, input: "0", output: "0" }] }],
    [{ ...cap, models: [{ ...model, cacheread: "1" }] }],
    [{ ...cap, perRun: "10.01" }],
    ...["0", "-1", "1.2345678", "1e3", "$5", " 5", "", 5, "999999"].map(
      (daily) => [{ ...cap, daily }],
    ),
    ...["0", "abc", 2].map((perRun) => [{ ...cap, perRun }]),
  ])
    expect(() => readSpendCaps(wrong)).toThrow();
});
