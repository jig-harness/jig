import { expect, test } from "bun:test";
import type {
  HealthCachingPayload,
  ModelCaching,
} from "@jig/protocol/cache-use";
import { cachedShare } from "../caching-section.ts";
import { until, useDocument } from "./dom.ts";
import { scope } from "./fixtures.ts";
import { setup } from "./health-case.ts";

useDocument();

const model = (rest: Partial<ModelCaching>): ModelCaching => ({
  provider: "anthropic",
  model: "model-a",
  runs: 40,
  statedRuns: 40,
  cachedTokens: 9_600_000,
  freshTokens: 400_000,
  calledRuns: 40,
  calls: 200,
  calledFreshTokens: 400_000,
  watchedRuns: 40,
  losingRuns: 2,
  losses: 3,
  ...rest,
});

const payload: HealthCachingPayload = {
  ...scope,
  sinceMs: 0,
  withheld: false,
  modelsLeftOut: 1,
  models: [
    model({}),
    model({
      provider: "google",
      model: "model-b",
      runs: 1_200,
      statedRuns: 1_000,
      cachedTokens: 0,
      freshTokens: 2_000_000,
      calledRuns: 0,
      calls: 0,
      calledFreshTokens: 0,
      watchedRuns: 0,
      losingRuns: 0,
      losses: 0,
    }),
    model({
      model: "model-c",
      calledRuns: 10,
      calls: 10,
      calledFreshTokens: 9_000,
      watchedRuns: 10,
      losingRuns: 0,
      losses: 0,
    }),
  ],
};

const card = (root: HTMLElement) =>
  root.querySelector<HTMLElement>(".health-caching");
const rowsOf = (root: HTMLElement) =>
  [...root.querySelectorAll(".caching-table tbody tr")].map((row) =>
    [...row.children].map((cell) => cell.textContent),
  );

test("a share is never rounded up to all, and none was measured is a dash", () => {
  const share = (cachedTokens: number, freshTokens: number) =>
    cachedShare([{ cachedTokens, freshTokens }]);
  expect(share(999_999, 1)).toBe("99.9%");
  expect(share(5, 0)).toBe("100%");
  expect(share(0, 5)).toBe("0%");
  expect(share(0, 0)).toBe("–");
});

test("Health shows what came from the prompt cache by model, and how often it was lost", async () => {
  using view = setup({
    fleetScope: "all",
    healthCaching: async () => payload,
  });
  const { root } = view.fleet;
  await until(() => rowsOf(root).length > 0);
  expect(card(root)?.hidden).toBe(false);
  expect(card(root)?.querySelector("h2")?.textContent).toBe(
    "87.2% of input read from cache",
  );
  expect(rowsOf(root)).toEqual([
    ["model-aanthropic", "40", "96%", "2K", "3 in 2 of 40"],
    ["model-bgoogle", "1,000 of 1,200", "0%", "–", "–"],
    ["model-canthropic", "40", "96%", "900 · 10 of 40", "0 · 10 of 40"],
  ]);
  expect(view.text()).toContain(
    "Cache lost: how often, in how many of the runs",
  );
  expect(view.text()).toContain("Models with less input, not listed: 1");
});

test("no card is shown where the figures are not the viewer's or do not exist", async () => {
  using narrow = setup({
    fleetScope: "owned",
    healthCaching: async () => payload,
  });
  await narrow.settled();
  expect(narrow.healthCaching).not.toHaveBeenCalled();
  expect(card(narrow.fleet.root)?.hidden).toBe(true);

  for (const healthCaching of [
    undefined,
    async () => ({ ...payload, models: [], withheld: true }),
    async () => ({ ...payload, models: [], modelsLeftOut: 0 }),
  ]) {
    using view = setup({
      fleetScope: "all",
      ...(healthCaching ? { healthCaching } : {}),
    });
    await until(() => view.healthCaching.mock.calls.length > 0);
    await view.settled();
    expect(card(view.fleet.root)?.hidden).toBe(true);
  }
});
