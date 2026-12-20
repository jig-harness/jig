import { describe, expect, it } from "bun:test";
import { TrackerRateLimited } from "../../shared/outbound/budget.ts";
import { OutboundError } from "../../shared/outbound/failure.ts";
import {
  encodeEpicAcceptRequest,
  epicDescHash,
} from "../../shared/epic-closure.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import { EpicSweepError } from "../../skills/do-item/scripts/lib/epic-sweep-plan.ts";
import type { ReconcileVocabulary } from "../../skills/do-item/scripts/reconcile_parent_status.ts";
import type {
  CommentFact,
  Tracker,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";
import {
  epicInspectionBudget,
  inspectFinishedEpics,
} from "../lib/sources/epic-acceptance-inspection.ts";
import { sharedView } from "../lib/sources/served-reads.ts";
import type { PickupReads } from "../lib/pickup-reads.ts";
import { issue } from "./served-fixtures.ts";

const START = parseMs("2026-12-01T10:00:00Z");
const vocabulary = {
  labels: { hitl: "hitl", manualOps: "manual-ops" },
  states: { done: "Done" },
} as ReconcileVocabulary;

function fixture(count: number, probed = true) {
  const rows = Array.from({ length: count }, (_, n) => ({
    ...issue(`#${n + 1}`, ["epic"]),
    hasChildren: true,
    hasOpenChildren: false,
  }));
  const child = {
    identifier: "#70",
    title: "Closed work",
    state: { name: "Done", type: "completed", id: "closed" },
    labels: [],
  };
  let closedAt = isoFromMs(START);
  let changed: string[] = [];
  const failures = new Map<string, unknown>();
  const inspected: string[] = [];
  const posted: CommentFact[] = [];
  let writerAssigned = async () => true;
  const watched: string[][] = [];
  const store = new Map<string, unknown>();
  const cache: PickupReads = {
    get: <T>(key: string) => (store.get(key) as T) ?? null,
    set: (key, value) => void store.set(key, value),
  };
  const tracker = {
    adapter: "github",
    team: "example/repo",
    terminalTimestamps: true,
    stateName: (state: string) => state,
    assignedIssues: async (_: string, states: string[]) =>
      states.includes("in_progress") ? [] : rows,
    getIssue: async (key: string) => ({
      ...rows.find((i) => i.identifier === key),
      description: "Acceptance criteria",
      children: [child],
    }),
    listChildren: async () => [child],
    issuesByKeys: async () =>
      new Map([
        [
          child.identifier,
          {
            stateType: child.state.type,
            labels: child.labels,
            terminalAt: closedAt,
          },
        ],
      ]),
    issueComments: async (key: string) => {
      inspected.push(key);
      if (failures.has(key)) throw failures.get(key);
      return { uuid: key, comments: posted };
    },
    ...(probed
      ? {
          changedSince: async (query: { keys: string[] }) => {
            watched.push(query.keys);
            return { complete: true, keys: changed, latest: null };
          },
        }
      : {}),
  } as unknown as Tracker;
  return {
    inspected,
    posted,
    /** Give the first epic a new update time. */
    touch: () => {
      if (rows[0] !== undefined)
        rows[0].updatedAt = isoFromMs(START + 60 * 60_000);
    },
    recover: () => failures.clear(),
    /** Answer who assigned the epics. */
    assigned: (answer: () => Promise<boolean>) => {
      writerAssigned = answer;
    },
    watched,
    reclose: () => {
      closedAt = isoFromMs(START + 2000);
      changed = [child.identifier];
    },
    /** Report one issue as changed on every later probe. */
    change: (key: string) => {
      changed = [key];
    },
    refuse: (error: unknown, key = "#1") => {
      failures.set(key, error);
    },
    async inspect(tick: number) {
      const view = await sharedView(
        undefined,
        tracker,
        "alex",
        {
          nowMs: START + tick * 1000,
          headroom: true,
        },
        cache,
      );
      return inspectFinishedEpics(
        tracker,
        rows.map((row) => ({
          view,
          issue: row,
          tailOnly: false,
          writerAssigned: () => writerAssigned(),
        })),
        { vocabulary, budget: epicInspectionBudget(), host: "0" },
      );
    },
  };
}

describe("the per-tick epic acceptance inspection", () => {
  it("keeps unchanged facts and watches the terminal child even when its parent is unchanged", async () => {
    const f = fixture(1);
    const first = await f.inspect(1);
    expect(first.read).toHaveLength(1);
    expect((await f.inspect(2)).read).toHaveLength(1);
    expect(f.inspected).toEqual(["#1"]);
    expect(f.watched[0]).toContain("#70");
    f.reclose();
    const second = await f.inspect(3);
    expect(f.inspected).toEqual(["#1", "#1"]);
    expect(second.read[0]?.binding.childWatermark).not.toBe(
      first.read[0]?.binding.childWatermark,
    );
  });

  it("takes five fresh inspections and defers the rest without losing cached epics", async () => {
    const f = fixture(6);
    expect((await f.inspect(1)).read).toHaveLength(5);
    expect(f.inspected).toEqual(["#1", "#2", "#3", "#4", "#5"]);
    expect((await f.inspect(2)).read).toHaveLength(6);
    expect(f.inspected).toEqual(["#1", "#2", "#3", "#4", "#5", "#6"]);
  });

  it.each([
    [new TrackerRateLimited("github", START + 60_000, "spent"), "rate-limited"],
    [new OutboundError("unreachable", "tracker is unreachable"), "unreachable"],
  ] as const)(
    "keeps a failed inspection out of the acceptance plan (%s)",
    async (error, kind) => {
      const f = fixture(1);
      f.refuse(error);
      const got = await f.inspect(1);
      expect(got.read).toEqual([]);
      expect(got.unread).toMatchObject([
        { target: "#1", readFailed: true, failure: { class: kind } },
      ]);
    },
  );

  it("reaches every epic while another issue changes on every tick and after each full reading", async () => {
    const f = fixture(12);
    f.change("#900");
    for (const tick of [1, 2, 3]) await f.inspect(tick);
    expect(new Set(f.inspected).size).toBe(12);
    expect(f.inspected).toHaveLength(12);
    // A full reading makes every fact old; the last readings still serve.
    const full = 3 + 15 * 60;
    const served = await f.inspect(full);
    expect(served.read).toHaveLength(12);
    expect(served.read.filter(({ stale }) => stale)).toHaveLength(7);
    await f.inspect(full + 1);
    const settled = await f.inspect(full + 2);
    expect(settled.read.some(({ stale }) => stale)).toBe(false);
    expect(f.inspected).toHaveLength(24);
  });

  it("does not let five failing epics starve the others", async () => {
    const f = fixture(7);
    for (const n of [1, 2, 3, 4, 5])
      f.refuse(new OutboundError("server-fault", "no answer"), `#${n}`);
    expect((await f.inspect(1)).read).toEqual([]);
    expect(
      (await f.inspect(2)).read.map(({ issue }) => issue.identifier),
    ).toEqual(["#6", "#7"]);
  });

  it("reports an epic that cannot be reviewed and after a second look reads it again only when it changes", async () => {
    const f = fixture(2);
    f.refuse(new EpicSweepError("the terminal timestamp is missing"));
    for (const tick of [1, 2, 3]) {
      const got = await f.inspect(tick);
      expect(got.standing).toEqual(tick === 1 ? ["#1"] : []);
      expect(got.read.map(({ issue }) => issue.identifier)).toEqual(["#2"]);
      expect(got.unread).toHaveLength(1);
      expect(got.unread[0]).toMatchObject({
        target: "#1",
        reason: expect.stringContaining("terminal timestamp is missing"),
      });
      expect(got.unread[0]?.readFailed).toBeUndefined();
    }
    expect(f.inspected).toEqual(["#1", "#2", "#1"]);
  });

  it("keeps a reading on a tracker that names no changed issues until the epic moves or the reading is old", async () => {
    const f = fixture(1, false);
    for (const tick of [1, 2, 60]) await f.inspect(tick);
    expect(f.inspected).toHaveLength(1);
    f.touch();
    await f.inspect(61);
    expect(f.inspected).toHaveLength(2);
    await f.inspect(62 + 15 * 60);
    expect(f.inspected).toHaveLength(3);
  });

  it.each([
    new TypeError("a field is missing"),
    new OutboundError("invalid", "the body is no object"),
  ])(
    "reads an epic again after an error that says nothing of the epic (%s)",
    async (error) => {
      const f = fixture(1);
      f.refuse(error);
      const got = await f.inspect(1);
      expect(got.read).toEqual([]);
      expect(got.unread).toMatchObject([{ target: "#1", readFailed: true }]);
      expect(got.unread[0]?.failure).toBeUndefined();
      f.recover();
      expect((await f.inspect(2)).read).toHaveLength(1);
    },
  );

  it("retries a re-run request whose author did not read, with the old reading kept meanwhile", async () => {
    const f = fixture(1);
    await f.inspect(1);
    const request: CommentFact = {
      id: "c1",
      url: "https://example.test/epics/1#c1",
      body: encodeEpicAcceptRequest(
        {
          key: "#1",
          writer: { host: epicDescHash("host") },
          at: isoFromMs(START),
        },
        {
          childWatermark: epicDescHash("children"),
          epicDescHash: epicDescHash("scope"),
        },
      ),
      createdAt: isoFromMs(START),
      trusted: false,
      unverifiedAuthority: true,
    };
    f.posted.push(request);
    f.change("#1");
    const held = await f.inspect(2);
    expect(held.read).toMatchObject([{ stale: true }]);
    // The tracker answered, so the epic's need stands and the turn does not fail.
    expect(held.standing).toEqual(["#1"]);
    expect(held.unread).toHaveLength(1);
    expect(held.unread[0]?.readFailed).toBeUndefined();
    f.posted[0] = {
      ...request,
      trusted: true,
      authorRepositoryWriter: true,
      unverifiedAuthority: false,
    };
    const settled = await f.inspect(3);
    expect(settled.unread).toEqual([]);
    expect(settled.read[0]?.comments.requests).toHaveLength(1);
  });

  it("keeps what it read when only the assigner does not read", async () => {
    const f = fixture(1);
    f.assigned(() => Promise.reject(new OutboundError("invalid", "no event")));
    const got = await f.inspect(1);
    expect(got.read).toMatchObject([{ trusted: null }]);
    expect(got.read[0]?.stale).toBeUndefined();
    expect(got.unread).toHaveLength(1);
    f.assigned(async () => true);
    expect((await f.inspect(2)).read).toMatchObject([{ trusted: true }]);
  });
});
