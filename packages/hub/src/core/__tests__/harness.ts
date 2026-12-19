// Scope: the shared fixture of the breaker tests: a scripted clock, the in-memory store and
// budget, and two registered keys, one with a safe recovery check and one without.
import { createMemoryBreakerStore } from "../../adapters/memory-breaker-store.ts";
import {
  type MemoryBudget,
  createMemoryBudget,
} from "../../adapters/memory-budget.ts";
import { type BreakerRegistry, createRegistry } from "../breaker-registry.ts";
import type { BreakerStore } from "../breaker-store.ts";
import { createTimeTrust } from "../clock.ts";
import type {
  GovernedDependencies,
  ProbeRequest,
  ProbeSend,
  SendResult,
} from "../governed-call.ts";
import { type ScriptedClock, createScriptedClock } from "./scripted-clock.ts";

export const TRACKER = "tracker-read";
export const DELIVERY = "delivery";
const DESTINATION = "https://tracker.internal.example/graphql";

let nextRequestId = 0;

/** A fresh attempt identity, as a durable caller supplies. */
export function uniqueRequestId(prefix = "test-attempt"): string {
  nextRequestId += 1;
  return `${prefix}-${nextRequestId}`;
}

export interface Harness extends GovernedDependencies {
  readonly clock: ScriptedClock;
  readonly budget: MemoryBudget;
  readonly registry: BreakerRegistry;
}

export function createHarness(
  options: { capacity?: number; resetAtMs?: number; store?: BreakerStore } = {},
): Harness {
  const clock = createScriptedClock();
  const registry = createRegistry([
    {
      key: TRACKER,
      scopeId: "tracker-read-a",
      destination: DESTINATION,
      safeCheck: true,
      backoff: { baseMs: 10_000, capMs: 80_000 },
      probeLeaseMs: 15_000,
    },
    {
      key: DELIVERY,
      scopeId: "delivery-b",
      destination: "https://delivery.internal.example/hooks",
      safeCheck: false,
      backoff: { baseMs: 10_000, capMs: 80_000 },
      probeLeaseMs: 15_000,
    },
  ]);
  if (!registry.ok) throw new Error("fixture registry is invalid");
  const trust = createTimeTrust(clock, {
    acceptedSkewMs: 1_000,
    settleMs: 30_000,
  });
  return {
    clock,
    store: options.store ?? createMemoryBreakerStore({ recoveryEpoch: 1 }),
    budget: createMemoryBudget({
      capacity: options.capacity ?? 100,
      clock,
      trust,
      ...(options.resetAtMs === undefined
        ? {}
        : { resetAtMs: options.resetAtMs }),
    }),
    registry: registry.value,
    trust,
  };
}

export const unreachableExhausted: SendResult<string> = {
  kind: "remote-failure",
  cause: "unreachable",
  exhausted: true,
};

/** A send a test releases by hand; `sends` counts how many requests left. */
export function controlledSend<Result>() {
  const gate = Promise.withResolvers<Result>();
  let sends = 0;
  return {
    send: () => {
      sends += 1;
      return gate.promise;
    },
    release: (result: Result) => gate.resolve(result),
    sends: () => sends,
  };
}

export function probeRequest(
  overrides: Partial<ProbeRequest> & { send: ProbeRequest["send"] },
): ProbeRequest {
  return {
    key: TRACKER,
    requestId: uniqueRequestId("probe-attempt"),
    owner: "owner-a",
    coordinatorFence: 7,
    currentFence: () => 7,
    cost: 1,
    ...overrides,
  };
}

export const probeOk = (): Promise<ProbeSend> =>
  Promise.resolve({ kind: "success" });
