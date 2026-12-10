/**
 * The hub's host read handler (`core/world-host-read.ts`) over an in-memory
 * store: a host's authorization, the store and its ports, and an upstream
 * reader the test answers for.
 */
import { expect } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import { NO_LINEAR_ROWS } from "./linear-stubs.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import type { Authorized } from "../../core/host-operations.ts";
import { repositoryPartition } from "../../core/partitions.ts";
import type { UnitContext } from "../../core/unit.ts";
import type { worldReader } from "../../core/world-reader.ts";
import { writeWorld } from "../../core/world-operations.ts";
import { openHubSqlite } from "../../process/sqlite.ts";
import { createStorage } from "../storage.ts";

export const REPO = "example/repository";
export const TARGET = { kind: "pull", repository: REPO, pull: 1 };

export function host(id: string): Authorized {
  return {
    host: id,
    request: {
      name: id,
      user: "example",
      machineId: id,
      publicKey: "test",
      releaseAt: 0,
      version: "0.0.0",
      repositories: [REPO],
      queues: ["ENG"],
    },
    scope: { repositories: [REPO], queues: ["ENG"] },
    kind: "host",
    nextExpiresAt: null,
    revokedAt: null,
    enrolledAt: 0,
    expiresAt: Number.MAX_SAFE_INTEGER,
  };
}

export function fixture() {
  const sqlite = openHubSqlite(":memory:");
  if (!sqlite.ok) throw new Error(sqlite.failure.reason);
  const ports = fakePorts();
  const context: UnitContext = {
    unit: "host:read",
    signal: new AbortController().signal,
    deadlineAt: ports.clock.now() + 1_000,
  };
  return {
    ports: { ...ports, storage: createStorage(sqlite.value.db, sqlite.value) },
    context,
    close: () => sqlite.value.close(),
  };
}

export function upstream(
  read: ReturnType<typeof worldReader>["read"],
): ReturnType<typeof worldReader> {
  return {
    ...NO_LINEAR_ROWS,
    read,
    inventory: async () => ok({ writes: [], next: null }),
  };
}

export async function saveStalePull(
  ports: ReturnType<typeof fixture>["ports"],
  context: UnitContext,
) {
  const at = ports.clock.now();
  const saved = await ports.storage.run(
    context,
    repositoryPartition(REPO),
    writeWorld,
    {
      writes: [{ target: "pull:1", kind: "pull", facts: [] }],
      read: { at: at - 1, swept: false },
      now: at - 1,
      applied: [],
    },
  );
  expect(saved.ok).toBe(true);
  return at;
}

/** `ports` with every event it emits kept in `events`. */
export function observing(ports: ReturnType<typeof fixture>["ports"]) {
  const events: Array<{ name: string; code?: string; fields?: unknown }> = [];
  const observed = {
    ...ports,
    observability: {
      ...ports.observability,
      event: (unit: UnitContext, event: (typeof events)[number]) => {
        events.push(event);
        return ports.observability.event(unit, event as never);
      },
    },
  } as typeof ports;
  return { observed, events };
}
