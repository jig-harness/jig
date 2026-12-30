import { expect, spyOn, test } from "bun:test";
import type { HostCapacityEntry } from "@jig/protocol/contract";
import {
  emptyHolds,
  fleetTotals,
  type Hold,
  holdTiming,
  reported,
  tallyText,
} from "../health-model.ts";
import { ViewerError } from "../protocol.ts";
import { hostHref, relayRoute } from "../routes.ts";
import { until, useDocument } from "./dom.ts";
import { NOW } from "./fixtures.ts";
import { mine, minute, peer, setup, shared, unknownId } from "./health-case.ts";

useDocument();

function fact(root: Element, label: string): string | undefined {
  return [...root.querySelectorAll("dt")].find(
    (term) => term.textContent === label,
  )?.nextElementSibling?.textContent;
}

function figure(root: Element, title: string): string | undefined {
  return [...root.querySelectorAll(".health-fact")]
    .find((card) => card.querySelector("h3")?.textContent === title)
    ?.querySelector(".health-figure")?.textContent;
}

const metrics = {
  completedAttempts: 7,
  failedAttempts: 0,
  abortedAttempts: 1,
  medianAttemptDurationMs: 84_500,
  slotUtilizationPct: 62.5,
};

test("an omitted usage field reads as not reported beside an explicit zero", async () => {
  const unmeasured = { ...shared, displayName: "New runner" };
  const view = setup({
    health: {
      hosts: [
        {
          ...mine,
          metrics24h: {
            ...metrics,
            tokenSummary: {
              inputTokens: 120,
              outputTokens: 30,
              cacheReadTokens: 0,
            },
          },
        },
        { ...unmeasured, metrics24h: null },
      ],
    },
  });
  try {
    await view.settled();
    const [measured, fresh] = view.fleet.root.querySelectorAll(".host-card");
    if (!measured || !fresh) throw new Error("Missing host cards");
    expect(fact(measured, "Cache reads")).toBe("0");
    expect(fact(measured, "Cache writes")).toBe("Not reported");
    expect(fact(measured, "Failed attempts")).toBe("0");
    expect(fact(measured, "Median attempt")).toBe("1m 25s");
    expect(fresh.textContent).toContain("24-hour results unavailable");
    expect(fact(fresh, "Input tokens")).toBeUndefined();
    expect(fresh.textContent).toContain("Account limits not reported");
    expect(fresh.textContent).toContain("Machine hold state not reported");
  } finally {
    view.fleet.dispose();
  }
});

test("holds show their age and next probe, and expire without implying recovery", async () => {
  const view = setup({
    health: {
      degradedSources: ["tracker-feed"],
      escalatedEffects: 3,
      hubCircuitBreakers: {
        complete: true,
        holds: [
          {
            scopeId: "forge-a",
            cause: "unreachable",
            heldSinceAtMs: NOW - 90 * minute,
            recovery: { state: "open", nextProbeAtMs: NOW + 2 * minute },
          },
        ],
      },
    },
  });
  try {
    await view.settled();
    expect(view.text()).toContain("forge-a · Unreachable · Held for 1h");
    expect(view.text()).toContain("Next probe in 2m");
    expect(view.text()).toContain("tracker-feed");
    expect(figure(view.fleet.root, "Escalated effects")).toBe("3");
    view.change({ now: NOW + 2 * minute });
    expect(view.text()).toContain("Probe was due. Result unknown.");
    expect(view.text()).not.toContain("No active holds");
  } finally {
    view.fleet.dispose();
  }
});

test("only a live, complete, empty report says there are no holds", () => {
  const empty = { complete: true, holds: [] };
  expect(emptyHolds(empty, true)).toBe("No active holds.");
  for (const answer of [
    emptyHolds(undefined, true),
    emptyHolds({ ...empty, complete: false }, true),
    emptyHolds(empty, false),
  ])
    expect(answer).not.toBe("No active holds.");
  const hold = (recovery: Hold["recovery"]): Hold => ({
    scopeId: "forge-a",
    cause: "server-fault",
    heldSinceAtMs: NOW,
    recovery,
  });
  expect(holdTiming(hold({ state: "operator" }), NOW, true)).toEqual({
    text: "Waiting for an operator",
    stale: false,
  });
  const probe = hold({ state: "half-open", probeExpiresAtMs: NOW + 1 });
  expect(holdTiming(probe, NOW, true).stale).toBe(false);
  expect(holdTiming(probe, NOW, false).stale).toBe(true);
  expect(holdTiming(probe, NOW + 1, true).stale).toBe(true);
});

test("a viewer without health.read sees unknown health, not a healthy zero", async () => {
  const view = setup({ capabilities: ["work.read", "fleet.read"] });
  try {
    await view.settled();
    expect(view.text()).toContain("Source health unknown.");
    expect(view.text()).toContain("Hold state unknown.");
    expect(figure(view.fleet.root, "Escalated effects")).toBe("Unknown");
  } finally {
    view.fleet.dispose();
  }
});

test("an owned scope shows the returned workload and drops a peer host", async () => {
  const view = setup({ health: { hosts: [shared, mine, peer] } });
  try {
    await view.settled();
    expect(view.text()).not.toContain(peer.displayName);
    expect(view.text()).not.toContain("peer-principal");
    expect(view.text()).not.toContain("Fleet capacity");
    expect(view.fleet.root.querySelector(".slot-meter")).toBeNull();
    const card = view.fleet.root.querySelector(".host-card");
    if (!card) throw new Error("Missing shared host card");
    expect(card.textContent).toContain("Workload you can see");
    expect(fact(card, "Slots in use")).toBe("12");
    expect(fact(card, "Slots unused by visible work")).toBe("31");
    expect(fact(card, "Total slots")).toBe("97");
    // 97 - 12, 97 - 31 and 97 - 12 - 31 would reveal other people's work.
    for (const derived of ["85", "66", "54"])
      expect(card.textContent).not.toContain(derived);
  } finally {
    view.fleet.dispose();
  }
});

test("a fleet-wide viewer sees a peer's card without its owner or a filter", async () => {
  const view = setup({ fleetScope: "all", health: { hosts: [mine, peer] } });
  try {
    await view.settled();
    expect(view.text()).toContain(peer.displayName);
    expect(view.text()).not.toContain("peer-principal");
    const named = [...view.fleet.root.querySelectorAll("option")].map(
      (option) => option.textContent,
    );
    expect(named).toEqual(["All visible machines", mine.displayName]);
    expect(
      view.fleet.root.querySelector(`a[href='${hostHref(peer.hostId)}']`),
    ).toBeNull();
  } finally {
    view.fleet.dispose();
  }
});

test("a host filter answers an unknown, a peer and an unauthorized host alike", async () => {
  const answers: (string | undefined)[] = [];
  const reads: number[] = [];
  for (const [hostId, fleetScope] of [
    [unknownId, "owned"],
    [peer.hostId, "owned"],
    [unknownId, "all"],
    [peer.hostId, "all"],
  ] as const) {
    const view = setup({
      hostId,
      fleetScope,
      health: { hosts: [mine, peer] },
    });
    try {
      await view.settled();
      answers.push(
        [...view.fleet.root.querySelectorAll("[role='status'], .host-results")]
          .map(({ textContent }) => textContent)
          .join(" "),
      );
      reads.push(view.asked.length);
      expect(view.fleet.root.querySelector(".host-card")).toBeNull();
    } finally {
      view.fleet.dispose();
    }
  }
  expect(answers[0]).toContain("No matching machine.");
  expect(new Set(answers).size).toBe(1);
  expect(new Set(reads).size).toBe(1);
});

test("a host filter follows pages to a host the feed left out", async () => {
  const view = setup({
    hostId: mine.hostId,
    reply: (cursor) =>
      cursor ? { items: [mine] } : { items: [shared], nextCursor: "page-two" },
  });
  try {
    await until(() => view.text().includes(`${mine.displayName}`));
    await view.settled();
    expect(view.asked).toEqual([undefined, "page-two"]);
    expect(view.fleet.root.querySelectorAll(".host-card")).toHaveLength(1);
  } finally {
    view.fleet.dispose();
  }
});

test("a viewer with no fleet scope asks for no hosts and gets no picker", async () => {
  const view = setup({ fleetScope: "none", health: { hosts: [mine] } });
  try {
    await view.settled();
    expect(view.asked).toEqual([]);
    expect(view.text()).toContain(
      "Your access does not include machine details.",
    );
    expect(view.text()).not.toContain(mine.displayName);
    expect(
      view.fleet.root.querySelector<HTMLElement>(".host-filter")?.hidden,
    ).toBe(true);
  } finally {
    view.fleet.dispose();
  }
});

test("the committed feed outranks a page and reloads it when hosts change", async () => {
  const view = setup({
    health: { hosts: [mine] },
    reply: () => ({ items: [mine] }),
  });
  try {
    await view.settled();
    expect(view.asked).toHaveLength(1);
    view.change({}, { hosts: [{ ...mine, status: "draining" }] });
    expect(view.fleet.root.querySelector(".host-card .tag")?.textContent).toBe(
      "Draining",
    );
    expect(view.asked).toHaveLength(1);
    view.change({ now: NOW + 5_000 }, { hosts: [mine, shared] });
    await until(() => view.asked.length === 2);
  } finally {
    view.fleet.dispose();
  }
});

test("a disconnected view keeps its values but calls none of them current", async () => {
  const view = setup({
    health: {
      hosts: [mine],
      hubCircuitBreakers: { complete: true, holds: [] },
    },
  });
  try {
    await view.settled();
    expect(view.text()).toContain("No active holds.");
    view.change({ phase: "offline" });
    expect(view.text()).toContain("Not live. Values are from the last report.");
    expect(view.text()).toContain("No active holds at the last report.");
    expect(view.fleet.root.querySelector(".host-card .tag")?.textContent).toBe(
      "Last reported online",
    );
    view.change({ authority: undefined, view: undefined, scopeEpoch: 1 });
    expect(view.text()).not.toContain(mine.displayName);
  } finally {
    view.fleet.dispose();
  }
});

test("a failed capacity read keeps the feed's hosts and waits before retrying", async () => {
  const view = setup({
    health: { hosts: [mine] },
    reply: () => {
      throw new ViewerError("internal-defect");
    },
  });
  try {
    await until(() => view.text().includes("Machine capacity unavailable."));
    expect(view.text()).toContain(mine.displayName);
    view.change({ now: NOW + 1_000 });
    expect(view.asked).toHaveLength(1);
    view.change({ now: NOW + 30_000 });
    expect(view.asked).toHaveLength(2);
  } finally {
    view.fleet.dispose();
  }
});

test("hosts only a page describes are read again while the feed stays quiet", async () => {
  let usedSlots = 1;
  const view = setup({ reply: () => ({ items: [{ ...mine, usedSlots }] }) });
  const used = () => fact(view.fleet.root, "Slots in use");
  try {
    await view.settled();
    expect(used()).toBe("1");
    usedSlots = 4;
    view.change({ now: NOW + 29_000 });
    expect(view.asked).toHaveLength(1);
    view.change({ now: NOW + 30_000 });
    await until(() => used() === "4");
    usedSlots = 2;
    view.change({ phase: "offline", now: NOW + 31_000 });
    view.change({ phase: "live", now: NOW + 32_000 });
    await until(() => used() === "2");
    expect(view.asked).toHaveLength(3);
  } finally {
    view.fleet.dispose();
  }
});

test("a host that enrolls after an empty page appears", async () => {
  let items: HostCapacityEntry[] = [];
  const view = setup({ reply: () => ({ items }) });
  try {
    await view.settled();
    expect(view.text()).toContain("No machines to show.");
    items = [mine];
    view.change({ now: NOW + 5_000 }, { activeHosts: 1 });
    await until(() => view.text().includes(mine.displayName));
  } finally {
    view.fleet.dispose();
  }
});

test("health changes and filters never outrun the Hub's retry delay", async () => {
  const view = setup({
    reply: () => {
      throw new ViewerError("rate-limited", undefined, 300_000);
    },
  });
  try {
    await until(() => view.text().includes("Machine capacity unavailable."));
    for (let step = 1; step <= 5; step += 1)
      view.change({ now: NOW + step * 1_000 }, { activeHosts: step });
    view.change({ now: NOW + 40_000 }, {}, mine.hostId);
    expect(view.asked).toHaveLength(1);
    expect(view.text()).toContain("Machine capacity unavailable.");
    view.change({ now: NOW + 300_000 }, {}, mine.hostId);
    expect(view.asked).toHaveLength(2);
  } finally {
    view.fleet.dispose();
  }
});

test("a failed filter read clears once the feed supplies the host", async () => {
  const view = setup({
    hostId: mine.hostId,
    reply: () => {
      throw new ViewerError("internal-defect");
    },
  });
  try {
    await until(() => view.text().includes("Machine capacity unavailable."));
    view.change({}, { hosts: [mine] });
    expect(view.text()).toContain(mine.displayName);
    expect(view.text()).not.toContain("Machine capacity unavailable.");
  } finally {
    view.fleet.dispose();
  }
});

test("after a failed read a host the feed dropped is only last reported", async () => {
  let fail = false;
  const view = setup({
    health: { hosts: [mine, shared] },
    reply: () => {
      if (fail) throw new ViewerError("internal-defect");
      return { items: [mine, shared] };
    },
  });
  try {
    await view.settled();
    fail = true;
    const last = { ...shared, usedSlots: 40, status: "offline" as const };
    view.change({}, { hosts: [mine, last] });
    view.change({ now: NOW + 5_000 }, { hosts: [mine] });
    await until(() => view.text().includes("Machine capacity unavailable."));
    const tags = [...view.fleet.root.querySelectorAll(".host-card")].map(
      (card) => card.querySelector(".tag")?.textContent,
    );
    expect(tags).toEqual(["Online", "Last reported offline"]);
    expect(view.text()).toContain("last report 40");
  } finally {
    view.fleet.dispose();
  }
});

test("a quiet feed's old clock never shortens the Hub's retry delay", async () => {
  const view = setup({
    reply: (cursor) => {
      if (cursor) throw new ViewerError("internal-defect");
      return { items: [mine], nextCursor: "page-two" };
    },
  });
  try {
    await view.settled();
    view.elapse(29_000);
    [...view.fleet.root.querySelectorAll("button")]
      .find((item) => item.textContent === "Next")
      ?.click();
    await until(() => view.text().includes("Machine capacity unavailable."));
    view.change({ now: NOW + 58_000 });
    expect(view.asked).toHaveLength(2);
    view.change({ now: NOW + 59_000 });
    expect(view.asked).toHaveLength(3);
  } finally {
    view.fleet.dispose();
  }
});

test("a rebuilt view keeps an earlier view's wait and says why", () => {
  const view = setup({ capacityFrom: NOW + 60_000 });
  try {
    expect(view.text()).toContain("Machine capacity unavailable.");
    view.change({ now: NOW + 59_999 });
    expect(view.asked).toEqual([]);
    view.change({ now: NOW + 60_000 });
    expect(view.asked).toHaveLength(1);
  } finally {
    view.fleet.dispose();
  }
});

test("a filter the feed answers hides a failed read without losing it", async () => {
  let fail = false;
  const view = setup({
    health: { hosts: [mine] },
    reply: () => {
      if (fail) throw new ViewerError("rate-limited", undefined, 300_000);
      return { items: [mine, shared] };
    },
  });
  try {
    await view.settled();
    fail = true;
    view.change({ now: NOW + 30_000 });
    await until(() => view.text().includes("Machine capacity unavailable."));
    view.change({}, {}, mine.hostId);
    expect(view.text()).not.toContain("Machine capacity unavailable.");
    view.change({}, {}, shared.hostId);
    expect(view.text()).toContain("Machine capacity unavailable.");
    expect(view.text()).not.toContain("Loading machines…");
    view.change({}, {}, undefined);
    expect(view.text()).toContain("Machine capacity unavailable.");
    expect(view.fleet.root.querySelectorAll(".host-card")).toHaveLength(2);
    expect(view.asked).toHaveLength(2);
  } finally {
    view.fleet.dispose();
  }
});

test("fleet totals say when a failed read leaves them behind", async () => {
  let fail = false;
  const view = setup({
    fleetScope: "all",
    reply: () => {
      if (fail) throw new ViewerError("internal-defect");
      return { items: [mine, shared] };
    },
  });
  try {
    await view.settled();
    expect(view.text()).toContain("13 / 101");
    expect(view.text()).not.toContain("older report");
    fail = true;
    view.change({ now: NOW + 30_000 });
    await until(() => view.text().includes("Machine capacity unavailable."));
    expect(view.text()).not.toContain("13 / 101");
    expect(view.text()).toContain("Older reports left out");
    view.change({}, { hosts: [mine, shared] });
    expect(view.text()).not.toContain("older report");
  } finally {
    view.fleet.dispose();
  }
});

test("a busy feed does not turn every health change into a read", async () => {
  const view = setup({ reply: () => ({ items: [mine] }) });
  try {
    await view.settled();
    for (let second = 1; second <= 20; second += 1) {
      view.change({ now: NOW + second * 1_000 }, { escalatedEffects: second });
      await view.settled();
    }
    expect(view.asked).toHaveLength(5);
    view.change({ now: NOW + 26_000 });
    expect(view.asked).toHaveLength(5);
    // The change that came too soon wakes the view by itself.
    const timers = spyOn(globalThis, "setTimeout");
    try {
      view.change({ now: NOW + 21_000 }, { escalatedEffects: 21 });
      expect(timers.mock.calls.map(([, delay]) => delay)).toEqual([4_000]);
    } finally {
      timers.mockRestore();
    }
  } finally {
    view.fleet.dispose();
  }
});

test("a host the feed only counts still triggers a read", async () => {
  let items: HostCapacityEntry[] = [mine];
  const view = setup({
    health: { hosts: [mine], activeHosts: 1 },
    reply: () => ({ items }),
  });
  try {
    await view.settled();
    items = [mine, shared];
    view.change({ now: NOW + 5_000 }, { activeHosts: 2 });
    await until(() => view.text().includes(shared.displayName));
    expect(view.text()).toContain(shared.displayName);
  } finally {
    view.fleet.dispose();
  }
});

test("a long feed update neither drops nor repeats a capacity read", async () => {
  const view = setup({ reply: () => ({ items: [mine] }) });
  try {
    view.change({ phase: "catching-up" });
    view.change({ phase: "live" });
    await view.settled();
    expect(view.text()).toContain(mine.displayName);
    for (let second = 1; second <= 4; second += 1) {
      view.change({ phase: "catching-up", now: NOW + second * 1_000 });
      view.change({ phase: "live" }, { escalatedEffects: second });
    }
    expect(view.asked).toHaveLength(1);
  } finally {
    view.fleet.dispose();
  }
});

test("a host the feed adds joins the list and totals before the next read", async () => {
  let wait = false;
  const view = setup({
    fleetScope: "all",
    health: { hosts: [mine] },
    reply: () => {
      if (wait) throw new ViewerError("rate-limited", undefined, 300_000);
      return { items: [mine] };
    },
  });
  try {
    await view.settled();
    wait = true;
    view.change({ now: NOW + 5_000 }, { hosts: [mine, shared] });
    await until(() => view.text().includes("Machine capacity unavailable."));
    expect(view.fleet.root.querySelectorAll(".host-card")).toHaveLength(2);
    expect(view.text()).toContain("13 / 101");
    expect(view.text()).toContain("Across 2 machines");
  } finally {
    view.fleet.dispose();
  }
});

test("a page kept behind a filter is not current when the filter clears", async () => {
  const view = setup({
    health: { hosts: [mine] },
    reply: () => ({ items: [mine, shared] }),
  });
  const tags = () =>
    [...view.fleet.root.querySelectorAll(".host-card")].map(
      (card) => card.querySelector(".tag")?.textContent,
    );
  try {
    await view.settled();
    expect(tags()).toEqual(["Online", "Online"]);
    view.change({}, undefined, mine.hostId);
    view.change({ now: NOW + 120 * minute }, undefined, undefined);
    view.fleet.update(view.state(), undefined);
    expect(tags()).toEqual(["Online", "Last reported online"]);
    await view.settled();
    expect(tags()).toEqual(["Online", "Online"]);
  } finally {
    view.fleet.dispose();
  }
});

test("a route change reads the Hub clock, not the last update's", async () => {
  const view = setup({
    health: {
      hosts: [mine],
      hubCircuitBreakers: {
        complete: true,
        holds: [
          {
            scopeId: "forge-a",
            cause: "unreachable",
            heldSinceAtMs: NOW,
            recovery: { state: "open", nextProbeAtMs: NOW + 2 * minute },
          },
        ],
      },
    },
  });
  try {
    await view.settled();
    const routed = view.state();
    view.elapse(120 * minute);
    view.fleet.update(routed, mine.hostId);
    expect(view.text()).toContain("Held for 2h");
    expect(view.text()).toContain("Probe was due. Result unknown.");
  } finally {
    view.fleet.dispose();
  }
});

test("an unknown grant reads as waiting, not as refused access", () => {
  const view = setup();
  try {
    view.change({ authority: undefined, phase: "connecting", scopeEpoch: 1 });
    expect(view.text()).toContain("Waiting for Jig.");
    expect(view.text()).not.toContain("Your access does not include");
  } finally {
    view.fleet.dispose();
  }
});

const beforeHello = {
  authority: undefined,
  kept: true,
  phase: "connecting",
  current: false,
  scopeEpoch: 1,
} as const;

test("a kept summary shows as last reported before the Hub answers, without a right looked up", () => {
  const view = setup({
    health: { hosts: [mine, shared], escalatedEffects: 3 },
  });
  try {
    const asked = view.asked.length;
    view.change(beforeHello);
    expect(view.text()).not.toContain("Waiting for Jig.");
    expect(view.text()).toContain("Values are from the last report.");
    expect(view.tags()).toEqual([
      "Last reported online",
      "Last reported online",
    ]);
    expect(view.text()).not.toContain("No active holds.");
    // Nothing is read, and no control waits there.
    expect(view.asked).toHaveLength(asked);
    expect(view.fleet.action.hidden).toBe(true);
  } finally {
    view.fleet.dispose();
  }
});

test("a kept summary without hosts shows nothing of Health before the Hub answers", () => {
  const view = setup({ health: { quarantineActive: true } });
  try {
    view.change(beforeHello);
    expect(view.text()).toContain("Waiting for Jig.");
    expect(view.text()).not.toContain("quarantine and");
    expect(view.tags()).toEqual([]);
  } finally {
    view.fleet.dispose();
  }
});

test("alarms of a kept summary are said as the last report's", () => {
  const view = setup({
    health: {
      hosts: [mine],
      quarantineActive: true,
      tokenRenewals: [
        {
          ownerId: "1",
          owner: "example",
          state: "failed",
          checkedAtMs: NOW,
          endsAtMs: null,
          reason: null,
        },
      ],
    },
  });
  try {
    expect(view.text()).toContain("Jig is in quarantine.");
    view.change(beforeHello);
    expect(view.text()).toContain("At the last report Jig was in quaran");
    expect(view.text()).toContain("renewal needed attention for example");
    expect(view.text()).toContain("1 owner needed attention");
    expect(view.text()).not.toMatch(/Jig is in|needs attention/);
  } finally {
    view.fleet.dispose();
  }
});

test("a host hold counts down to its check, apart from a hold's age", async () => {
  const idle = {
    ...metrics,
    completedAttempts: 0,
    abortedAttempts: 0,
    medianAttemptDurationMs: 0,
  };
  const view = setup({
    health: {
      hosts: [
        {
          ...mine,
          metrics24h: idle,
          circuitBreakerStates: [
            {
              dependency: "tracker-a",
              state: "open",
              opensUntilAtMs: NOW + 5 * minute,
            },
            {
              dependency: "disk:issue-12",
              state: "open",
              opensUntilAtMs: null,
            },
          ],
          limitedBy: "disk",
        },
      ],
    },
  });
  try {
    await view.settled();
    expect(view.text()).toContain("tracker-a: Held. Next check in 5m");
    expect(view.text()).toContain(
      "The disk refuses to keep the result of issue-12: Held. The machine keeps trying",
    );
    expect(fact(view.fleet.root, "Limited by")).toBe("Disk refuses writes");
    expect(view.text()).not.toContain("Held for");
    expect(fact(view.fleet.root, "Median attempt")).toBe("No attempts");
  } finally {
    view.fleet.dispose();
  }
});

test("a runner whose account may not pay names who ends that, and no time", async () => {
  const holds = ["payer:beta", "stand-in:gamma"].map((dependency) => ({
    dependency,
    state: "open" as const,
    opensUntilAtMs: null,
  }));
  const view = setup({
    health: { hosts: [{ ...mine, circuitBreakerStates: holds }] },
  });
  try {
    await view.settled();
    const text = view.text();
    expect(text).toContain(
      "beta may not start work until the administrator allows its account in Jig's setting payer",
    );
    expect(text).toContain(
      "gamma only stands in: it starts work when none of the payer's own accounts can",
    );
    expect(text).not.toMatch(
      /payer:beta|stand-in:gamma|Next check|Limit reached/,
    );
  } finally {
    view.fleet.dispose();
  }
});

test("paging moves both ways and says when a lost cursor restarts it", async () => {
  let lost = false;
  const view = setup({
    reply: (cursor) => {
      if (!cursor) return { items: [mine], nextCursor: "page-two" };
      if (lost) throw new ViewerError("cursor-invalid");
      return { items: [shared] };
    },
  });
  const press = (label: string) =>
    [...view.fleet.root.querySelectorAll("button")]
      .find((item) => item.textContent === label)
      ?.click();
  try {
    await view.settled();
    press("Next");
    await until(() => view.text().includes(shared.displayName));
    press("Previous");
    expect(view.fleet.root.querySelector("nav")?.hidden).toBe(false);
    await until(() => view.text().includes(mine.displayName));
    lost = true;
    press("Next");
    await until(() => view.text().includes("restarted from its first page"));
    await view.settled();
    expect(view.text()).toContain("(cursor-invalid)");
    expect(view.text()).toContain(mine.displayName);
    expect(view.asked).toEqual([
      undefined,
      "page-two",
      undefined,
      "page-two",
      undefined,
    ]);
  } finally {
    view.fleet.dispose();
  }
});

test("the picker filters by route and keeps its other choices", async () => {
  // The feed holds the chosen host, so choosing it sends no new read.
  const view = setup({
    health: { hosts: [shared] },
    reply: () => ({ items: [mine, shared] }),
  });
  const picker = view.fleet.root.querySelector("select");
  if (!picker) throw new Error("Missing host picker");
  try {
    await view.settled();
    picker.value = shared.hostId;
    picker.dispatchEvent(new Event("change"));
    expect(location.hash).toBe(hostHref(shared.hostId));
    view.change({}, {}, shared.hostId);
    await view.settled();
    expect(view.fleet.root.querySelectorAll(".host-card")).toHaveLength(1);
    expect([...picker.options].map((option) => option.value)).toEqual([
      "",
      shared.hostId,
      mine.hostId,
    ]);
    expect(view.asked).toHaveLength(1);
  } finally {
    view.fleet.dispose();
  }
});

test("fleet totals leave out lost capacity and count who reported tokens", () => {
  const offline = { ...peer, status: "offline" as const };
  const usage = {
    ...metrics,
    tokenSummary: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0 },
  };
  const totals = fleetTotals([
    { ...mine, metrics24h: usage },
    { ...offline, metrics24h: usage },
    shared,
  ]);
  expect(totals).toMatchObject({
    hosts: 3,
    excluded: 1,
    usedSlots: 13,
    totalSlots: 101,
  });
  expect(totals.tokens.inputTokens).toEqual({ sum: 20, hosts: 2 });
  expect(tallyText(totals.tokens.inputTokens, 3)).toBe(
    "20 from 2 of 3 machines",
  );
  expect(tallyText(totals.tokens.cacheReadTokens, 2)).toBe("0");
  expect(tallyText(totals.tokens.cacheWriteTokens, 3)).toBe("Not reported");
  expect(reported(0)).toBe("0");
});

test("a fleet-wide view marks totals partial and an offline load unknown", async () => {
  const view = setup({
    fleetScope: "all",
    health: { hosts: [shared] },
    reply: () => ({
      items: [{ ...mine, status: "offline" }],
      nextCursor: "page-two",
    }),
  });
  try {
    await view.settled();
    expect(view.text()).toContain("Covers only the machines listed below");
    expect(view.fleet.root.querySelectorAll(".host-card")).toHaveLength(1);
    const card = view.fleet.root.querySelector(".host-card");
    if (!card) throw new Error("Missing host card");
    expect(fact(card, "Slots in use")).toBe("Unknown (last report 1)");
    expect(
      view.fleet.root.querySelector(".health-capacity .health-figure")
        ?.textContent,
    ).toBe("Unknown load");
    expect(view.fleet.root.querySelector("nav")?.hidden).toBe(false);
  } finally {
    view.fleet.dispose();
  }
});

test("Health routes carry a host identity and nothing else", () => {
  expect(relayRoute("#health")).toEqual({ section: "health" });
  expect(relayRoute(hostHref(mine.hostId))).toEqual({
    section: "health",
    hostId: mine.hostId,
  });
  expect(relayRoute("#health/%3Cimg%3E")).toEqual({ section: "health" });
});

test("an enrolled host without a slot report shows not reported", async () => {
  const view = setup({
    fleetScope: "all",
    health: {
      hosts: [
        {
          ...shared,
          status: "offline",
          lastSeenAtMs: 0,
          totalSlots: null,
          usedSlots: null,
          availableSlots: null,
        },
      ],
    },
  });
  try {
    await view.settled();
    const card = view.fleet.root.querySelector(".host-card");
    if (!card) throw new Error("Host card not rendered");
    expect(fact(card, "Slots in use")).toBe("Not reported");
    expect(fact(card, "Slots available")).toBe("Not reported");
    expect(card?.textContent).toContain("No report yet");
  } finally {
    view.fleet.dispose();
  }
});

test("machine cards omit the Fleet ownership badge and keep meaningful ownership badges", async () => {
  const team = {
    ...shared,
    hostId: "44444444444444444444444444444444",
    displayName: "Team machine",
    ownership: "team" as const,
  };
  const view = setup({
    fleetScope: "all",
    health: { hosts: [shared, team, mine, peer] },
  });
  try {
    await view.settled();
    const badgesByHost = new Map(
      [...view.fleet.root.querySelectorAll(".host-card")].map((card) => [
        card.querySelector(".record-title")?.textContent ?? "",
        [...card.querySelectorAll(".badges .tag")].map(
          (tag) => tag.textContent,
        ),
      ]),
    );
    expect(badgesByHost.get(shared.displayName)).toEqual(["Online", "Shared"]);
    expect(badgesByHost.get(team.displayName)).toEqual([
      "Online",
      "Shared",
      "Team",
    ]);
    expect(badgesByHost.get(mine.displayName)).toEqual([
      "Online",
      "Personal",
      "Yours",
    ]);
    expect(badgesByHost.get(peer.displayName)).toEqual([
      "Online",
      "Personal",
      "Another member's",
    ]);
  } finally {
    view.fleet.dispose();
  }
});

test("Health says since when Jig is paused, why, and what ends it", async () => {
  using health = setup();
  await health.settled();
  expect(health.text()).not.toContain("paused");
  const pause = {
    sinceMs: NOW,
    cause: "stale-fence",
    needs: "restart",
  } as const;
  health.change({ phase: "busy", current: false, pause });
  expect(health.text()).toContain("Jig has been paused since");
  expect(health.text()).toContain("(stale-fence)");
  expect(health.text()).toContain("restart it");
  health.change({ phase: "live", current: true, pause: undefined });
  expect(health.text()).not.toContain("paused");
});
