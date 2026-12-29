import { expect, spyOn, test } from "bun:test";
import type { HostCapacityEntry } from "@jig/protocol/contract";
import { ViewerError } from "../protocol.ts";
import { until, useDocument } from "./dom.ts";
import { NOW } from "./fixtures.ts";
import {
  mine,
  minute,
  peer,
  repaintMs,
  setup,
  shared,
  unknownId,
} from "./health-case.ts";

useDocument();

test("a host the feed drops is last reported before the next page read", async () => {
  const view = setup({
    fleetScope: "all",
    health: { hosts: [mine, shared] },
    reply: () => ({ items: [mine, shared] }),
  });
  try {
    await view.settled();
    view.change({ now: NOW + 1_000 }, { hosts: [mine] });
    expect(view.tags()).toEqual(["Online", "Last reported online"]);
    expect(view.text()).toContain("Older reports left out");
    expect(view.text()).toContain("1 / 4 slots in use");
    expect(view.text()).toContain("Across 2 machines");
  } finally {
    view.fleet.dispose();
  }
});

test("a feed-only host the feed drops keeps its last report", async () => {
  let refuse = false;
  const view = setup({
    fleetScope: "all",
    health: { hosts: [mine] },
    reply: () => {
      if (refuse) throw new ViewerError("rate-limited", undefined, 300_000);
      return { items: [mine] };
    },
  });
  try {
    await view.settled();
    view.change({ now: NOW + 1_000 }, { hosts: [mine, shared] });
    expect(view.tags()).toEqual(["Online", "Online"]);
    refuse = true;
    view.change({ now: NOW + 5_000 }, { hosts: [mine] });
    await until(() => view.text().includes("Machine capacity unavailable."));
    expect(view.tags()).toEqual(["Online", "Last reported online"]);
    expect(view.text()).toContain("Older reports left out");
    expect(view.text()).toContain("1 / 4 slots in use");
    expect(view.text()).toContain("Across 2 machines");
  } finally {
    view.fleet.dispose();
  }
});

test("an in-flight page reply keeps the feed's last report on dropped hosts", async () => {
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const offline = { ...shared, usedSlots: 40, status: "offline" as const };
  const view = setup({
    fleetScope: "all",
    health: { hosts: [mine, shared] },
    reply: async () => {
      calls += 1;
      if (calls === 1) return { items: [mine, shared] };
      await gate.promise;
      return { items: [mine, shared] };
    },
  });
  try {
    await view.settled();
    expect(view.asked).toHaveLength(1);
    // A feed change starts the second read, which stays in flight.
    view.change({ now: NOW + 5_000 }, { hosts: [mine, shared, peer] });
    expect(view.asked).toHaveLength(2);
    // The feed updates and drops both hosts while the read is in flight.
    view.change({ now: NOW + 6_000 }, { hosts: [mine, offline] });
    view.change({ now: NOW + 7_000 }, { hosts: [mine] });
    gate.resolve();
    await view.settled();
    expect(view.tags()).toEqual([
      "Online",
      "Last reported offline",
      "Last reported online",
    ]);
    expect(view.text()).toContain("last report 40");
    expect(view.text()).toContain("Older reports left out");
    expect(view.text()).toContain("1 / 4 slots in use");
  } finally {
    gate.resolve();
    view.fleet.dispose();
  }
});

test("a carried page is read again to find a host only the endpoint names", async () => {
  let items: HostCapacityEntry[] = [mine];
  const view = setup({
    health: { hosts: [mine] },
    reply: () => ({ items }),
  });
  try {
    await view.settled();
    expect(view.asked).toHaveLength(1);
    items = [mine, shared];
    view.elapse(repaintMs);
    view.change({ now: view.state().now });
    await until(() => view.text().includes(shared.displayName));
    expect(view.asked).toHaveLength(2);
  } finally {
    view.fleet.dispose();
  }
});

test("a render before the page refresh keeps the page refresh deadline", async () => {
  const view = setup({
    health: { hosts: [mine] },
    reply: () => ({ items: [mine] }),
  });
  try {
    await view.settled();
    const timers = spyOn(globalThis, "setTimeout");
    try {
      view.elapse(29_000);
      view.change({ now: view.state().now });
      expect(timers.mock.calls.map(([, delay]) => delay)).toEqual([1_000]);
      expect(view.asked).toHaveLength(1);
    } finally {
      timers.mockRestore();
    }
    view.elapse(1_000);
    view.change({ now: view.state().now });
    expect(view.asked).toHaveLength(2);
  } finally {
    view.fleet.dispose();
  }
});

test("a hold whose probe deadline passes asks the Hub for fresh health", async () => {
  const view = setup({
    health: {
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
  const refresh = spyOn(view.viewer, "refreshHealth").mockResolvedValue(
    undefined,
  );
  try {
    await view.settled();
    view.change({ now: NOW + 2 * minute - 1 });
    expect(refresh).not.toHaveBeenCalled();
    view.change({ now: NOW + 2 * minute });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(view.text()).toContain("Probe was due. Result unknown.");
    await Bun.sleep(0);
    view.change({ now: NOW + 2 * minute + 1_000 });
    expect(refresh).toHaveBeenCalledTimes(1);
    view.elapse(repaintMs);
    view.change({ now: view.state().now });
    expect(refresh).toHaveBeenCalledTimes(2);
  } finally {
    refresh.mockRestore();
    view.fleet.dispose();
  }
});

test("a filtered lookup stops after a bounded number of pages", async () => {
  const view = setup({
    hostId: unknownId,
    reply: (cursor) => {
      const page = cursor ? Number(cursor.slice(5)) + 1 : 2;
      return { items: [mine], nextCursor: `page-${page}` };
    },
  });
  try {
    await until(() => view.text().includes("Machine lookup incomplete"));
    expect(view.asked).toHaveLength(20);
    expect(view.text()).not.toContain("No matching machine.");
  } finally {
    view.fleet.dispose();
  }
});

test("a fresh page entry replaces a dropped host's last feed report", async () => {
  let items: HostCapacityEntry[] = [mine, shared];
  const view = setup({
    fleetScope: "all",
    health: { hosts: [mine, shared] },
    reply: () => ({ items }),
  });
  try {
    await view.settled();
    view.change({ now: NOW + 1_000 }, { hosts: [mine] });
    expect(view.tags()).toEqual(["Online", "Last reported online"]);
    items = [mine, { ...shared, usedSlots: 40, status: "offline" }];
    view.change({ now: NOW + 6_000 });
    await until(() => view.tags().includes("Offline"));
    expect(view.tags()).toEqual(["Online", "Offline"]);
    expect(view.text()).toContain("last report 40");
  } finally {
    view.fleet.dispose();
  }
});

test("a partial page's absence keeps a dropped host's last report", async () => {
  let omitted = false;
  const view = setup({
    fleetScope: "all",
    health: { hosts: [mine, shared] },
    reply: () =>
      omitted
        ? { items: [mine], nextCursor: "page-two" }
        : { items: [mine, shared], nextCursor: "page-two" },
  });
  try {
    await view.settled();
    view.change({ now: NOW + 1_000 }, { hosts: [mine] });
    omitted = true;
    view.change({ now: NOW + 6_000 });
    await until(() => view.asked.length >= 2);
    await view.settled();
    expect(view.tags()).toEqual(["Online", "Last reported online"]);
  } finally {
    view.fleet.dispose();
  }
});

test("a filtered lookup resumes past its page bound", async () => {
  const view = setup({
    hostId: mine.hostId,
    reply: (cursor) => {
      const page = cursor ? Number(cursor.slice(5)) + 1 : 2;
      if (page === 25) return { items: [mine] };
      return { items: [shared], nextCursor: `page-${page}` };
    },
  });
  try {
    await until(() => view.text().includes("Machine lookup incomplete"));
    expect(view.asked).toHaveLength(20);
    view.elapse(repaintMs);
    view.change({ now: view.state().now });
    await until(() => view.text().includes(mine.displayName));
    expect(view.asked).toHaveLength(24);
    expect(view.asked[0]).toBeUndefined();
    expect(view.asked[20]).toBe("page-21");
  } finally {
    view.fleet.dispose();
  }
});

test("a filtered lookup restarts when the Hub refuses its saved cursor", async () => {
  let expired = false;
  const view = setup({
    hostId: mine.hostId,
    reply: (cursor) => {
      if (expired && cursor) throw new ViewerError("cursor-expired");
      if (expired) return { items: [mine] };
      const page = cursor ? Number(cursor.slice(5)) + 1 : 2;
      return { items: [shared], nextCursor: `page-${page}` };
    },
  });
  const retry = () => {
    view.elapse(repaintMs);
    view.change({ now: view.state().now });
  };
  try {
    await until(() => view.text().includes("Machine lookup incomplete"));
    expired = true;
    retry();
    await until(() => view.text().includes("(cursor-expired)"));
    retry();
    await until(() => view.text().includes(mine.displayName));
    expect(view.asked.at(-1)).toBeUndefined();
  } finally {
    view.fleet.dispose();
  }
});

test("a failed health refresh is shown, not silently kept current", async () => {
  const view = setup({
    health: {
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
  const refresh = spyOn(view.viewer, "refreshHealth").mockRejectedValue(
    new ViewerError("invalid-reply"),
  );
  try {
    await view.settled();
    view.change({ now: NOW + 2 * minute });
    await until(() => view.text().includes("Health unavailable."));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(view.text()).toContain("(invalid-reply)");
  } finally {
    refresh.mockRestore();
    view.fleet.dispose();
  }
});

test("a health read ending after dispose paints nothing and arms no timer", async () => {
  const gate = Promise.withResolvers<void>();
  const view = setup({
    health: {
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
  const refresh = spyOn(view.viewer, "refreshHealth").mockImplementation(
    () => gate.promise,
  );
  try {
    await view.settled();
    view.change({ now: NOW + 2 * minute });
    expect(refresh).toHaveBeenCalledTimes(1);
    view.fleet.dispose();
    const paint = spyOn(document, "createElement");
    const timers = spyOn(globalThis, "setTimeout");
    try {
      gate.resolve();
      await Bun.sleep(0);
      expect(paint).not.toHaveBeenCalled();
      expect(timers).not.toHaveBeenCalled();
    } finally {
      paint.mockRestore();
      timers.mockRestore();
    }
  } finally {
    refresh.mockRestore();
    view.fleet.dispose();
  }
});
