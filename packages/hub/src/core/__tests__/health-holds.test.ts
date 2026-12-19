import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { isHubCircuitBreakers } from "@jig/protocol/contract";
import { type BreakerRecord, initialRecord } from "../breaker.ts";
import { type KeyRegistration, createRegistry } from "../breaker-registry.ts";
import { projectHolds } from "../health-holds.ts";

const SECRET_DESTINATION =
  "https://tracker.internal.example/graphql?token=ghp_0123456789abcdefghijklmnopqrstuvwxyz";

function registration(name: string): KeyRegistration {
  return {
    key: `key-${name}`,
    scopeId: `scope-${name}`,
    destination: `${SECRET_DESTINATION}&dependency=${name}`,
    safeCheck: true,
    backoff: { baseMs: 1_000, capMs: 8_000 },
    probeLeaseMs: 10_000,
  };
}

function registryOf(...names: string[]) {
  const registry = createRegistry(names.map(registration));
  if (!registry.ok) throw new Error("fixture registry is invalid");
  return registry.value;
}

function held(
  name: string,
  overrides: Partial<BreakerRecord> = {},
): BreakerRecord {
  return {
    ...initialRecord(`key-${name}`, 3),
    state: "open",
    cause: "unreachable",
    heldSinceAtMs: 1_765_900_490_000,
    failures: 2,
    nextProbeAtMs: 1_765_900_520_000,
    probeGeneration: 41,
    ...overrides,
  };
}

const all = () => true;

describe("health holds projection", () => {
  test("reproduces the accepted Health fixture", () => {
    const fixture = JSON.parse(
      readFileSync(
        new URL(
          "../../../../../design/hub-protocol/fixtures/accepted/health-holds.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { payload: { hubCircuitBreakers: unknown } };
    const registry = createRegistry([
      { ...registration("a"), key: "tracker-read", scopeId: "tracker-read-a" },
      { ...registration("b"), key: "delivery", scopeId: "delivery-b" },
    ]);
    if (!registry.ok) throw new Error("fixture registry is invalid");
    const projection = projectHolds(
      registry.value,
      [
        held("a", {
          key: "tracker-read",
          state: "half-open",
          heldSinceAtMs: 1_765_900_490_000,
          probe: {
            owner: "owner-secret",
            coordinatorFence: 99,
            expiresAtMs: 1_765_900_515_000,
          },
        }),
        held("b", {
          key: "delivery",
          state: "operator",
          heldSinceAtMs: 1_765_900_495_000,
          cause: "server-fault",
          nextProbeAtMs: null,
        }),
        initialRecord("closed-key", 3),
      ],
      all,
    );
    expect(projection).toEqual(
      fixture.payload.hubCircuitBreakers as typeof projection,
    );
    expect(isHubCircuitBreakers(projection)).toBe(true);
  });

  test("shows each recovery state in the contract's shape", () => {
    const projection = projectHolds(
      registryOf("a", "b", "c"),
      [
        held("a"),
        held("b", {
          state: "half-open",
          probe: {
            owner: "o",
            coordinatorFence: 1,
            expiresAtMs: 1_765_900_530_000,
          },
        }),
        held("c", { state: "operator", nextProbeAtMs: null }),
      ],
      all,
    );
    expect(projection.holds.map((hold) => hold.recovery)).toEqual([
      { state: "open", nextProbeAtMs: 1_765_900_520_000 },
      { state: "half-open", probeExpiresAtMs: 1_765_900_530_000 },
      { state: "operator" },
    ]);
    expect(projection.complete).toBe(true);
    expect(isHubCircuitBreakers(projection)).toBe(true);
  });

  test("a hidden dependency is filtered out first and leaves no trace, not even in `complete`", () => {
    const visible = (scopeId: string) => scopeId !== "scope-hidden";
    const projection = projectHolds(
      registryOf("a", "hidden"),
      [held("a"), held("hidden")],
      visible,
    );
    const without = projectHolds(registryOf("a"), [held("a")], all);
    expect(projection).toEqual(without);
    expect(projection.complete).toBe(true);
    expect(projection.holds.map((hold) => hold.scopeId)).toEqual(["scope-a"]);
    expect(JSON.stringify(projection)).not.toContain("hidden");
    expect(isHubCircuitBreakers(projection)).toBe(true);
  });

  test("a held key the registry does not know leaves no trace, not even in `complete`", () => {
    const projection = projectHolds(
      registryOf("a"),
      [held("a"), held("stranger")],
      all,
    );
    expect(projection.complete).toBe(true);
    expect(projection.holds).toHaveLength(1);
    expect(JSON.stringify(projection)).not.toContain("stranger");
    expect(isHubCircuitBreakers(projection)).toBe(true);
  });

  test("exactly the contract's limit is complete, one more is cut and incomplete", () => {
    const names = Array.from({ length: 65 }, (_, index) => `k${index}`);
    // A registry bounds its keys at the limit, so a longer one stands in for a registry that outgrew it.
    const entries = names.map(registration);
    const registry = {
      get: (key: string) => entries.find((entry) => entry.key === key),
      list: () => entries,
    };
    const records = names.map((name, index) =>
      held(name, { heldSinceAtMs: 1_765_900_000_000 + index }),
    );
    const full = projectHolds(registry, records.slice(0, 64), all);
    expect(full.holds).toHaveLength(64);
    expect(full.complete).toBe(true);
    expect(isHubCircuitBreakers(full)).toBe(true);
    const over = projectHolds(registry, records, all);
    expect(over.holds).toHaveLength(64);
    expect(over.complete).toBe(false);
    expect(isHubCircuitBreakers(over)).toBe(true);
  });

  test("leaks no destination, owner, fence, generation, key or reason", () => {
    const projection = projectHolds(
      registryOf("a"),
      [
        held("a", {
          state: "half-open",
          probe: {
            owner: "owner-secret",
            coordinatorFence: 424242,
            expiresAtMs: 1_765_900_530_000,
          },
          probeGeneration: 987654,
        }),
      ],
      all,
    );
    const text = JSON.stringify(projection);
    for (const forbidden of [
      "ghp_",
      "tracker.internal",
      "owner-secret",
      "424242",
      "987654",
      "key-a",
      "generation",
      "owner",
      "fence",
      "reason",
      "destination",
    ])
      expect(text).not.toContain(forbidden);
    expect(Object.keys(projection.holds[0] ?? {}).sort()).toEqual([
      "cause",
      "heldSinceAtMs",
      "recovery",
      "scopeId",
    ]);
  });

  test("a hold that cannot be projected makes the answer incomplete", () => {
    const projection = projectHolds(
      registryOf("a"),
      [held("a", { nextProbeAtMs: null }), held("a", { cause: null })],
      all,
    );
    expect(projection).toEqual({ complete: false, holds: [] });
  });

  test("orders holds by age then scope for a stable answer", () => {
    const projection = projectHolds(
      registryOf("a", "b", "c"),
      [
        held("c", { heldSinceAtMs: 5 }),
        held("b", { heldSinceAtMs: 5 }),
        held("a", { heldSinceAtMs: 9 }),
      ],
      all,
    );
    expect(projection.holds.map((hold) => hold.scopeId)).toEqual([
      "scope-b",
      "scope-c",
      "scope-a",
    ]);
  });
});
