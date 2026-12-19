/** The Linear dispatch source's reads a hub's copy of a queue is compared with and taken apart by. */
import { describe, expect, it } from "bun:test";
import assert from "node:assert/strict";
import { queueNodeFields } from "../../../shared/linear-queue-selection.ts";
import { parseTrackerConfig } from "../../../shared/tracker/config.ts";
import {
  type LinearTransport,
  linearTracker,
} from "../../../shared/tracker/linear.ts";
import type { DispatchSource } from "../../../shared/tracker/port.ts";

const conn = (
  nodes: unknown[],
  more = false,
  endCursor: string | null = null,
) => ({
  pageInfo: { hasNextPage: more, endCursor },
  nodes,
});

function node(identifier: string, createdAt: string): Record<string, unknown> {
  return {
    identifier,
    title: identifier,
    url: null,
    priority: 2,
    estimate: null,
    createdAt,
    updatedAt: createdAt,
    state: { id: "s1", name: "Todo", type: "unstarted" },
    assignee: { id: "u1", name: "dana" },
    labels: conn([]),
    allChildren: { nodes: [] },
    children: conn([]),
    relations: conn([
      {
        type: "blocks",
        relatedIssue: { identifier: "ENG-9", state: { type: "completed" } },
      },
    ]),
    inverseRelations: conn([]),
    parent: null,
  };
}

function source(
  answer: (query: string, variables: Record<string, unknown>) => unknown,
) {
  const calls: { query: string; variables: Record<string, unknown> }[] = [];
  const transport: LinearTransport = async (query, variables) => {
    calls.push({ query, variables });
    return answer(query, variables);
  };
  const tracker = linearTracker({
    team: "ENG",
    states: parseTrackerConfig({}).states,
    transport,
  });
  const native = tracker.dispatchSource;
  assert(native !== undefined);
  return { native: native as DispatchSource, calls };
}

describe("the Linear dispatch source's reads for a hub's copy", () => {
  it("selects each queue node as the shared selection does", async () => {
    const { native, calls } = source(() => ({ issues: conn([]) }));
    await native.queue("dana");
    expect(calls[0]?.query).toContain(queueNodeFields("estimate"));
    expect(calls[0]?.query).toContain("nodes { id identifier }");
  });

  it("answers its queue newest first, whatever order the pages hold", async () => {
    const { native } = source(() => ({
      issues: conn([
        node("ENG-1", "2026-10-01T00:00:00.000Z"),
        node("ENG-3", "2026-10-03T00:00:00.000Z"),
        node("ENG-4", "2026-10-03T00:00:00.000Z"),
        node("ENG-2", "2026-10-02T00:00:00.000Z"),
      ]),
    }));
    const rows = await native.queue("dana");
    expect(rows.map((row) => row.identifier)).toEqual([
      "ENG-3",
      "ENG-4",
      "ENG-2",
      "ENG-1",
    ]);
  });

  it("takes a node apart with rawRow as its queue read does", async () => {
    const raw = node("ENG-5", "2026-10-05T00:00:00.000Z");
    const { native } = source(() => ({ issues: conn([raw]) }));
    const [read] = await native.queue("dana");
    expect(native.rawRow?.(structuredClone(raw))).toEqual(read);
    expect(() => native.rawRow?.({ identifier: "ENG-6" })).toThrow();
  });

  it("reads every page of the teams its key sees", async () => {
    const { native, calls } = source((_query, variables) =>
      variables.after == null
        ? { teams: conn([{ id: "t-b" }], true, "c1") }
        : { teams: conn([{ id: "t-a" }]) },
    );
    expect(await native.teams?.()).toEqual(["t-a", "t-b"]);
    expect(calls.map((call) => call.variables.after ?? null)).toEqual([
      null,
      "c1",
    ]);
  });

  it("resolves an identity to the users its assignee clause matches, unknown past one page", async () => {
    let more = false;
    const { native, calls } = source(() => ({
      users: conn([{ id: "u2" }, { id: "u1" }], more),
    }));
    expect(await native.assignees?.("Dana")).toEqual(["u1", "u2"]);
    expect(calls[0]?.query).toContain("includeDisabled: true");
    expect(calls[0]?.query).toContain("email: { eqIgnoreCase: $who }");
    expect(calls[0]?.query).toContain("displayName: { eqIgnoreCase: $who }");
    expect(calls[0]?.variables).toEqual({ who: "Dana" });
    more = true;
    expect(await native.assignees?.("Dana")).toBeNull();
  });
});
