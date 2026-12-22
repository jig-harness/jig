import { expect, test } from "bun:test";
import type {
  DeliveryHistory,
  WorkflowTransition,
} from "../../packages/protocol/src/contract/entry.ts";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { recordConnectorTrackerHistory } from "../../packages/hub/src/storage/connector-history.ts";
import { fixture } from "./hub-storage-fixture.ts";

const initial: WorkflowTransition = {
  eventKind: "workflow",
  eventId: "open",
  revision: 1,
  occurredAtMs: 1,
  state: "open",
};
const final = { ...initial, eventId: "close", occurredAtMs: 2, state: "done" };
function save(
  f: ReturnType<typeof fixture>,
  events: DeliveryHistory["events"],
  coverage: DeliveryHistory["coverage"] = "complete",
) {
  return recordConnectorTrackerHistory(drizzle(f.db), "tracker:tracker", {
    sourceInstanceId: "tracker",
    namespace: "local",
    itemId: "item",
    sourceRevision: 1,
    observedAtMs: 5,
    state: "done",
    deliveryHistory: { events, coverage },
  });
}

test("complete history requires a distinct chronology ending at the observed state", () => {
  using f = fixture();
  for (const events of [
    [],
    [initial],
    [initial, initial],
    [initial, { ...final, occurredAtMs: 1 }],
    [initial, { ...final, occurredAtMs: 6 }],
  ]) {
    expect(save(f, events)).toBe(false);
  }
  expect(save(f, [final, initial])).toBe(true);
  expect(save(f, [initial], "partial")).toBe(true);
  expect(save(f, [{ ...initial, state: "other" }], "partial")).toBe(false);
  expect(
    save(f, [{ ...initial, state: "other", revision: 2 }], "partial"),
  ).toBe(true);
  expect(save(f, [initial], "partial")).toBe(true);
  expect(f.db.query("SELECT COUNT(*) FROM event_record").values()).toEqual([
    [3],
  ]);
});

test("a scope commitment cannot duplicate a pull or replace a workflow event", () => {
  using f = fixture();
  const pull = { forgeId: "forge", repo: "group/project", prNumber: 1 };
  const scope = {
    eventKind: "scope" as const,
    eventId: "open",
    revision: 2,
    occurredAtMs: 3,
    criteriaDigest: `sha256:${"a".repeat(64)}`,
    requiredPulls: [pull],
  };
  expect(save(f, [{ ...scope, requiredPulls: [pull, pull] }], "partial")).toBe(
    false,
  );
  expect(save(f, [initial], "partial")).toBe(true);
  expect(save(f, [scope], "partial")).toBe(false);
  expect(save(f, [{ ...scope, eventId: "plan" }], "partial")).toBe(true);
});
