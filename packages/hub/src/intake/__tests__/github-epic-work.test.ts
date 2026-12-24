import { expect, test } from "bun:test";
import {
  createHarness,
  TRACKER,
  uniqueRequestId,
} from "../../core/__tests__/harness.ts";
import { trackerPartition } from "../../storage/records.ts";
import { createGithubReader } from "../github-reader.ts";
import type { SourceRequest } from "../read.ts";
import { issueTarget } from "../targets.ts";

const TIME = "2026-12-01T00:00:00Z";
const REPOSITORY = { databaseId: 11 };
const CHILD_REPOSITORY = { databaseId: 22 };
const target = {
  partition: trackerPartition("github"),
  target: issueTarget("11", "1"),
};

const labels = (...names: string[]) => ({
  nodes: names.map((name) => ({ name })),
  pageInfo: { hasNextPage: false },
});

function child(number: number, state = "CLOSED", ...names: string[]) {
  return {
    number,
    repository: REPOSITORY,
    state,
    labels: labels(...names),
    parent: { number: 1, repository: REPOSITORY },
  };
}

function fixture(
  children: readonly unknown[],
  options: {
    parentLabels?: readonly string[];
    namedType?: string;
    foreign?: boolean;
    state?: string;
    total?: number;
    budget?: number;
    moved?: boolean;
    policy?: string;
    policyOid?: string;
  } = {},
) {
  const {
    parentLabels = ["epic"],
    namedType,
    foreign = false,
    state = "OPEN",
    total = children.length,
    budget,
    moved,
    policy = "issue_tracker: {}",
    policyOid = "a".repeat(40),
  } = options;
  const governed = createHarness(
    budget === undefined ? {} : { capacity: budget },
  );
  const calls: SourceRequest[] = [];
  const summary = { total, completed: 0 };
  const issue = {
    number: 1,
    title: "Finish the reporting work",
    url: "https://github.com/example/work/issues/1",
    updatedAt: TIME,
    state,
    closedAt: state === "CLOSED" ? TIME : null,
    parent: null,
    assignees: labels(),
    blockedBy: labels(),
    labels: labels(...parentLabels),
    issueType: namedType ? { name: namedType } : null,
    subIssuesSummary: summary,
  };
  const reader = createGithubReader({
    forgeId: "github",
    repositories: [
      { repositoryId: "11", ownerId: "7", owner: "example", name: "work" },
      ...(foreign
        ? [
            {
              repositoryId: "22",
              ownerId: "8",
              owner: "other",
              name: "reports",
            },
          ]
        : []),
    ],
    key: TRACKER,
    governed,
    scope: {
      async check() {
        return { kind: "served", authorityGeneration: 1 };
      },
    },
    requestId: uniqueRequestId,
    async transport(call) {
      calls.push(call);
      if (call.operation === "JigEpicChildFacts") {
        const repository =
          call.variables.owner === "other" ? CHILD_REPOSITORY : REPOSITORY;
        const returned = Object.entries(call.variables).flatMap(
          ([key, number]) => {
            if (!/^n\d+$/.test(key)) return [];
            const child = children.find(
              (value) =>
                value &&
                typeof value === "object" &&
                "number" in value &&
                value.number === number &&
                "repository" in value &&
                value.repository === repository,
            );
            return [[`i${key.slice(1)}`, child ?? null]];
          },
        );
        return {
          kind: "success",
          value: {
            data: {
              repository: {
                ...repository,
                owner: { databaseId: repository === REPOSITORY ? 7 : 8 },
                ...Object.fromEntries(returned),
              },
            },
          },
        };
      }
      const later = call.variables.cursor === "second";
      const childPage = call.operation === "JigEpicChildren";
      const next = !later && children.length > 100;
      return {
        kind: "success",
        value: {
          data: {
            repository: {
              ...REPOSITORY,
              nameWithOwner: "example/work",
              owner: { databaseId: 7 },
              priorityPolicy: {
                isTruncated: false,
                text: policy,
                oid: policyOid,
              },
              issues: { nodes: [issue], pageInfo: { hasNextPage: false } },
              issue: childPage
                ? {
                    ...issue,
                    updatedAt: later && moved ? "2026-12-02T00:00:00Z" : TIME,
                    subIssues: {
                      totalCount: total,
                      nodes: later
                        ? children.slice(100)
                        : children.slice(0, 100),
                      pageInfo: {
                        hasNextPage: next,
                        endCursor: next ? "second" : null,
                      },
                    },
                  }
                : issue,
            },
          },
        },
      };
    },
  });
  return {
    read: (priority?: "pickup") => reader.read(target, undefined, priority),
    list: () => reader.openIssues("11", null, undefined),
    calls,
  };
}

test.each([
  "state:triage",
  "state:backlog",
  "state:in-progress",
  "state:in-review",
  "state:ops-pending",
])("detects an open epic with closed children in %s", async (label) => {
  const epic = fixture([child(2)], { parentLabels: ["epic", label] });
  expect(await epic.read()).toMatchObject({
    ok: true,
    value: { epicWork: { complete: true } },
  });
});

test("inspects the second page of an epic with more than 100 children", async () => {
  const closed = Array.from({ length: 100 }, (_, index) => child(index + 2));
  const epic = fixture([...closed, child(102, "OPEN", "pr-followup")]);
  expect(await epic.read()).toMatchObject({
    ok: true,
    value: { epicWork: { complete: true } },
  });
  expect(epic.calls.map(({ operation }) => operation)).toEqual([
    "JigIssue",
    "JigEpicChildren",
    "JigEpicChildren",
    "JigEpicChildFacts",
    "JigEpicChildFacts",
  ]);
  const open = fixture([...closed, child(102, "OPEN")]);
  expect(await open.read()).toMatchObject({
    ok: true,
    value: { epicWork: { complete: false } },
  });
});

test("uses configured person checks and extractable tails", async () => {
  const epic = fixture(
    [child(2, "OPEN", "state:ops-pending"), child(3, "OPEN", "move-elsewhere")],
    {
      policy: `issue_tracker:
  states:
    ops_pending: state:ops-pending
  labels:
    extractable_tails: [move-elsewhere]
`,
    },
  );
  expect(await epic.read()).toMatchObject({
    ok: true,
    value: { epicWork: { complete: true } },
  });
});

test("withholds completion when a child is hidden or unread", async () => {
  for (const children of [
    [child(2), null],
    [child(2)],
    [child(2, "OPEN", "unrelated")],
  ]) {
    const epic = fixture(children, { total: 2 });
    const answer = await epic.read();
    expect(answer.ok).toBe(true);
    expect(answer).not.toMatchObject({
      value: { epicWork: { complete: true } },
    });
  }
});

test("withholds completion when the epic moves between pages", async () => {
  const children = Array.from({ length: 101 }, (_, index) => child(index + 2));
  const epic = fixture(children, { moved: true });
  expect(await epic.read()).toMatchObject({
    ok: true,
    value: {
      epicWork: { summary: `101:0:${"a".repeat(40)}`, complete: false },
    },
  });
  expect(epic.calls.at(-1)?.variables.cursor).toBe("second");
});

test.each([
  { page: "list", budget: 2, sent: ["JigIssue", "JigEpicChildren"] },
  {
    page: "facts",
    budget: 3,
    sent: ["JigIssue", "JigEpicChildren", "JigEpicChildren"],
  },
])(
  "schedules a retry when the budget refuses a child $page page",
  async ({ budget, sent }) => {
    const children = Array.from({ length: 101 }, (_, index) =>
      child(index + 2),
    );
    const epic = fixture(children, { budget });
    expect(await epic.read()).toMatchObject({
      ok: true,
      value: {
        epicWork: {
          summary: `101:0:${"a".repeat(40)}`,
          complete: false,
          retryAtMs: expect.any(Number),
        },
      },
    });
    expect(epic.calls.map(({ operation }) => operation)).toEqual([...sent]);
  },
);

test("keeps all extra child reads on the background lane even for pickup", async () => {
  const epic = fixture([child(2)]);
  expect(await epic.read("pickup")).toMatchObject({
    ok: true,
    value: { epicWork: { complete: true } },
  });
  expect(
    epic.calls.map(({ operation, priority }) => [operation, priority]),
  ).toEqual([
    ["JigIssue", true],
    ["JigEpicChildren", false],
    ["JigEpicChildFacts", false],
  ]);
});

test("skips the census for an ordinary parent, an empty epic and a closed epic", async () => {
  for (const [children, options] of [
    [[child(2)], { parentLabels: ["state:backlog"] }],
    [[], {}],
    [[child(2)], { state: "CLOSED" }],
  ] as const) {
    const epic = fixture(children, options);
    const answer = await epic.read();
    expect(answer.ok).toBe(true);
    expect(answer).not.toMatchObject({
      value: { epicWork: { complete: true } },
    });
    expect(epic.calls.map(({ operation }) => operation)).toEqual(["JigIssue"]);
  }
});

test("reads another repository's child with that repository's scope", async () => {
  const children = [{ ...child(2), repository: CHILD_REPOSITORY }];
  const visible = fixture(children, { foreign: true });
  expect(await visible.read()).toMatchObject({
    ok: true,
    value: {
      epicWork: {
        complete: true,
        children: [{ namespace: "22", issueId: "2" }],
      },
    },
  });
  expect(
    visible.calls
      .filter(({ operation }) => operation === "JigEpicChildFacts")
      .map(({ variables }) => variables.owner),
  ).toEqual(["other"]);
  const outside = fixture(children);
  expect(await outside.read()).toMatchObject({
    ok: true,
    value: { epicWork: { complete: false } },
  });
  expect(
    outside.calls.some(({ operation }) => operation === "JigEpicChildFacts"),
  ).toBe(false);
});

test("recognizes repository-configured native epic types", async () => {
  const epic = fixture([child(2)], {
    parentLabels: [],
    namedType: "Initiative",
    policy: "issue_tracker: { labels: { epic_types: [Initiative] } }",
  });
  expect(await epic.read()).toMatchObject({
    ok: true,
    value: { epicWork: { complete: true } },
  });
});

test("rechecks completion after the tracker policy changes", async () => {
  const children = [child(2, "OPEN", "move-elsewhere")];
  const before = fixture(children, {
    policy:
      "issue_tracker: { labels: { extractable_tails: [move-elsewhere] } }",
  });
  const after = fixture(children, { policyOid: "b".repeat(40) });
  const answer = await before.read();
  const oldListing = await before.list();
  const newListing = await after.list();
  if (
    !answer.ok ||
    answer.value.kind !== "found" ||
    !oldListing.ok ||
    !newListing.ok
  )
    throw new Error("expected epic and both listings");
  expect(answer.value.epicWork?.complete).toBe(true);
  expect(oldListing.value.issues[0]?.epicSummary).toBe(
    answer.value.epicWork?.summary,
  );
  expect(newListing.value.issues[0]?.epicSummary).not.toBe(
    answer.value.epicWork?.summary,
  );
  expect(await after.read()).toMatchObject({
    ok: true,
    value: { epicWork: { complete: false } },
  });
});

test("a read keeps the native type, and a listing flags a type the policy makes an epic", async () => {
  const typed = fixture([], {
    parentLabels: [],
    namedType: "Initiative",
    policy: "issue_tracker: { labels: { epic_types: [Initiative] } }",
  });
  expect(await typed.read()).toMatchObject({
    ok: true,
    value: { issueType: "Initiative" },
  });
  expect(await typed.list()).toMatchObject({
    ok: true,
    value: {
      issues: [
        expect.objectContaining({ issueType: "Initiative", epicType: true }),
      ],
    },
  });
  const other = fixture([], { parentLabels: [], namedType: "Initiative" });
  const listed = await other.list();
  if (!listed.ok) throw new Error("expected a listing");
  expect(listed.value.issues[0]?.epicType).toBeUndefined();
  expect(await fixture([], { parentLabels: [] }).read()).toMatchObject({
    ok: true,
    value: { issueType: null },
  });
});
