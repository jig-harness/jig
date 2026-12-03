import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { PoolIssue } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { applyStewardFacet } from "../lib/steward-facets.ts";

import { applyStewardRecords } from "../lib/steward-apply.ts";
import { stewardBacklog, type BacklogInput } from "../lib/steward-backlog.ts";
import { DEFAULT_PARK_CLASSES } from "../../shared/autonomy.ts";
import { closeStateDb } from "../lib/state.ts";
import {
  claimStewardRecord,
  keepStewardRun,
  recordBelongsToDigest,
  stewardRecords,
  submitStewardRecords,
  type StewardDigest,
} from "../lib/steward.ts";

const issue = (): PoolIssue => ({
  identifier: "#12",
  title: "Add a report",
  url: null,
  priority: 0,
  type: null,
  size: null,
  createdAt: "2026-01-01",
  updatedAt: "2026-01-02",
  state: { id: "todo", name: "Todo", type: "unstarted" },
  assignee: { id: "person", name: "alex" },
  labels: [],
  isEpic: false,
  hasOpenChildren: false,
  truncated: [],
});
const record = {
  kind: "facet" as const,
  target: "#12",
  facet: "priority" as const,
  value: 2 as const,
  reason: "Unblocks the reporting work",
};

function fixture() {
  let current = issue();
  const writes: unknown[] = [];
  const comments: string[] = [];
  const tracker = {
    poolIssue: async () => structuredClone(current),
    postComment: async (_key: string, body: string) => {
      comments.push(body);
    },
    updateIssue: async (_key: string, patch: unknown) => {
      writes.push(patch);
    },
  };
  return {
    tracker,
    writes,
    comments,
    current: () => current,
    set: (next: PoolIssue) => {
      current = next;
    },
  };
}

test("fills an empty facet and records the steward's reason", async () => {
  const f = fixture();
  expect(await applyStewardFacet(f.tracker, record, [issue()])).toEqual({
    ok: true,
    value: "applied",
  });
  expect(f.writes).toEqual([{ priority: 2 }]);
  expect(f.comments[0]).toContain("Steward");
  expect(f.comments[0]).toContain(record.reason);
});

test("preserves a facet a person set since the digest", async () => {
  const f = fixture();
  f.current().priority = 1;
  expect(await applyStewardFacet(f.tracker, record, [issue()])).toEqual({
    ok: true,
    value: "skipped",
  });
  expect(f.writes).toEqual([]);
  expect(f.comments).toEqual([]);
});

test("reads again after recording intent, preserving an intervening human edit", async () => {
  const f = fixture();
  f.tracker.postComment = async () => {
    f.current().priority = 4;
  };
  expect(await applyStewardFacet(f.tracker, record, [issue()])).toEqual({
    ok: true,
    value: "skipped",
  });
  expect(f.writes).toEqual([]);
});

test("refuses unknown targets, new assignees, holds and unmapped values", async () => {
  for (const change of [
    { identifier: "#99" },
    { assignee: { id: "other", name: "other" } },
    { labels: ["jig:hold"] },
    { labels: ["hitl:legal"] },
    { unmappedFacets: ["priority" as const] },
    { truncated: ["labels"] },
    { state: { id: "done", name: "Done", type: "completed" as const } },
  ]) {
    const f = fixture();
    f.set({ ...issue(), ...change });
    const result = await applyStewardFacet(f.tracker, record, [issue()]);
    expect(result.ok && result.value).toBe("skipped");
    expect(f.writes).toEqual([]);
  }
  const f = fixture();
  expect((await applyStewardFacet(f.tracker, record, [])).ok).toBe(false);
  expect(f.writes).toEqual([]);
});

test("rejects out-of-range values and reports a tracker failure", async () => {
  const f = fixture();
  expect(
    (await applyStewardFacet(f.tracker, { ...record, value: 0 }, [issue()])).ok,
  ).toBe(false);
  expect(
    (
      await applyStewardFacet(f.tracker, { ...record, value: "high" }, [
        issue(),
      ])
    ).ok,
  ).toBe(false);
  f.tracker.poolIssue = async () => {
    throw new Error("offline");
  };
  expect((await applyStewardFacet(f.tracker, record, [issue()])).ok).toBe(
    false,
  );
  expect(f.writes).toEqual([]);
});

test("respects configured human holds and fills type and size through their facet stores", async () => {
  const held = fixture();
  held.current().labels = ["person-required:legal"];
  expect(
    await applyStewardFacet(held.tracker, record, [issue()], {
      hitl: "person-required",
    }),
  ).toEqual({ ok: true, value: "skipped" });
  expect(held.writes).toEqual([]);
  for (const facet of ["type", "size"] as const) {
    const f = fixture();
    expect(
      await applyStewardFacet(
        f.tracker,
        { ...record, facet, value: facet === "type" ? "feature" : "small" },
        [issue()],
      ),
    ).toEqual({ ok: true, value: "applied" });
    expect(f.writes).toEqual([
      { [facet]: facet === "type" ? "feature" : "small" },
    ]);
  }
});

test.each(["refused", "skipped", "applied"] as const)(
  "the tick records a facet as %s",
  async (effect) => {
    const root = mkdtempSync(join(tmpdir(), "steward-facet-"));
    try {
      const repo = "example-org/facets";
      const observed = issue();
      const f = fixture();
      if (effect === "refused") observed.assignee = null;
      if (effect !== "applied") f.current().assignee = null;
      const input: BacklogInput = {
        slug: repo,
        queue: [observed],
        actions: [],
        drives: [],
        held: new Set(),
        running: [],
        records: [],
        labels: {},
        parkClasses: DEFAULT_PARK_CLASSES,
        station: { slug: repo, carriedBy: () => null, itemsOnForge: true },
      };
      const digest: StewardDigest = {
        version: 1,
        repo,
        queue: [observed],
        backlog: stewardBacklog(input).members,
        drives: [],
        passes: [],
        needs: [],
        failures: [],
        load: null,
      };
      keepStewardRun("source", digest, Date.now(), root);
      expect(submitStewardRecords("source", [record], root).ok).toBe(true);
      const state = {
        root,
        records: [],
        machine: { steward: { enabled: true } },
      } as unknown as Parameters<typeof applyStewardRecords>[0];
      const observation = {
        opened: {
          repo: { slug: repo },
          owner: true,
          stages: new Set(["steward"]),
          values: {},
          report: { unplaced: [] },
        },
        tracked: { tracker: f.tracker },
      } as unknown as Parameters<typeof applyStewardRecords>[1];
      await applyStewardRecords(state, observation);
      expect(stewardRecords(repo, root)[0]).toMatchObject({
        applied: true,
        effect,
      });
      if (effect === "refused")
        expect(stewardRecords(repo, root)[0]?.refusal?.reason).toContain(
          "not offered",
        );
      expect(f.writes).toEqual(effect === "applied" ? [{ priority: 2 }] : []);
      expect(f.comments).toHaveLength(effect === "applied" ? 1 : 0);
      if (effect !== "applied") {
        const next = { ...input, queue: [f.current()] };
        expect(
          recordBelongsToDigest(record, {
            ...digest,
            queue: [f.current()],
            backlog: stewardBacklog(next).members,
          }),
        ).toBe(false);
      }
    } finally {
      closeStateDb(root);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("reconciles a facet write that completed before its claimed record was settled", async () => {
  const root = mkdtempSync(join(tmpdir(), "steward-facet-reconcile-"));
  try {
    const repo = "example-org/facets";
    const f = fixture();
    const input: BacklogInput = {
      slug: repo,
      queue: [issue()],
      actions: [],
      drives: [],
      held: new Set(),
      running: [],
      records: [],
      labels: {},
      parkClasses: DEFAULT_PARK_CLASSES,
      station: { slug: repo, carriedBy: () => null, itemsOnForge: true },
    };
    const digest: StewardDigest = {
      version: 1,
      repo,
      queue: [issue()],
      backlog: stewardBacklog(input).members,
      drives: [],
      passes: [],
      needs: [],
      failures: [],
      load: null,
    };
    keepStewardRun("source", digest, Date.now(), root);
    expect(submitStewardRecords("source", [record], root).ok).toBe(true);
    const kept = stewardRecords(repo, root)[0];
    expect(kept).toBeDefined();
    if (!kept) return;
    expect(claimStewardRecord(kept.id, root)).toBe(true);
    f.current().priority = 2;
    const state = {
      root,
      records: [],
      machine: { steward: { enabled: true } },
    } as unknown as Parameters<typeof applyStewardRecords>[0];
    const observation = {
      opened: {
        repo: { slug: repo },
        owner: true,
        stages: new Set(["steward"]),
        values: {},
        report: { unplaced: [] },
      },
      tracked: { tracker: f.tracker },
    } as unknown as Parameters<typeof applyStewardRecords>[1];
    await applyStewardRecords(state, observation);
    expect(stewardRecords(repo, root)[0]).toMatchObject({
      applied: true,
      effect: "applied",
    });
    expect(f.writes).toEqual([]);
    expect(f.comments).toEqual([]);
  } finally {
    closeStateDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});
