import { describe, expect, test } from "bun:test";
import {
  type KeyRegistration,
  MAX_REGISTERED_KEYS,
  createRegistry,
} from "../breaker-registry.ts";

function entry(
  index: number,
  overrides: Partial<KeyRegistration> = {},
): KeyRegistration {
  return {
    key: `key-${index}`,
    scopeId: `scope-${index}`,
    destination: `https://dependency-${index}.internal.example`,
    safeCheck: true,
    backoff: { baseMs: 1_000, capMs: 8_000 },
    probeLeaseMs: 10_000,
    ...overrides,
  };
}

describe("breaker registry", () => {
  test("registers a bounded set of keys", () => {
    const full = Array.from({ length: MAX_REGISTERED_KEYS }, (_, index) =>
      entry(index),
    );
    expect(createRegistry(full).ok).toBe(true);
    expect(createRegistry([...full, entry(MAX_REGISTERED_KEYS)]).ok).toBe(
      false,
    );
  });

  test("keeps a public scope id apart from the destination", () => {
    const registry = createRegistry([entry(1)]);
    expect(registry.ok && registry.value.get("key-1")?.scopeId).toBe("scope-1");
    expect(registry.ok && registry.value.get("missing")).toBeUndefined();
  });

  test("refuses duplicates and values the contract would reject", () => {
    const bad = [
      [entry(1), entry(1)],
      [entry(1), entry(2, { scopeId: "scope-1" })],
      [entry(1, { scopeId: "has space" })],
      [entry(1, { scopeId: "x".repeat(129) })],
      [entry(1, { key: "" })],
      [entry(1, { destination: "" })],
      [entry(1, { probeLeaseMs: 0 })],
      [entry(1, { backoff: { baseMs: 5, capMs: 1 } })],
    ];
    for (const entries of bad) {
      const registry = createRegistry(entries);
      expect(registry.ok ? "registered" : registry.failure.code).toBe(
        "registry-invalid",
      );
    }
  });
});
