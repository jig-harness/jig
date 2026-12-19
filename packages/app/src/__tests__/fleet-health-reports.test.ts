import { expect, spyOn, test } from "bun:test";
import type {
  HostCapacityEntry,
  HostCapacityReply,
  PersonalHostCapacityEntry,
  ViewerHealthSummary,
  ViewerHelloReply,
} from "@jig/protocol/contract";
import { FleetHealth } from "../fleet-health.ts";
import { type LiveState, LiveViewer } from "../live-viewer.ts";
import { ViewerError, ViewerProtocol } from "../protocol.ts";
import { browser } from "./binding.ts";
import { until, useDocument } from "./dom.ts";
import { hello, NOW, scope, snapshot } from "./fixtures.ts";

useDocument();

const minute = 60_000;
const repaintMs = 30_000;
const posture: Pick<
  HostCapacityEntry,
  | "status"
  | "lastSeenAtMs"
  | "incarnation"
  | "packageSetStatus"
  | "ownerLeaseRepos"
  | "accountWalls"
  | "circuitBreakerStates"
  | "unresolvedEffectCount"
> = {
  status: "online",
  lastSeenAtMs: NOW - 5 * minute,
  incarnation: "run-1",
  packageSetStatus: "compatible",
  ownerLeaseRepos: ["example/app"],
  accountWalls: [],
  circuitBreakerStates: [],
  unresolvedEffectCount: 0,
};
const shared: HostCapacityEntry = {
  ...posture,
  hostId: "a".repeat(32),
  displayName: "Shared runner",
  hostKind: "shared",
  ownership: "fleet",
  ownerPrincipalId: null,
  totalSlots: 97,
  usedSlots: 12,
  availableSlots: 31,
  activeAttemptCount: 12,
};
const mine: PersonalHostCapacityEntry = {
  ...posture,
  hostId: "b".repeat(32),
  displayName: "My laptop",
  hostKind: "personal",
  ownership: "mine",
  totalSlots: 4,
  usedSlots: 1,
  availableSlots: 3,
  activeAttemptCount: 1,
};
const peer: PersonalHostCapacityEntry = {
  ...mine,
  hostId: "c".repeat(32),
  displayName: "Peer desktop",
  ownership: "peer",
  ownerPrincipalId: "peer-principal",
};
const unknownId = "d".repeat(32);

type Authority = ViewerHelloReply["payload"];
type Reply = {
  items: readonly HostCapacityEntry[];
  nextCursor?: string;
};

function setup(
  options: {
    fleetScope?: Authority["fleetScope"];
    health?: Partial<ViewerHealthSummary>;
    reply?: (pageCursor: string | undefined) => Reply | Promise<Reply>;
    hostId?: string;
  } = {},
) {
  const viewer = new LiveViewer(new ViewerProtocol(browser));
  let state: LiveState = {
    authority: {
      ...hello,
      fleetScope: options.fleetScope ?? "owned",
      capabilities: ["work.read", "health.read"],
    },
    view: {
      cursor: snapshot.cursor,
      streamSeq: snapshot.streamSeq,
      health: { ...snapshot.health, ...options.health },
      rows: new Map(),
      inbox: new Map(),
    },
    phase: "live",
    problem: undefined,
    diagnostic: undefined,
    dataVersion: 1,
    scopeEpoch: 0,
    now: NOW,
  };
  Object.defineProperty(viewer, "state", { get: () => state });
  const asked: (string | undefined)[] = [];
  spyOn(viewer, "capacity").mockImplementation(
    async ({ limit, pageCursor }): Promise<HostCapacityReply["payload"]> => {
      asked.push(pageCursor);
      let answer: Reply = { items: options.health?.hosts ?? [] };
      try {
        if (options.reply) answer = await options.reply(pageCursor);
      } catch (error) {
        if (error instanceof ViewerError && error.retryMs) {
          const from = state.now + error.retryMs;
          Object.defineProperty(viewer, "capacityFrom", {
            configurable: true,
            get: () => from,
          });
        }
        throw error;
      }
      const { items, nextCursor } = answer;
      return {
        ...scope,
        items: [...items],
        page: {
          ...snapshot.page,
          limit: limit ?? 50,
          hasMore: nextCursor !== undefined,
          nextCursor: nextCursor ?? null,
        },
      };
    },
  );
  const fleet = new FleetHealth(viewer, options.hostId);
  const text = () => fleet.root.textContent ?? "";
  const tags = () =>
    [...fleet.root.querySelectorAll(".host-card")].map(
      (card) => card.querySelector(".tag")?.textContent,
    );
  return {
    fleet,
    viewer,
    asked,
    text,
    tags,
    state: () => state,
    elapse(ms: number) {
      state = { ...state, now: state.now + ms };
    },
    settled: () => until(() => !fleet.root.querySelector("[aria-busy='true']")),
    change(
      next: Partial<LiveState>,
      health?: Partial<ViewerHealthSummary>,
      hostId = options.hostId,
    ) {
      const view = state.view;
      if (!view) throw new Error("Missing test view");
      state = { ...state, ...next };
      if (health)
        state = {
          ...state,
          view: { ...view, health: { ...view.health, ...health } },
        };
      fleet.update(state, hostId);
    },
  };
}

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
    expect(view.text()).toContain("partly from an older report");
    expect(view.text()).toContain("Across 2 hosts");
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
    await until(() => view.text().includes("Host capacity unavailable."));
    expect(view.tags()).toEqual(["Online", "Last reported online"]);
    expect(view.text()).toContain("partly from an older report");
    expect(view.text()).toContain("Across 2 hosts");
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
    expect(view.text()).toContain("partly from an older report");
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
    await until(() => view.text().includes("Host lookup incomplete"));
    expect(view.asked).toHaveLength(20);
    expect(view.text()).not.toContain("No matching host.");
  } finally {
    view.fleet.dispose();
  }
});
