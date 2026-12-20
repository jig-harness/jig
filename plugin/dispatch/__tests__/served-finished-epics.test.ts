import { expect, it } from "bun:test";
import assert from "node:assert/strict";
import {
  conn,
  gitHub,
  issueNode,
} from "../../skills/do-item/__tests__/github-fixtures.ts";
import { defaultStateNames } from "../../skills/do-item/scripts/lib/tracker/config.ts";
import {
  type CanonicalState,
  type PoolIssue,
  type Tracker,
  stateNameIn,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { AssignerUnknown } from "../../skills/do-item/scripts/lib/tracker/assigner-unknown.ts";
import { parseTrackerLabels } from "../../shared/tracker-labels.ts";
import { planPickups } from "../lib/plan-pickups.ts";
import { dispatchSection } from "../lib/section.ts";
import { readServedPickups } from "../lib/sources/served.ts";
import { readPickups } from "../lib/sources/tracker.ts";
import { issue } from "./served-fixtures.ts";

const people = [{ name: "Alex", forge: [], tracker: { github: "alex" } }];
const states = { ...defaultStateNames(), blocked: "Blocked" };
const inState = (
  row: PoolIssue,
  state: CanonicalState,
  type: string = "started",
) => ({
  ...row,
  state: { id: state, name: states[state] ?? "", type },
});

function epic(key: string, state: CanonicalState, open = false): PoolIssue {
  return {
    ...inState(
      issue(key, ["epic"]),
      state,
      state === "done" ? "completed" : "started",
    ),
    hasChildren: true,
    hasOpenChildren: open,
  };
}

function options() {
  const saved = new Map<string, unknown>();
  return {
    nowMs: 1,
    headroom: true,
    cache: {
      get: <T>(key: string) => (saved.get(key) as T | undefined) ?? null,
      set: (key: string, value: unknown) => void saved.set(key, value),
    },
  };
}

function fake(
  lane: "assigned" | "queue" | "native",
  roots: PoolIssue[],
  children: PoolIssue[] = [],
  readChild: (child: PoolIssue) => PoolIssue | null = (child) => child,
): Tracker {
  const assigned = (wanted: readonly CanonicalState[]) =>
    roots.filter((root) => wanted.some((state) => root.state.id === state));
  const pool = (key: string) => {
    const root = roots.find((row) => row.identifier === key);
    if (root !== undefined) return root;
    const child = children.find((row) => row.identifier === key);
    return child === undefined ? null : readChild(child);
  };
  const raw = (row: PoolIssue) => ({ identifier: row.identifier, value: row });
  return {
    adapter: "github",
    team: "example/repo",
    stateName: stateNameIn(states),
    assignedIssues: async (_: string, wanted: readonly CanonicalState[]) =>
      assigned(wanted),
    ...(lane === "queue"
      ? {
          queueIssues: async (_: string, wanted: readonly CanonicalState[]) =>
            assigned(wanted).map((row) => ({
              ...row,
              relations: [],
              parent: null,
            })),
        }
      : {}),
    ...(lane === "native"
      ? {
          dispatchSource: {
            credential: async () => "test",
            queue: async () => roots.map(raw),
            issue: async (key: string) => {
              const row = pool(key);
              return row === null ? null : raw(row);
            },
            children: async () => children.map(raw),
            project: async ({ value }: { value: unknown }) =>
              value as PoolIssue,
          },
        }
      : {}),
    assignedBy: async () => ({ id: "w", name: "writer", trusted: true }),
    openChildren: async () => children,
    listRelations: async () => [],
    poolIssue: async (key: string) => pool(key),
    getIssue: async (key: string) => ({
      identifier: key,
      description: "",
      parent: null,
    }),
  } as unknown as Tracker;
}

it.each(["assigned", "queue", "native"] as const)(
  "finds finished epic roots across open states via the %s reader and keeps them out of claims",
  async (lane) => {
    const candidates = [
      "triage",
      "backlog",
      "todo",
      "blocked",
      "in_progress",
      "in_review",
      "ops_pending",
    ] as const;
    const finished = candidates.map((state, index) => ({
      ...epic(`#${index + 1}`, state),
      ...(index === 2 ? { isEpic: false, labels: [] } : {}),
    }));
    const reading = await readServedPickups(
      fake(lane, [
        ...finished,
        epic("#8", "done"),
        { ...epic("#9", "in_review"), truncated: ["subIssues"] },
        inState(issue("#10"), "in_progress"),
        inState(issue("#11"), "in_review"),
      ]),
      people,
      options(),
    );

    expect(
      reading.finishedEpics.map(({ issue, tailOnly }) => [
        issue.identifier,
        tailOnly,
      ]),
    ).toEqual(finished.map((row) => [row.identifier, false]));
    expect(reading.claimed.map(({ key }) => key)).toEqual(["#10"]);
    expect(reading.wanted).toEqual([]);
    expect(reading.unplaced.map(({ target }) => target)).toEqual(["#9"]);
  },
);

it.each(["assigned", "queue", "native"] as const)(
  "uses newly visible review epics only for acceptance via the %s reader",
  async (lane) => {
    const tracker = fake(
      lane,
      [epic("#1", "in_review", true)],
      [issue("#2", [], null)],
    );
    const reading = await readServedPickups(tracker, people, options());
    expect(reading.finishedEpics).toEqual([]);
    expect(reading.wanted).toEqual([]);
  },
);

it("says whether a repository writer assigned a finished epic", async () => {
  const visitor = {
    ...fake("assigned", [epic("#3", "in_review")]),
    assignedBy: async () => ({ id: "v", name: "visitor", trusted: false }),
  } as Tracker;
  const root = await readServedPickups(visitor, people, options());
  expect(await root.finishedEpics[0]?.writerAssigned()).toBe(false);
  const trusted = await readServedPickups(
    fake("assigned", [epic("#3", "in_review")]),
    people,
    options(),
  );
  expect(await trusted.finishedEpics[0]?.writerAssigned()).toBe(true);
});

it.each([
  ["nobody", async () => null],
  [
    "a history without one",
    async () => {
      throw new AssignerUnknown("no event names one");
    },
  ],
])(
  "says nothing of a review epic with open work assigned by %s",
  async (_, assignedBy) => {
    const reading = await readServedPickups(
      {
        ...fake(
          "assigned",
          [epic("#1", "in_review", true)],
          [issue("#2", [], null)],
        ),
        assignedBy,
      } as unknown as Tracker,
      people,
      options(),
    );
    expect(reading.unplaced).toEqual([]);
    expect(reading.incomplete).toBeUndefined();
  },
);

it.each([
  ["a visitor", async () => ({ id: "v", name: "visitor", trusted: false })],
  [
    "nobody its history names",
    async () => {
      throw new AssignerUnknown("no event names one");
    },
  ],
])(
  "finds a tail-only review epic that %s assigned, and says so",
  async (_, assignedBy) => {
    const reading = await readServedPickups(
      {
        ...fake(
          "assigned",
          [epic("#1", "in_review", true)],
          [issue("#2", ["hitl"], null)],
        ),
        assignedBy,
      } as unknown as Tracker,
      people,
      options(),
    );
    expect(await reading.finishedEpics[0]?.writerAssigned()).toBe(false);
    expect(reading.unplaced).toEqual([]);
  },
);

it.each(["assigned", "queue", "native"] as const)(
  "says nothing of an epic without children that the %s reader finds only for its acceptance",
  async (lane) => {
    const section = dispatchSection({
      dispatch: { identity: "alex", states: ["todo"] },
    });
    assert(section.ok);
    const childless = {
      ...inState(issue("#1", ["epic"]), "backlog", "backlog"),
      hasChildren: false,
      hasOpenChildren: false,
    };
    const reading = await readPickups(
      () => fake(lane, [childless, epic("#2", "in_review")]),
      section.value,
      undefined,
      { ...options(), people: [] },
    );
    expect(reading.unplaced).toEqual([]);
  },
);

it("names a review epic whose description did not read", async () => {
  const reading = await readServedPickups(
    {
      ...fake(
        "assigned",
        [epic("#1", "in_review", true)],
        [issue("#2", ["hitl"], null)],
      ),
      getIssue: async () => null,
    } as Tracker,
    people,
    options(),
  );
  expect(reading.finishedEpics).toEqual([]);
  expect(reading.unplaced).toMatchObject([
    { target: "#1", reason: "the epic description cannot be read" },
  ]);
  expect([...reading.unreadEpics.keys]).toEqual(["#1"]);
});

it("keeps finished factory epics visible when no other factory work was admitted", async () => {
  const section = dispatchSection({
    dispatch: { identity: "alex", states: ["todo"], stalled_scope: "assigned" },
  });
  assert(section.ok);
  const reading = await readPickups(
    () =>
      fake("assigned", [
        epic("#1", "in_progress"),
        epic("#2", "ops_pending"),
        inState(issue("#3"), "in_progress"),
      ]),
    section.value,
    undefined,
    { ...options(), people: [] },
  );
  expect(reading.finishedEpics?.map(({ issue }) => issue.identifier)).toEqual([
    "#1",
    "#2",
  ]);
  expect(reading.claimed?.map(({ key }) => key)).toEqual(["#3"]);
  const idleSince = 1;
  const plan = planPickups({
    slug: "example/repo",
    section: section.value,
    pickups: reading.wanted,
    claimed: reading.claimed,
    sessions: { ok: true, source: "test", workspaces: [] },
    launches: [],
    idleSince: new Map([
      ["#1", idleSince],
      ["#3", idleSince],
    ]),
    nowMs: idleSince + section.value.stalledAfterMs + 1,
  });
  expect(
    plan.actions
      .filter((action) => action.cause === "stalled")
      .map(({ target }) => target),
  ).toEqual(["#3"]);
});

it("keeps children of a factory assignment outside its configured pickup states off its starts", async () => {
  const section = dispatchSection({
    dispatch: { identity: "alex", states: ["todo"] },
  });
  assert(section.ok);
  const tracker = fake(
    "assigned",
    [epic("#1", "backlog", true)],
    [issue("#2", [], null)],
  );
  const reading = await readPickups(() => tracker, section.value, undefined, {
    ...options(),
    people: [],
  });
  expect(reading.wanted).toEqual([]);
});

it.each(["todo", "in_review", "ops_pending"] as const)(
  "finds a %s epic with only completely read person checks and extractable tails",
  async (state) => {
    const parent = epic("#1", state, true);
    const person = issue("#2", ["hitl"], null);
    const followup = issue("#3", ["review-debt"], null);
    const tracker = fake("assigned", [parent], [person, followup]);
    const reading = await readServedPickups(tracker, people, {
      ...options(),
      vocabulary: {
        states,
        labels: parseTrackerLabels({
          issue_tracker: {
            labels: { extractable_tails: ["hitl", "review-debt"] },
          },
        }),
      },
    });
    expect(reading.finishedEpics).toEqual([
      expect.objectContaining({ issue: parent, tailOnly: true }),
    ]);
  },
);

it.each(["ordinary", "unread", "truncated", "relations"] as const)(
  "keeps an epic out of finished epics when an open child is %s",
  async (kind) => {
    const parent = epic("#1", "in_review", true);
    const children = [
      issue("#2", ["hitl"], null),
      issue("#3", kind === "ordinary" ? [] : ["hitl"], null),
    ];
    const tracker = fake("assigned", [parent], children, (child) => {
      if (child.identifier !== "#3") return child;
      if (kind === "unread") return null;
      return kind === "truncated" ? { ...child, truncated: ["labels"] } : child;
    });
    const reading = await readServedPickups(
      {
        ...tracker,
        listRelations: async (key) => {
          if (key === "#3" && kind === "relations")
            throw new Error("child relations unavailable");
          return [];
        },
      },
      people,
      options(),
    );
    expect(reading.finishedEpics).toEqual([]);
    expect([...reading.unreadEpics.keys].includes("#1")).toBe(
      kind !== "ordinary",
    );
    if (kind !== "ordinary") {
      expect(reading.incomplete).toBe(true);
      expect(reading.unplaced).toContainEqual(
        expect.objectContaining({ target: "#3" }),
      );
    }
  },
);

it("keeps a readable native epic when a second epic exceeds the sub-issue read limit", async () => {
  const firstPage = Array.from({ length: 100 }, (_, i) => ({
    id: `i${i}`,
    state: "CLOSED",
  }));
  const { t, calls } = gitHub((call) => {
    if (call.op === "TrackerDispatchQueue")
      return {
        repository: {
          issues: conn([
            issueNode({
              number: 1,
              assignee: "alex",
              labels: ["epic"],
              extra: {
                subIssuesSummary: { total: 999, completed: 999 },
                subIssues: conn(firstPage, "more"),
              },
            }),
            issueNode({
              number: 2,
              assignee: "alex",
              labels: ["epic", "In Review"],
              extra: {
                subIssuesSummary: { total: 101, completed: 101 },
                subIssues: conn(firstPage, "last"),
              },
            }),
          ]),
        },
      };
    if (call.variables.number === 2 && call.variables.after === "last")
      return {
        repository: {
          issue: { subIssues: conn([{ id: "last", state: "CLOSED" }]) },
        },
      };
    return new Error(`unexpected operation ${call.op}`);
  });
  assert(t.dispatchSource);
  const tracker: Tracker = {
    ...t,
    changedSince: async () => ({ keys: [], complete: true, latest: null }),
    dispatchSource: { ...t.dispatchSource, credential: async () => "test" },
  };
  const opts = options();
  const reading = await readServedPickups(tracker, people, opts);
  expect(reading.claimsUnknown).toBeUndefined();
  expect(reading.claimed).toEqual([]);
  expect(reading.finishedEpics.map(({ issue }) => issue.identifier)).toEqual([
    "#2",
  ]);
  expect(reading.unplaced).toEqual([
    expect.objectContaining({
      target: "#1",
      reason: expect.stringContaining("sub-issue"),
    }),
  ]);
  expect(reading.incomplete).toBe(true);
  const unchanged = await readServedPickups(tracker, people, {
    ...opts,
    nowMs: opts.nowMs + 1,
  });
  expect(unchanged.finishedEpics.map(({ issue }) => issue.identifier)).toEqual([
    "#2",
  ]);
  expect(calls.map(({ variables }) => variables.number)).toEqual([
    undefined,
    2,
  ]);
  const section = dispatchSection({
    dispatch: { identity: "alex", states: ["todo"] },
  });
  assert(section.ok);
  const factory = await readPickups(() => tracker, section.value, undefined, {
    ...opts,
    nowMs: opts.nowMs + 2,
    people: [],
  });
  expect(factory.read.ok).toBe(true);
  expect(factory.finishedEpics?.map(({ issue }) => issue.identifier)).toEqual([
    "#2",
  ]);
  expect(calls.some(({ op }) => op === "TrackerAssignedBy")).toBe(false);
});
