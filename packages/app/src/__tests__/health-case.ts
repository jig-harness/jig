import { mock, spyOn } from "bun:test";
import type {
  HostCapacityEntry,
  HostCapacityReply,
  PersonalHostCapacityEntry,
  ViewerHealthSummary,
  ViewerHelloReply,
} from "@jig/protocol/contract";
import type { HealthCachingPayload } from "@jig/protocol/cache-use";
import type { HealthDeliveriesPayload } from "@jig/protocol/delivered-usage";
import type { HealthStallPayload } from "@jig/protocol/health-stall";
import type { HealthTotalsPayload } from "@jig/protocol/health-totals";
import type { HealthUsePayload } from "@jig/protocol/health-use";
import type { PrioritiesStatus } from "@jig/protocol/priorities-status";
import type { RolloutStatus } from "@jig/protocol/rolling-upgrade-viewer";
import { FleetHealth } from "../fleet-health.ts";
import { type LiveState, LiveViewer } from "../live-viewer.ts";
import { ViewerError, ViewerProtocol } from "../protocol.ts";
import { browser } from "./binding.ts";
import { until } from "./dom.ts";
import { hello, NOW, scope, snapshot } from "./fixtures.ts";

export const minute = 60_000;
export const repaintMs = 30_000;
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
// Distinct numbers, so a value derived from two of them cannot pass unseen.
export const shared: Extract<
  HostCapacityEntry,
  { hostKind: "shared"; totalSlots: number }
> = {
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
export const mine: Extract<PersonalHostCapacityEntry, { totalSlots: number }> =
  {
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
export const peer: Extract<PersonalHostCapacityEntry, { totalSlots: number }> =
  {
    ...mine,
    hostId: "c".repeat(32),
    displayName: "Peer desktop",
    ownership: "peer",
    ownerPrincipalId: "peer-principal",
  };
export const unknownId = "d".repeat(32);

type Authority = ViewerHelloReply["payload"];
type Reply = {
  items: readonly HostCapacityEntry[];
  nextCursor?: string;
};

export function setup(
  options: {
    fleetScope?: Authority["fleetScope"];
    capabilities?: Authority["capabilities"];
    health?: Partial<ViewerHealthSummary>;
    reply?: (pageCursor: string | undefined) => Reply | Promise<Reply>;
    hostId?: string;
    capacityFrom?: number;
    /** Without it this Hub does not serve the status of a rolling upgrade. */
    rollout?: (signal: AbortSignal) => Promise<RolloutStatus>;
    /** Without it this Hub does not serve the declared priorities. */
    priorities?: (signal: AbortSignal) => Promise<PrioritiesStatus>;
    /** Without it this Hub does not serve daily Health totals yet. */
    healthTotals?: (
      days: 7 | 14,
      signal: AbortSignal,
    ) => Promise<HealthTotalsPayload>;
    /** Without it this Hub does not count tokens per delivered change. */
    healthDeliveries?: (
      days: 7 | 14,
      signal: AbortSignal,
    ) => Promise<HealthDeliveriesPayload>;
    /** Without it this Hub does not serve slot use yet. */
    healthUse?: (signal: AbortSignal) => Promise<HealthUsePayload>;
    /** Without it this Hub does not count prompt caching. */
    healthCaching?: (signal: AbortSignal) => Promise<HealthCachingPayload>;
    healthStall?: (signal: AbortSignal) => Promise<HealthStallPayload>;
  } = {},
) {
  const viewer = new LiveViewer(new ViewerProtocol(browser));
  let state: LiveState = {
    authority: {
      ...hello,
      fleetScope: options.fleetScope ?? "owned",
      capabilities: options.capabilities ?? ["work.read", "health.read"],
    },
    view: {
      cursor: snapshot.cursor,
      streamSeq: snapshot.streamSeq,
      health: { ...snapshot.health, ...options.health },
      rows: new Map(),
      inbox: new Map(),
    },
    phase: "live",
    confirmedAtMs: NOW,
    current: true,
    problem: undefined,
    diagnostic: undefined,
    dataVersion: 1,
    scopeEpoch: 0,
    now: NOW,
  };
  Object.defineProperty(viewer, "state", { get: () => state });
  let capacityFrom = options.capacityFrom ?? 0;
  Object.defineProperty(viewer, "capacityFrom", { get: () => capacityFrom });
  const asked: (string | undefined)[] = [];
  spyOn(viewer, "capacity").mockImplementation(
    async ({ limit, pageCursor }): Promise<HostCapacityReply["payload"]> => {
      asked.push(pageCursor);
      let answer: Reply = { items: options.health?.hosts ?? [] };
      try {
        if (options.reply) answer = await options.reply(pageCursor);
      } catch (error) {
        if (error instanceof ViewerError && error.retryMs)
          capacityFrom = state.now + error.retryMs;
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
  const unserved = () => Promise.reject(new ViewerError("not-found"));
  const rollout = mock(options.rollout ?? unserved);
  const priorities = mock(options.priorities ?? unserved);
  spyOn(viewer, "status").mockImplementation(((kind, signal) =>
    kind === "rollout.status"
      ? rollout(signal)
      : priorities(signal)) as LiveViewer["status"]);
  const healthTotals = spyOn(viewer, "healthTotals").mockImplementation(
    options.healthTotals ??
      (() => Promise.reject(new ViewerError("not-found"))),
  );
  const healthDeliveries = spyOn(viewer, "healthDeliveries").mockImplementation(
    options.healthDeliveries ??
      (() => Promise.reject(new ViewerError("not-found"))),
  );
  spyOn(viewer, "healthUse").mockImplementation(
    options.healthUse ?? (() => Promise.reject(new ViewerError("not-found"))),
  );
  const healthCaching = spyOn(viewer, "healthCaching").mockImplementation(
    options.healthCaching ?? unserved,
  );
  spyOn(viewer, "healthStall").mockImplementation(
    options.healthStall ?? unserved,
  );
  const fleet = new FleetHealth(viewer, options.hostId);
  const text = () => fleet.root.textContent ?? "";
  const tags = () =>
    [...fleet.root.querySelectorAll(".host-card")].map(
      (card) => card.querySelector(".tag")?.textContent,
    );
  return {
    [Symbol.dispose]: () => fleet.dispose(),
    fleet,
    viewer,
    asked,
    rollout,
    priorities,
    healthTotals,
    healthDeliveries,
    healthCaching,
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
