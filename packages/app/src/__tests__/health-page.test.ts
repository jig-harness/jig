import { expect, test } from "bun:test";
import type { HostCapacityEntry } from "@jig/protocol/contract";
import { ViewerError } from "../protocol.ts";
import { hostHref } from "../routes.ts";
import { useDocument } from "./dom.ts";
import { NOW } from "./fixtures.ts";
import { minute, repaintMs, setup, shared } from "./health-case.ts";

useDocument();

type View = ReturnType<typeof setup>;

const one = (view: View, selector: string) =>
  view.fleet.root.querySelector<HTMLElement>(selector);
const said = (view: View, selector: string) =>
  [...view.fleet.root.querySelectorAll(selector)].map(
    (node) => node.textContent,
  );

const fleet: HostCapacityEntry[] = [
  { ...shared, displayName: "First", totalSlots: 6, usedSlots: 4 },
  {
    ...shared,
    hostId: "e".repeat(32),
    displayName: "Second",
    totalSlots: 4,
    usedSlots: 2,
  },
  {
    ...shared,
    hostId: "f".repeat(32),
    displayName: "Third",
    status: "offline",
    lastSeenAtMs: NOW - 32 * minute,
  },
];

test("merges over time say that they are unknown, and draw no chart", async () => {
  const view = setup();
  try {
    await view.settled();
    expect(said(view, ".health-merged h2")).toEqual(["Unknown merged PRs"]);
    expect(said(view, ".health-readout li")).toEqual([
      "Average cycle · Unknown",
      "Agent hours · Unknown",
    ]);
    expect(one(view, ".health-bars")).toBeNull();
    expect(one(view, ".health-trends")?.hidden).toBe(true);
    expect(view.fleet.action.hidden).toBe(true);
  } finally {
    view.fleet.dispose();
  }
});

test("a viewer who may not read health gets none of its figures", async () => {
  const view = setup({ capabilities: ["work.read"] });
  try {
    await view.settled();
    expect(view.text()).toContain("Your access does not include fleet health.");
    expect(one(view, ".health-merged")?.hidden).toBe(true);
    expect(view.fleet.action.hidden).toBe(true);
    expect(said(view, ".health-fact")).toEqual([]);
    expect(said(view, ".host-report")).toEqual([]);
  } finally {
    view.fleet.dispose();
  }
});

test("the whole fleet's slots are summed, marked and listed by host", async () => {
  const view = setup({ fleetScope: "all", reply: () => ({ items: fleet }) });
  try {
    await view.settled();
    expect(said(view, ".capacity-sum")).toEqual(["6 / 10 slots in use"]);
    expect(
      [...view.fleet.root.querySelectorAll(".slot-marks span")].map((group) => [
        group.querySelectorAll(".used").length,
        group.querySelectorAll("i").length,
      ]),
    ).toEqual([
      [4, 6],
      [2, 4],
    ]);
    expect(view.text()).toContain(
      "Across 3 hosts. 1 offline, quarantined or revoked left out.",
    );
    expect(said(view, ".host-report")).toEqual([
      "FirstCurrent · 5m ago4 / 6 used",
      "SecondCurrent · 5m ago2 / 4 used",
      "ThirdOffline · 32m agoUnknown",
    ]);
    expect(said(view, ".health-fact h3")).toContain("Tokens over 24 hours");
  } finally {
    view.fleet.dispose();
  }
});

test("more slots than a person can count become one meter", async () => {
  const view = setup({
    fleetScope: "all",
    reply: () => ({ items: [{ ...shared, totalSlots: 41 }] }),
  });
  try {
    await view.settled();
    expect(one(view, ".slot-marks")).toBeNull();
    expect(said(view, ".capacity-sum")).toEqual(["12 / 41 slots in use"]);
  } finally {
    view.fleet.dispose();
  }
});

test("many small hosts become one meter too, for the gaps between them", async () => {
  const small = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      ...shared,
      hostId: `small-${index}`,
      usedSlots: 0,
      totalSlots: 1,
    }));
  for (const [count, marked] of [
    [20, true],
    [21, false],
  ] as const) {
    const view = setup({
      fleetScope: "all",
      reply: () => ({ items: small(count) }),
    });
    try {
      await view.settled();
      expect(said(view, ".capacity-sum")).toEqual([
        `0 / ${count} slots in use`,
      ]);
      expect(one(view, ".slot-marks") !== null).toBe(marked);
    } finally {
      view.fleet.dispose();
    }
  }
});

test("a fleet that is all offline says how many hosts are left out", async () => {
  const view = setup({
    fleetScope: "all",
    reply: () => ({ items: fleet.slice(2) }),
  });
  try {
    await view.settled();
    expect(said(view, ".health-capacity .health-figure")).toEqual([
      "Unknown load",
    ]);
    expect(view.text()).toContain(
      "1 offline, quarantined or revoked left out.",
    );
  } finally {
    view.fleet.dispose();
  }
});

test("hosts without slots take no space in the slot marks", async () => {
  const empty = Array.from({ length: 39 }, (_, index) => ({
    ...shared,
    hostId: `empty-${index}`,
    totalSlots: 0,
    usedSlots: 0,
  }));
  const view = setup({
    fleetScope: "all",
    reply: () => ({
      items: [...empty, { ...shared, totalSlots: 1, usedSlots: 1 }],
    }),
  });
  try {
    await view.settled();
    expect(said(view, ".capacity-sum")).toEqual(["1 / 1 slots in use"]);
    expect(said(view, ".slot-marks span")).toHaveLength(1);
  } finally {
    view.fleet.dispose();
  }
});

test("a viewer of part of the fleet gets no sum, and no host's share as its load", async () => {
  const view = setup({ reply: () => ({ items: fleet.slice(0, 2) }) });
  try {
    await view.settled();
    expect(said(view, ".health-capacity .health-figure")).toEqual([
      "Unknown load",
    ]);
    expect(one(view, ".slot-marks")).toBeNull();
    expect(said(view, ".host-report")).toEqual([
      "FirstCurrent · 5m ago",
      "SecondCurrent · 5m ago",
    ]);
    expect(said(view, ".health-fact h3")).not.toContain("Tokens over 24 hours");
  } finally {
    view.fleet.dispose();
  }
});

test("a host's report opens it, and leads back to all of them", async () => {
  const view = setup({ fleetScope: "all", reply: () => ({ items: fleet }) });
  try {
    await view.settled();
    const link = () => one(view, "a.host-report")?.getAttribute("href");
    expect(link()).toBe(hostHref(shared.hostId));
    view.change({}, undefined, shared.hostId);
    await view.settled();
    expect(said(view, ".host-report")).toHaveLength(1);
    expect(link()).toBe(hostHref(undefined));
    expect(said(view, ".health-heading .eyebrow")).toEqual(["One host"]);
    expect(said(view, ".capacity-sum")).toEqual(["4 / 6 slots in use"]);
  } finally {
    view.fleet.dispose();
  }
});

test("a Hub that does not serve capacity is said in words, and asked again seldom", async () => {
  const view = setup({
    fleetScope: "all",
    reply: () => Promise.reject(new ViewerError("not-found")),
  });
  try {
    await view.settled();
    expect(said(view, ".health-capacity .notice")).toEqual([
      "The Hub does not report its hosts’ capacity yet.",
    ]);
    expect(one(view, ".host-results")?.hidden).toBe(true);
    const asked = view.asked.length;
    view.change({ now: NOW + 2 * repaintMs });
    await view.settled();
    expect(view.asked).toHaveLength(asked);
    view.change({ now: NOW + 20 * repaintMs });
    await view.settled();
    expect(view.asked).toHaveLength(asked + 1);
  } finally {
    view.fleet.dispose();
  }
});

test("a card with nothing to count says zero only when the Hub reported it", async () => {
  const figures = async (options: Parameters<typeof setup>[0]) => {
    const view = setup(options);
    try {
      await view.settled();
      return said(view, ".health-fact .health-figure");
    } finally {
      view.fleet.dispose();
    }
  };
  const holds = (complete: boolean) => ({
    health: { hubCircuitBreakers: { complete, holds: [] } },
  });
  expect(await figures(holds(true))).toEqual(["0", "0", "0"]);
  // A hold that cannot be read says nothing against the list of sources.
  expect(await figures(holds(false))).toEqual(["Unknown", "0", "0"]);
  // A Hub that never looks at its sources sends an empty list as well.
  expect(await figures({})).toEqual(["Unknown", "Unknown", "0"]);
  expect(
    await figures({ health: { degradedSources: ["tracker-feed"] } }),
  ).toEqual(["Unknown", "1", "0"]);
  expect(await figures({ capabilities: ["work.read", "fleet.read"] })).toEqual([
    "Unknown",
    "Unknown",
    "Unknown",
  ]);
});
