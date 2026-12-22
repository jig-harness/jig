import { expect, test } from "bun:test";
import type {
  DeliveryStageFigures,
  HealthDeliveriesPayload,
} from "@jig/protocol/delivered-usage";
import { spreadText } from "../delivered-usage-section.ts";
import { until, useDocument } from "./dom.ts";
import { scope } from "./fixtures.ts";
import { minute, setup } from "./health-case.ts";

useDocument();

const none = {
  attempts: null,
  inputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  outputTokens: null,
  totalTokens: null,
  modelCalls: null,
  calledChanges: 0,
};

const stage = (
  name: DeliveryStageFigures["stage"],
  deliveries: number,
  complete: number,
  rest: Partial<DeliveryStageFigures> = {},
): DeliveryStageFigures => ({
  stage: name,
  deliveries,
  complete,
  ...none,
  ...rest,
});

const payload: HealthDeliveriesPayload = {
  ...scope,
  days: 14,
  covers: ["example/app"],
  withheld: 1,
  beyondKept: 2,
  stages: [
    stage("pickup", 3, 2, {
      totalTokens: { median: 1_160_000, min: 900_000, max: 2_400_000 },
      outputTokens: { median: 12_000, min: 12_000, max: 12_000 },
      modelCalls: { median: 40, min: 31, max: 52 },
      calledChanges: 1,
    }),
    stage("repair", 1, 1, {
      totalTokens: { median: 525_000, min: 525_000, max: 525_000 },
    }),
    stage("follow-up", 0, 0),
    stage("all", 3, 1, {
      totalTokens: { median: 1_685_000, min: 1_685_000, max: 1_685_000 },
    }),
  ],
  recent: [],
};

const rowsOf = (root: HTMLElement) =>
  [...root.querySelectorAll(".deliveries-table tbody tr")].map((row) =>
    [...row.children].map((cell) => cell.textContent),
  );

test("a median keeps its range, and no complete change shows a dash, never zero", () => {
  expect(spreadText({ median: 1_160_000, min: 900_000, max: 2_400_000 })).toBe(
    "1.2M (900K–2.4M)",
  );
  expect(spreadText({ median: 4, min: 4, max: 4 })).toBe("4");
  expect(spreadText(null)).toBe("–");
});

test("Health shows tokens per delivered change by stage, with how many were complete", async () => {
  const asked: (7 | 14)[] = [];
  const view = setup({
    healthDeliveries: async (days) => {
      asked.push(days);
      return payload;
    },
  });
  const card = () =>
    view.fleet.root.querySelector<HTMLElement>(".health-deliveries");
  await until(() => !!card()?.querySelector(".deliveries-table"));
  expect(asked).toEqual([14]);
  expect(card()?.hidden).toBe(false);
  expect(card()?.querySelector("h2")?.textContent).toBe(
    "1.7M tokens per delivered change",
  );
  expect(rowsOf(view.fleet.root)).toEqual([
    ["Pickup", "2 of 3", "1.2M (900K–2.4M)", "12K", "40 (31–52) · 1 of 2"],
    ["Repair rounds", "1 of 1", "525K", "–", "–"],
    ["Follow-ups", "0 of 0", "–", "–", "–"],
    ["Whole change", "1 of 3", "1.7M", "–", "–"],
  ]);
  expect(view.text()).toContain(
    "2 of 3 changes had an attempt without complete counts; they are left out of the figures.",
  );
  expect(view.text()).toContain(
    "1 withheld: they rest on repositories outside your access.",
  );
  expect(view.text()).toContain(
    "2 left out: an attempt began before the 28 days of evidence the Hub keeps.",
  );
  view.fleet.dispose();
});

test("a Hub that does not count delivered changes shows no card", async () => {
  const view = setup();
  await until(() => view.healthDeliveries.mock.calls.length > 0);
  await view.settled();
  await until(
    () =>
      view.fleet.root.querySelector<HTMLElement>(".health-deliveries")
        ?.hidden === true,
  );
  expect(view.healthDeliveries).toHaveBeenCalledTimes(1);
  view.fleet.dispose();
});

test("Health keeps the reader's place when delivered figures change", async () => {
  let latest = payload;
  const view = setup({ healthDeliveries: async () => latest });
  document.body.append(view.fleet.root);
  try {
    const region = () =>
      view.fleet.root.querySelector<HTMLElement>(".deliveries-scroll");
    await until(() => !!region()?.querySelector("table"));
    const scroller = region();
    if (!scroller) throw new Error("Missing delivered figures");
    scroller.focus();
    scroller.scrollLeft = 120;
    latest = {
      ...payload,
      stages: payload.stages.map((figures) =>
        figures.stage === "all"
          ? {
              ...figures,
              totalTokens: {
                min: 2_500_000,
                median: 2_500_000,
                max: 2_500_000,
              },
            }
          : figures,
      ),
    };
    view.elapse(minute);
    view.change({});
    await until(() => view.text().includes("2.5M tokens per delivered change"));
    expect(region()).toBe(scroller);
    expect(document.activeElement).toBe(scroller);
    expect(scroller.scrollLeft).toBe(120);
  } finally {
    view.fleet.dispose();
  }
});

test("a viewer without Health access is not asked for delivered changes", async () => {
  const view = setup({ capabilities: ["work.read"] });
  await view.settled();
  expect(view.healthDeliveries).not.toHaveBeenCalled();
  expect(
    view.fleet.root.querySelector<HTMLElement>(".health-deliveries")?.hidden,
  ).toBe(true);
  view.fleet.dispose();
});
