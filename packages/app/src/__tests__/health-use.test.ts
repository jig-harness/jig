import { expect, test } from "bun:test";
import type {
  HealthUseModel,
  HealthUsePayload,
  HealthUsePeriod,
} from "@jig/protocol/health-use";
import { emptyReasons, share } from "../health-use-section.ts";
import { useDocument } from "./dom.ts";
import { NOW, scope } from "./fixtures.ts";
import { setup } from "./health-case.ts";

useDocument();

const DAY = 86_400_000;
const HOUR = 3_600_000;

const period = (
  busyMs: number,
  slots: number,
  days: number,
): HealthUsePeriod => ({
  sinceMs: NOW - days * DAY,
  busyMs,
  slotMs: slots * days * DAY,
  launches: 3,
  unmeasured: 0,
});

const model: HealthUseModel = {
  model: "flat-model",
  day: period(6 * HOUR, 2, 1),
  week: period(12 * HOUR, 2, 7),
  kinds: { pickup: 2, review: 1 },
  results: { completed: 3 },
  tokens: 2_500_000,
  tokenLaunches: 3,
};

const payload: HealthUsePayload = {
  grantRevision: scope.grantRevision,
  grantExpiresAtMs: scope.grantExpiresAtMs,
  scopeDigest: scope.scopeDigest,
  serverTimeMs: NOW,
  hosts: [
    {
      hostId: "a".repeat(32),
      label: "studio",
      slots: 2,
      busyNow: 1,
      usableSlots: 2,
      availableSlots: 1,
      limitedBy: null,
      reportedAtMs: NOW - 60_000,
      day: period(6 * HOUR, 2, 1),
      week: period(12 * HOUR, 2, 7),
      models: [model],
    },
    {
      hostId: "b".repeat(32),
      label: "spare",
      slots: 2,
      busyNow: 0,
      usableSlots: 1,
      availableSlots: 1,
      limitedBy: "accounts",
      reportedAtMs: NOW - 60_000,
      day: period(0, 2, 1),
      week: period(0, 2, 7),
      models: [],
    },
  ],
  hostsLeftOut: 0,
  withheld: false,
  waitingForHost: 0,
  waitingForApproval: 2,
};

test("a share never rounds a little use down to nothing", () => {
  expect(share(period(0, 2, 1))).toBe("0%");
  expect(share(period(60_000, 2, 1))).toBe("<1%");
  expect(share(period(12 * HOUR, 2, 1))).toBe("25%");
  expect(share({ ...period(0, 0, 1), slotMs: 0 })).toBe("No slot time yet");
});

test("empty slots are explained by limits, approvals and missing work", () => {
  expect(emptyReasons(payload)).toEqual([
    "1 slot on spare held back by account limits",
    "2 results finished, waiting for approval",
    "2 slots free: no work is waiting",
  ]);
  expect(
    emptyReasons({ ...payload, waitingForApproval: 0, waitingForHost: 4 }),
  ).toContain("2 slots free while 4 items wait for a machine");
  const [studio] = payload.hosts;
  if (!studio) throw new Error("Missing test host");
  expect(
    emptyReasons({
      ...payload,
      hosts: [studio],
      waitingForApproval: 0,
      waitingForHost: 1,
    }),
  ).toContain("1 slot free while 1 item waits for a machine");
});

test("unmeasured runs are counted in the singular and plural", async () => {
  const [studio, spare] = payload.hosts;
  if (!studio || !spare) throw new Error("Missing test hosts");
  const longWeek = period(12 * HOUR, 2, 7);
  using view = setup({
    fleetScope: "all",
    healthUse: async () => ({
      ...payload,
      hosts: [
        {
          ...studio,
          models: [{ ...model, week: { ...longWeek, unmeasured: 1 } }],
        },
        {
          ...spare,
          models: [
            {
              ...model,
              model: "second-model",
              week: { ...longWeek, unmeasured: 3 },
            },
          ],
        },
      ],
    }),
  });
  await view.settled();
  view.change({});
  await view.settled();
  const section = view.fleet.root.querySelector(".health-use");
  expect(section?.textContent).toContain(
    "1 run ended without a recorded end, so its time is not counted.",
  );
  expect(section?.textContent).toContain(
    "3 runs ended without a recorded end, so their time is not counted.",
  );
});

test("Health opens with slot use for the whole fleet, by host and model", async () => {
  using view = setup({ fleetScope: "all", healthUse: async () => payload });
  await view.settled();
  view.change({});
  await view.settled();
  const section = view.fleet.root.querySelector<HTMLElement>(".health-use");
  expect(section?.hidden).toBe(false);
  // The most important figure comes first on the page.
  expect(view.fleet.root.querySelector(".health-use h2")?.textContent).toBe(
    "1 of 4 slots busy now",
  );
  expect(section?.textContent).toContain(
    "Busy 6% of observed slot time in the last 24 hours, 2% over 7 days.",
  );
  expect(section?.textContent).toContain("Slot status");
  const row = section?.querySelector<HTMLDetailsElement>("details");
  expect(row?.querySelector("summary")?.textContent).toContain("flat-model");
  expect(row?.querySelector("meter")?.getAttribute("aria-label")).toBe(
    "Share of observed slot time busy in the last 24 hours",
  );
  expect(row?.textContent).toContain(
    "2.5M input and output tokens, from 3 of 3 runs.",
  );
});

test("a narrower scope and an older Hub show no slot use", async () => {
  using narrow = setup({ fleetScope: "owned", healthUse: async () => payload });
  await narrow.settled();
  expect(
    narrow.fleet.root.querySelector<HTMLElement>(".health-use")?.hidden,
  ).toBe(true);
  using partial = setup({
    fleetScope: "all",
    healthUse: async () => ({ ...payload, hosts: [], withheld: true }),
  });
  await partial.settled();
  partial.change({});
  await partial.settled();
  expect(
    partial.fleet.root.querySelector<HTMLElement>(".health-use")?.hidden,
  ).toBe(true);
  using older = setup({ fleetScope: "all" });
  await older.settled();
  older.change({});
  await older.settled();
  expect(
    older.fleet.root.querySelector<HTMLElement>(".health-use")?.hidden,
  ).toBe(true);
});

test("a host without a recent report is left out of the slots busy now", async () => {
  const [studio, spare] = payload.hosts;
  if (!studio || !spare) throw new Error("Missing test hosts");
  using view = setup({
    fleetScope: "all",
    healthUse: async () => ({
      ...payload,
      hosts: [studio, { ...spare, busyNow: null }],
      hostsLeftOut: 3,
    }),
  });
  await view.settled();
  view.change({});
  await view.settled();
  const section = view.fleet.root.querySelector(".health-use");
  expect(section?.querySelector("h2")?.textContent).toBe(
    "1 of 2 slots busy now",
  );
  expect(section?.textContent).toContain(
    "spare: no report in the last 5 minutes, so its slots are not counted",
  );
  expect(section?.textContent).toContain("3 smaller machines not listed.");
});

test("when every host is silent the current number is unknown", async () => {
  using view = setup({
    fleetScope: "all",
    healthUse: async () => ({
      ...payload,
      hosts: payload.hosts.map((host) => ({ ...host, busyNow: null })),
    }),
  });
  await view.settled();
  view.change({});
  await view.settled();
  expect(view.fleet.root.querySelector(".health-use h2")?.textContent).toBe(
    "Slots busy now unknown",
  );
});
