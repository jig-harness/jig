import { expect, it } from "bun:test";
import { renderExecutionPlan } from "../../skills/do-item/scripts/lib/execution-plan.ts";
import {
  LinearApiError,
  linearTracker,
} from "../../skills/do-item/scripts/lib/tracker/linear.ts";
import { parseTrackerConfig } from "../../skills/do-item/scripts/lib/tracker/config.ts";
import { readPickups } from "../lib/sources/tracker.ts";
import type { DispatchSection } from "../lib/types.ts";
import { FakeLinear } from "./served-linear-fake.ts";

const person = "person@example.invalid";
const people = [{ name: "Person", forge: [], tracker: { linear: person } }];
const history = "TrackerAssignmentHistory";

function read(tracker: ReturnType<typeof linearTracker>) {
  const saved = new Map<string, unknown>();
  const cache = {
    get: <T>(key: string) => (saved.get(key) as T) ?? null,
    set: (key: string, value: unknown) => {
      saved.set(key, value);
    },
  };
  return readPickups(
    () => tracker,
    { identity: null } as DispatchSection,
    undefined,
    { people, cache, nowMs: 1, headroom: true },
  );
}

function executionPlan() {
  return `## Execution Plan\n${renderExecutionPlan({
    epic: "ENG-1",
    intent: "Deliver the epic",
    steps: [
      { issue: "ENG-2", band: 1, lane: "a", gate: "agent" },
      { issue: "ENG-3", band: 1, lane: "b", gate: "agent" },
      { issue: "ENG-4", band: 2, lane: "a", gate: "agent" },
    ],
    edges: [
      {
        from: "ENG-2",
        to: "ENG-4",
        kind: "dependency",
        reason: "requires the first step",
        completion: "done",
      },
    ],
    gates: [],
  })}`;
}

for (const planned of [false, true]) {
  it(`places the remaining children after a Linear reassignment (${planned ? "with" : "without"} a plan)`, async () => {
    const fake = new FakeLinear();
    fake.add({
      identifier: "ENG-1",
      assignee: person,
      labels: ["epic"],
      description: planned ? executionPlan() : "",
    });
    fake.add({ identifier: "ENG-2", parent: "ENG-1", assignee: person });
    fake.add({ identifier: "ENG-3", parent: "ENG-1" });
    fake.add({ identifier: "ENG-4", parent: "ENG-1" });
    fake.touch("ENG-2", "2026-11-02T00:00:00.000Z", {
      assignee: "other@example.invalid",
    });

    const tracker = fake.tracker();
    if (!planned) {
      // More relations than the queue carries force a separate read.
      fake.touch("ENG-2", "2026-11-03T00:00:00.000Z", {
        blockedBy: Array.from({ length: 21 }, (_, i) => `ENG-${i + 10}`),
      });
      const listRelations = tracker.listRelations.bind(tracker);
      tracker.listRelations = (key) =>
        key === "ENG-2"
          ? Promise.reject(
              new LinearApiError("relations timed out", null, "unreachable"),
            )
          : listRelations(key);
    }

    const result = await read(tracker);

    expect(result.read).toMatchObject({ ok: true });
    expect(result.wanted.map((item) => item.key).sort()).toEqual(
      planned ? ["ENG-3"] : ["ENG-3", "ENG-4"],
    );
    if (planned)
      expect(result.unplaced).toContainEqual(
        expect.objectContaining({
          target: "ENG-4",
          reason: expect.stringContaining("waiting on ENG-2 (not started)"),
        }),
      );
    expect(result.unplaced.map((item) => item.target)).not.toContain("ENG-2");
    expect(
      fake.requests.filter((operation) => operation === history),
    ).toHaveLength(1);
  });
}

it("keeps the Linear transport failure class when direct assignment history fails", async () => {
  const fake = new FakeLinear();
  fake.add({ identifier: "ENG-1", assignee: person });
  const result = await read(
    linearTracker({
      team: "ENG",
      states: parseTrackerConfig({}).states,
      transport: async (query, variables, signal) => {
        if (query.includes(`query ${history}`))
          throw new LinearApiError("history timed out", null, "unreachable");
        return fake.transport(query, variables, signal);
      },
    }),
  );

  expect(result.read).toMatchObject({
    ok: false,
    failure: { class: "unreachable" },
  });
  expect(result.unplaced).toContainEqual(
    expect.objectContaining({
      reason: expect.stringContaining("history timed out"),
    }),
  );
});
