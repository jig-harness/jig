/**
 * Reading an epic through the tracker port: the snapshot's shape, the
 * relations in both directions (outside the epic too), fail-closed reads and
 * the list of open epics a sweep ranks.
 */
import { describe, expect, it } from "bun:test";
import type { OpsCheck } from "../../../../packages/harness/src/skills/plan-epic/lib/model.ts";
import {
  fetchSnapshot,
  listOpenEpics,
  ShapeError,
} from "../../../../packages/harness/src/skills/plan-epic/lib/tracker-read.ts";
import { SETTINGS } from "./fixtures.ts";
import { MemoryTracker, memoryIssue, memoryState } from "./memory-tracker.ts";

const ctx = { settings: SETTINGS };

function epicOf(...children: Array<Parameters<typeof memoryIssue>>) {
  const t = new MemoryTracker([
    memoryIssue("ENG-1", {
      isEpic: true,
      labels: ["epic"],
      priority: 2,
      description: "## Outcome\n\nShip it.",
    }),
  ]);
  for (const [key, over] of children)
    t.add(memoryIssue(key, { parent: "ENG-1", ...over }));
  return t;
}

describe("fetchSnapshot", () => {
  it("reads the epic, each child's facets and the tracker's settings", async () => {
    const t = epicOf(
      ["ENG-3", { size: "large", priority: 1, assignee: "ada" }],
      ["ENG-2", { labels: ["hitl"] }],
    );
    const snap = await fetchSnapshot(t, "ENG-1", { ...ctx, nowMs: 0 });
    expect(snap.version).toBe(1);
    expect(snap.fetchedAt).toBe("1970-01-01T00:00:00.000Z");
    expect(snap.tracker).toEqual({ adapter: "linear", team: "ENG" });
    expect(snap.settings).toEqual(SETTINGS);
    expect(snap.epic).toMatchObject({
      identifier: "ENG-1",
      priority: 2,
      description: "## Outcome\n\nShip it.",
      labels: ["epic"],
    });
    // Children come back sorted by key, whatever order the tracker lists.
    expect(snap.children.map((c) => c.identifier)).toEqual(["ENG-2", "ENG-3"]);
    expect(snap.children[1]).toMatchObject({
      size: "large",
      priority: 1,
      assignee: "ada",
      state: { name: "Todo", type: "unstarted" },
    });
    expect(snap.children[0]?.labels).toEqual(["hitl"]);
    expect(snap.opsChecks).toEqual({});
  });

  it("refuses an epic the tracker does not have", async () => {
    await expect(
      fetchSnapshot(new MemoryTracker(), "ENG-9", ctx),
    ).rejects.toBeInstanceOf(ShapeError);
  });

  it("maps relations in both directions, outside the epic too", async () => {
    const t = epicOf(["ENG-2", {}], ["ENG-3", {}]);
    t.add(memoryIssue("ENG-90", { priority: 1, labels: ["manual-ops"] }));
    t.add(memoryIssue("ENG-91", { state: memoryState("canceled") }));
    t.block("ENG-2", "ENG-3");
    t.block("ENG-90", "ENG-2");
    t.block("ENG-3", "ENG-91");
    t.duplicates.push(["ENG-3", "ENG-91"]);
    t.related.push(["ENG-2", "ENG-91"]);
    const snap = await fetchSnapshot(t, "ENG-1", ctx);
    const [two, three] = snap.children;
    expect(
      two?.relations.map((r) => `${r.type}:${r.other.identifier}`).sort(),
    ).toEqual(["blocks:ENG-3", "related:ENG-91"]);
    expect(
      two?.inverseRelations.map((r) => `${r.type}:${r.other.identifier}`),
    ).toEqual(["blocks:ENG-90"]);
    expect(
      three?.relations.map((r) => `${r.type}:${r.other.identifier}`).sort(),
    ).toEqual(["blocks:ENG-91", "duplicate:ENG-91"]);
    expect(
      three?.inverseRelations.map((r) => `${r.type}:${r.other.identifier}`),
    ).toEqual(["blocks:ENG-2"]);
    // The far side of an outside relation carries its own state and labels.
    const outside = two?.inverseRelations[0]?.other;
    expect(outside).toMatchObject({
      identifier: "ENG-90",
      priority: 1,
      labels: ["manual-ops"],
      state: { type: "unstarted" },
    });
    expect(three?.relations[0]?.other.state.type).toBe("canceled");
  });

  it("reads an outside issue the tracker cannot return as an open `unknown` placeholder", async () => {
    const t = epicOf(["ENG-2", {}]);
    t.blocks.push(["ENG-77", "ENG-2"]);
    const snap = await fetchSnapshot(t, "ENG-1", ctx);
    const other = snap.children[0]?.inverseRelations[0]?.other;
    expect(other).toMatchObject({
      identifier: "ENG-77",
      state: { name: "unknown", type: "unknown" },
    });
  });

  it("reads children in one request per batch where the adapter reads several keys", async () => {
    const t = epicOf(["ENG-2", {}], ["ENG-3", {}]);
    const asked: string[][] = [];
    t.poolIssues = async (keys) => {
      asked.push([...keys]);
      const out = new Map<string, Awaited<ReturnType<typeof t.poolIssue>>>();
      for (const key of keys) out.set(key, await t.poolIssue(key));
      return out;
    };
    await fetchSnapshot(t, "ENG-1", ctx);
    expect(asked).toEqual([["ENG-2", "ENG-3"]]);
  });

  it("fails closed on a child the listing names but a read does not return", async () => {
    const t = epicOf(["ENG-2", {}], ["ENG-3", {}]);
    const read = t.poolIssue.bind(t);
    t.poolIssue = async (key) => (key === "ENG-3" ? null : read(key));
    await expect(fetchSnapshot(t, "ENG-1", ctx)).rejects.toThrow(
      /ENG-3 is listed as a child of ENG-1 but could not be read/,
    );
  });

  it("fails closed on a pool read that could not take a nested list in full", async () => {
    const t = epicOf(["ENG-2", {}]);
    const read = t.poolIssue.bind(t);
    t.poolIssue = async (key) => {
      const issue = await read(key);
      return issue && key === "ENG-2"
        ? { ...issue, truncated: ["labels"] }
        : issue;
    };
    await expect(fetchSnapshot(t, "ENG-1", ctx)).rejects.toThrow(
      /ENG-2: the read could not take labels in full/,
    );
  });

  it("fails closed on a child listed twice", async () => {
    const t = epicOf(["ENG-2", {}]);
    const list = t.listChildren.bind(t);
    t.listChildren = async (key) => {
      const children = await list(key);
      return [...children, ...children];
    };
    await expect(fetchSnapshot(t, "ENG-1", ctx)).rejects.toThrow(
      /listed twice/,
    );
  });

  it("passes a failed listing through instead of planning over part of it", async () => {
    const t = epicOf(["ENG-2", {}]);
    t.failOn = (op) =>
      op === "listChildren" ? new Error("listing cut off") : undefined;
    await expect(fetchSnapshot(t, "ENG-1", ctx)).rejects.toThrow(
      "listing cut off",
    );
  });

  it("passes a failed relation read through", async () => {
    const t = epicOf(["ENG-2", {}]);
    t.failOn = (op) =>
      op === "listRelations" ? new Error("relations unavailable") : undefined;
    await expect(fetchSnapshot(t, "ENG-1", ctx)).rejects.toThrow(
      "relations unavailable",
    );
  });

  it("counts a child with sub-issues of its own", async () => {
    const t = epicOf(["ENG-2", {}]);
    t.add(memoryIssue("ENG-20", { parent: "ENG-2" }));
    const snap = await fetchSnapshot(t, "ENG-1", ctx);
    expect(snap.children[0]?.childCount).toBe(1);
  });
});

describe("the ops check", () => {
  const waiting = () =>
    epicOf(
      ["ENG-2", { state: memoryState("ops_pending") }],
      ["ENG-3", {}],
      ["ENG-4", { state: memoryState("ops_pending") }],
      ["ENG-5", { state: memoryState("done") }],
    );

  it("asks only for the open children waiting on an operator step", async () => {
    const asked: string[] = [];
    const checkOps = async (key: string): Promise<OpsCheck> => {
      asked.push(key);
      return key === "ENG-2"
        ? { status: "complete", evidence: "rolled out" }
        : { status: "incomplete", evidence: null };
    };
    const snap = await fetchSnapshot(waiting(), "ENG-1", { ...ctx, checkOps });
    expect(asked).toEqual(["ENG-2", "ENG-4"]);
    expect(snap.opsChecks).toEqual({
      "ENG-2": { status: "complete", evidence: "rolled out" },
      "ENG-4": { status: "incomplete", evidence: null },
    });
  });

  it("records `unchecked` for each such child when no command is configured", async () => {
    const snap = await fetchSnapshot(waiting(), "ENG-1", ctx);
    expect(Object.keys(snap.opsChecks)).toEqual(["ENG-2", "ENG-4"]);
    expect(snap.opsChecks["ENG-2"]).toEqual({
      status: "unchecked",
      reason: "no plan_epic.ops_check_command is configured",
    });
  });
});

describe("listOpenEpics", () => {
  const epic = (key: string, over = {}) =>
    memoryIssue(key, { isEpic: true, labels: ["epic"], ...over });

  it("lists the open epics by key, sorted, and leaves finished ones out", async () => {
    const t = new MemoryTracker([
      epic("ENG-9"),
      epic("ENG-2"),
      epic("ENG-5", { state: memoryState("done") }),
      memoryIssue("ENG-7", { labels: ["bug"] }),
    ]);
    const epics = await listOpenEpics(t, SETTINGS);
    expect(epics.map((e) => e.identifier)).toEqual(["ENG-2", "ENG-9"]);
    expect(t.reads[0]).toBe("reach ");
  });

  it("passes an unreachable scope through before listing anything", async () => {
    const t = new MemoryTracker([epic("ENG-2")]);
    t.failOn = (op) => (op === "reach" ? new Error("no answer") : undefined);
    await expect(listOpenEpics(t, SETTINGS)).rejects.toThrow("no answer");
    expect(t.reads.some((r) => r.startsWith("openIssues"))).toBe(false);
  });

  it("refuses an empty answer for an epic label the tracker does not have", async () => {
    const t = new MemoryTracker([memoryIssue("ENG-7", { labels: ["bug"] })]);
    await expect(listOpenEpics(t, SETTINGS)).rejects.toThrow(
      /the label 'epic' does not exist/,
    );
  });

  it("reports an empty list when the label exists but no epic is open", async () => {
    const t = new MemoryTracker([
      epic("ENG-5", { state: memoryState("done") }),
    ]);
    expect(await listOpenEpics(t, SETTINGS)).toEqual([]);
  });

  it("does not insist on the label when epics are also recognised by native type", async () => {
    expect(
      await listOpenEpics(new MemoryTracker(), SETTINGS, ["Epic"]),
    ).toEqual([]);
  });

  it("fails closed on a listing that could not take an issue in full", async () => {
    const t = new MemoryTracker([epic("ENG-2")]);
    const open = t.openIssues.bind(t);
    t.openIssues = async (query) =>
      (await open(query)).map((i) => ({ ...i, truncated: ["labels"] }));
    await expect(listOpenEpics(t, SETTINGS)).rejects.toThrow(
      /ENG-2: the listing could not take labels in full/,
    );
  });

  it("fails closed on an epic listed twice", async () => {
    const t = new MemoryTracker([epic("ENG-2")]);
    const open = t.openIssues.bind(t);
    t.openIssues = async (query) => {
      const found = await open(query);
      return [...found, ...found];
    };
    await expect(listOpenEpics(t, SETTINGS)).rejects.toThrow(/listed twice/);
  });
});

describe("the in-memory tracker the planner's tests stand on", () => {
  it("names the canonical states and lists comments as the port does", async () => {
    const t = epicOf(["ENG-2", {}]);
    const name: string = t.stateName("done");
    expect(name).toBe(memoryState("done").name);
    await t.postComment("ENG-2", "a reason");
    expect(await t.issueComments("ENG-2")).toEqual({
      uuid: "ENG-2",
      comments: [
        {
          body: "a reason",
          trusted: true,
          self: true,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
    });
  });
});
