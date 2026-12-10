import { describe, expect, test } from "bun:test";
import {
  READ_DEFERRED,
  READ_OVERSIZED,
} from "../../hub/core/host-read-size.ts";
import {
  ASSIGNED_ISSUES_FACT,
  ASSIGNED_LOGINS_FACT,
  DISPATCH_ROW_FACT,
  ISSUE_STORES_FACT,
} from "../../hub/core/world-github-issues.ts";
import { isoFromMs } from "../../shared/time.ts";
import type {
  DispatchRawIssue,
  DispatchSource,
  FacetStores,
  PoolIssue,
  Tracker,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";
import {
  directTrackerOf,
  wrapGitHubTracker,
} from "../lib/hub-github-tracker.ts";
import type { HubReads } from "../lib/hub-forge.ts";
import type {
  HubHeld,
  HubHeldFact,
  HubReadSlot,
  HubReadTarget,
} from "../lib/hub-tick.ts";
import { freshPickup } from "../lib/sources/tracker.ts";
import type { DispatchSection } from "../lib/types.ts";

const NOW = 1_750_000_000_000;
const AT = isoFromMs(NOW - 5 * 60_000);
const REPO = "owner/project";

function heldFact(
  value: unknown,
  at = NOW - 60_000,
  version = at,
): HubHeldFact {
  return { value, version, copiedAt: at, confirmedAt: at };
}

function rawIssueNode(
  number: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: `I_kwDO${number}`,
    number,
    title: `Issue #${number}`,
    body: `Body #${number}`,
    url: `https://github.com/${REPO}/issues/${number}`,
    createdAt: AT,
    updatedAt: AT,
    closedAt: null,
    state: "OPEN",
    stateReason: null,
    repository: { nameWithOwner: REPO },
    labels: {
      pageInfo: { hasNextPage: false },
      nodes: [{ name: "area:dispatch" }],
    },
    assignees: {
      totalCount: 1,
      pageInfo: { hasNextPage: false },
      nodes: [{ id: "U_1", login: "alice" }],
    },
    milestone: null,
    parent: null,
    issueType: { name: "Feature" },
    issueFieldValues: {
      pageInfo: { hasNextPage: false },
      nodes: [],
    },
    subIssues: { pageInfo: { hasNextPage: false }, nodes: [] },
    blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
    blocking: { pageInfo: { hasNextPage: false }, nodes: [] },
    ...overrides,
  };
}

function heldIssue(
  number: number,
  node: Record<string, unknown>,
  at = NOW - 60_000,
  extraFacts: Record<string, ReturnType<typeof heldFact>> = {},
): HubHeld {
  const version = NOW - 5 * 60_000;
  return {
    target: `issue:${number}`,
    open: node.state === "OPEN",
    confirmedAt: at,
    facts: {
      number: heldFact(number, at, version),
      title: heldFact(node.title, at, version),
      state: heldFact(node.state === "OPEN" ? "open" : "closed", at, version),
      body: heldFact(node.body, at, version),
      created: heldFact(node.createdAt, at, version),
      labels: heldFact(["area:dispatch"], at, version),
      assignees: heldFact(["alice"], at, version),
      [DISPATCH_ROW_FACT]: heldFact(node, at, version),
      ...extraFacts,
    },
  };
}

function heldRepo(
  assignedIssues: number[] | null,
  assignedLogins: Record<string, number[]> | null,
  at = NOW - 60_000,
  stores: unknown = {
    types: [{ id: "IT_1", name: "Feature" }],
    fields: [],
    complete: true,
  },
): HubHeld {
  return {
    target: "repo",
    open: false,
    confirmedAt: at,
    facts: {
      slug: heldFact(REPO, at),
      defaultBranch: heldFact("main", at),
      [ASSIGNED_ISSUES_FACT]: heldFact(assignedIssues, at),
      [ASSIGNED_LOGINS_FACT]: heldFact(assignedLogins, at),
      [ISSUE_STORES_FACT]: heldFact(stores, at),
    },
  };
}

function fakeDirectTracker(options: {
  board?: boolean;
  directCalls: string[];
  directRows?: Record<string, DispatchRawIssue>;
  directQueue?: Record<string, DispatchRawIssue[]>;
  directChildren?: Record<string, DispatchRawIssue[]>;
  directRelations?: Record<
    string,
    Array<{ type: "blocked_by"; issue: string }>
  >;
  directPool?: Record<string, PoolIssue | null>;
}) {
  let seededStores: unknown = null;
  const source: DispatchSource = {
    requirements: options.board
      ? ["issue-type", "board:Status"]
      : ["issue-type", "issue-fields"],
    shape: JSON.stringify(
      options.board
        ? ["board:Status", "issue-type"]
        : ["issue-fields", "issue-type"],
    ),
    credential: async () => "cred-1",
    seedFacetStores: (stores) => {
      seededStores = stores;
    },
    queue: async (identity) => {
      options.directCalls.push(`queue:${identity}`);
      return options.directQueue?.[identity] ?? [];
    },
    issue: async (key) => {
      options.directCalls.push(`issue:${key}`);
      return options.directRows?.[key] ?? null;
    },
    issues: async (keys) => {
      options.directCalls.push(`issues:${keys.join(",")}`);
      const out = new Map<string, DispatchRawIssue>();
      for (const key of keys) {
        const row = options.directRows?.[key];
        if (row !== undefined) out.set(key, row);
      }
      return out;
    },
    children: async (key) => {
      options.directCalls.push(`children:${key}`);
      return options.directChildren?.[key] ?? [];
    },
    project: async (raw) => {
      const node = raw.value as Record<string, unknown>;
      return {
        identifier: raw.identifier,
        title: String(node.title ?? ""),
        url: String(node.url ?? ""),
        createdAt: String(node.createdAt ?? AT),
        updatedAt: String(node.updatedAt ?? AT),
        priority: 2,
        type: "feature",
        size: "small",
        isEpic: false,
        hasOpenChildren: false,
        labels: [],
        truncated: [],
        assignee: null,
        state: {
          id: node.state === "OPEN" ? "todo" : "done",
          name: node.state === "OPEN" ? "Todo" : "Done",
          type: node.state === "OPEN" ? "unstarted" : "completed",
        },
      };
    },
  };

  const tracker = {
    adapter: "github" as const,
    team: REPO,
    dispatchSource: source,
    changedSince: async () => {
      options.directCalls.push("changedSince");
      return { complete: true, keys: [], latest: null };
    },
    facetStores: async (): Promise<FacetStores> => {
      if (seededStores === null) options.directCalls.push("facetStores:direct");
      else options.directCalls.push("facetStores:seeded");
      return {
        facets: [],
        discovery: { status: "none", reason: "not requested" },
      };
    },
    assignedIssues: async () => {
      options.directCalls.push("assignedIssues");
      return Object.values(options.directPool ?? {}).filter(
        (v): v is PoolIssue => v !== null,
      );
    },
    assignedBy: async () => ({ id: "U_1", name: "alice", trusted: true }),
    listRelations: async (key: string) => options.directRelations?.[key] ?? [],
    poolIssue: async (key: string) => options.directPool?.[key] ?? null,
    stateName: (s: string) => (s === "todo" ? "Todo" : null),
  } as unknown as Tracker;

  return { tracker, getSeededStores: () => seededStores };
}

describe("wrapGitHubTracker", () => {
  test("serves queue, blockers, epic children, changedSince, and facetStores from the hub with zero direct calls", async () => {
    const epicNode = rawIssueNode(10, {
      createdAt: isoFromMs(NOW - 10 * 60_000),
      subIssues: {
        pageInfo: { hasNextPage: false },
        nodes: [
          { state: "OPEN", number: 11, repository: { nameWithOwner: REPO } },
          { state: "CLOSED", number: 12, repository: { nameWithOwner: REPO } },
        ],
      },
    });
    const childNode = rawIssueNode(11, {
      assignees: {
        totalCount: 0,
        pageInfo: { hasNextPage: false },
        nodes: [],
      },
      blockedBy: {
        pageInfo: { hasNextPage: false },
        nodes: [{ number: 12, repository: { nameWithOwner: REPO } }],
      },
    });
    const closedBlocker = rawIssueNode(12, {
      state: "CLOSED",
      stateReason: "COMPLETED",
      closedAt: AT,
      assignees: {
        totalCount: 0,
        pageInfo: { hasNextPage: false },
        nodes: [],
      },
    });
    const copies = new Map<string, HubHeld>([
      ["issue:10", heldIssue(10, epicNode)],
      ["issue:11", heldIssue(11, childNode)],
      ["issue:12", heldIssue(12, closedBlocker)],
    ]);
    const repoCopy = heldRepo([10], { alice: [10] });
    const hubReads: HubReadTarget[][] = [];
    const hub: HubReads = {
      read: async (targets) => {
        hubReads.push([...targets]);
        return targets.map((t): HubReadSlot => {
          if (t.kind === "issue") return copies.get(`issue:${t.issue}`) ?? null;
          return null;
        });
      },
    };
    const directCalls: string[] = [];
    const { tracker: direct, getSeededStores } = fakeDirectTracker({
      directCalls,
    });
    const wrapped = wrapGitHubTracker({
      direct,
      hub,
      issueRepo: REPO,
      getRepository: async () => repoCopy,
      nowMs: NOW,
    });
    expect(directTrackerOf(wrapped.tracker)).toBe(direct);

    // 1. changedSince answers without calling GitHub
    const probe = await wrapped.tracker.changedSince?.({
      since: AT,
      identity: "alice",
      keys: [],
    });
    expect(probe).toEqual({ complete: false, keys: [], latest: null });

    // 2. queue answers from hub copy
    const queue = await wrapped.tracker.dispatchSource?.queue("Alice");
    expect(queue?.map((r) => r.identifier)).toEqual(["#10"]);

    // 3. children answers open child #11 from hub copy (unassigned!)
    const kids = await wrapped.tracker.dispatchSource?.children("#10");
    expect(kids?.map((r) => r.identifier)).toEqual(["#11"]);

    // 4. closed blocker #12 answers from hub copy via issues()
    const blockers = await wrapped.tracker.dispatchSource?.issues?.(["#12"]);
    expect(blockers?.get("#12")?.identifier).toBe("#12");

    // 5. facetStores seeds issueStores from repo copy
    await wrapped.tracker.facetStores({ discovery: false });
    expect(getSeededStores()).not.toBeNull();

    // ZERO direct tracker reads!
    expect(directCalls).toEqual(["facetStores:seeded"]);
    expect(wrapped.notServed()).toEqual([]);
    expect(hubReads.length).toBeGreaterThan(0);
  });

  test("handles deferred continuation pages and falls back cleanly when hub stops mid-tick", async () => {
    const n1 = rawIssueNode(1, { createdAt: isoFromMs(NOW - 20_000) });
    const n2 = rawIssueNode(2, { createdAt: isoFromMs(NOW - 10_000) });
    const repoCopy = heldRepo([1, 2], { alice: [1, 2] });
    let call = 0;
    const hubDeferred: HubReads = {
      read: async (targets) => {
        call++;
        if (call === 1) return [heldIssue(1, n1), READ_DEFERRED];
        return targets.map((t) =>
          t.kind === "issue" && t.issue === 2 ? heldIssue(2, n2) : null,
        );
      },
    };
    const directCalls: string[] = [];
    const { tracker: direct } = fakeDirectTracker({
      directCalls,
      directQueue: {
        alice: [
          { identifier: "#2", value: n2 },
          { identifier: "#1", value: n1 },
        ],
      },
    });
    const okWrapped = wrapGitHubTracker({
      direct,
      hub: hubDeferred,
      issueRepo: REPO,
      getRepository: async () => repoCopy,
      nowMs: NOW,
    });
    const rows = await okWrapped.tracker.dispatchSource?.queue("alice");
    expect(rows?.map((r) => r.identifier)).toEqual(["#2", "#1"]);
    expect(directCalls).toEqual([]);

    // Hub stops mid-tick (returns null on issue read)
    const stoppedHub: HubReads = {
      read: async () => null,
    };
    const fallbackWrapped = wrapGitHubTracker({
      direct,
      hub: stoppedHub,
      issueRepo: REPO,
      getRepository: async () => repoCopy,
      nowMs: NOW,
    });
    const fallbackRows =
      await fallbackWrapped.tracker.dispatchSource?.queue("alice");
    expect(fallbackRows?.map((r) => r.identifier)).toEqual(["#2", "#1"]);
    expect(directCalls).toEqual(["queue:alice"]);
    expect(fallbackWrapped.notServed()).toMatchObject([
      { part: "tracker", code: "not-held" },
    ]);
  });

  test("falls back on webhook-lagged or oversized issue copy, and skips board-backed repositories", async () => {
    const n1 = rawIssueNode(1);
    const lagged = heldIssue(1, n1, NOW - 60_000, {
      labels: {
        value: ["area:dispatch", "hitl"],
        version: NOW - 10_000,
        copiedAt: NOW - 10_000,
        confirmedAt: null,
      },
    });
    const repoCopy = heldRepo([1], { alice: [1] });
    const directCalls: string[] = [];
    const { tracker: direct } = fakeDirectTracker({
      directCalls,
      directQueue: { alice: [{ identifier: "#1", value: n1 }] },
    });
    const laggedWrapped = wrapGitHubTracker({
      direct,
      hub: { read: async () => [lagged] },
      issueRepo: REPO,
      getRepository: async () => repoCopy,
      nowMs: NOW,
    });
    await laggedWrapped.tracker.dispatchSource?.queue("alice");
    expect(directCalls).toEqual(["queue:alice"]);
    expect(laggedWrapped.notServed()[0]?.reason).toContain("newer delivery");

    directCalls.length = 0;
    const oversizedWrapped = wrapGitHubTracker({
      direct,
      hub: { read: async () => [READ_OVERSIZED] },
      issueRepo: REPO,
      getRepository: async () => repoCopy,
      nowMs: NOW,
    });
    await oversizedWrapped.tracker.dispatchSource?.queue("alice");
    expect(directCalls).toEqual(["queue:alice"]);
    expect(oversizedWrapped.notServed()[0]?.code).toBe("not-held");

    // Board-backed repository stays direct without recording hubNotServed
    const boardCalls: string[] = [];
    const { tracker: boardDirect } = fakeDirectTracker({
      board: true,
      directCalls: boardCalls,
    });
    const boardWrapped = wrapGitHubTracker({
      direct: boardDirect,
      hub: { read: async () => null },
      issueRepo: REPO,
      getRepository: async () => repoCopy,
      nowMs: NOW,
    });
    expect(boardWrapped.tracker).toBe(boardDirect);
    expect(boardWrapped.notServed()).toEqual([]);
  });

  test("serves realistic advancing-clock copies (copiedAt > confirmedAt) and reports malformed/fallback issue and store reads", async () => {
    const confirmedAt = NOW - 2_000;
    const copiedAt = confirmedAt + 500;
    const n10 = rawIssueNode(10);
    const advancingRepo: HubHeld = {
      target: "repo",
      open: false,
      confirmedAt,
      facts: {
        slug: { value: REPO, confirmedAt, copiedAt },
        defaultBranch: { value: "main", confirmedAt, copiedAt },
        [ASSIGNED_ISSUES_FACT]: { value: [10], confirmedAt, copiedAt },
        [ASSIGNED_LOGINS_FACT]: {
          value: { alice: [10] },
          confirmedAt,
          copiedAt,
        },
        [ISSUE_STORES_FACT]: {
          value: {
            types: [{ id: "T_1", name: "Bug" }],
            fields: [],
            complete: true,
          },
          confirmedAt,
          copiedAt,
        },
      },
    };
    const advancingIssue: HubHeld = {
      target: "issue:10",
      open: true,
      confirmedAt,
      facts: {
        number: { value: 10, version: confirmedAt, confirmedAt, copiedAt },
        title: {
          value: "Issue 10",
          version: confirmedAt,
          confirmedAt,
          copiedAt,
        },
        state: { value: "open", version: confirmedAt, confirmedAt, copiedAt },
        labels: { value: [], version: confirmedAt, confirmedAt, copiedAt },
        assignees: {
          value: ["alice"],
          version: confirmedAt,
          confirmedAt,
          copiedAt,
        },
        [DISPATCH_ROW_FACT]: {
          value: n10,
          version: confirmedAt,
          confirmedAt,
          copiedAt,
        },
      },
    };
    const directCalls: string[] = [];
    const { tracker: direct, getSeededStores } = fakeDirectTracker({
      directCalls,
      directRows: { "#11": { identifier: "#11", value: rawIssueNode(11) } },
    });
    const malformedRow: HubHeld = {
      target: "issue:11",
      open: true,
      confirmedAt,
      facts: {
        [DISPATCH_ROW_FACT]: {
          value: {
            number: 11,
            repository: { nameWithOwner: REPO },
            state: "OPEN",
          },
          version: confirmedAt,
          confirmedAt,
          copiedAt,
        },
      },
    };
    const wrapped = wrapGitHubTracker({
      direct,
      hub: {
        read: async (targets) =>
          targets.map((t) =>
            t.kind === "issue" && t.issue === 10
              ? advancingIssue
              : t.kind === "issue" && t.issue === 11
                ? malformedRow
                : null,
          ),
      },
      issueRepo: REPO,
      getRepository: async () => advancingRepo,
      nowMs: NOW,
    });
    const rows = await wrapped.tracker.dispatchSource?.queue("alice");
    expect(rows?.map((r) => r.identifier)).toEqual(["#10"]);
    await wrapped.tracker.facetStores({ discovery: false });
    expect(getSeededStores()).not.toBeNull();
    expect(directCalls).toEqual(["facetStores:seeded"]);
    expect(wrapped.notServed()).toEqual([]);

    // Malformed dispatchRow on #11 falls back directly and records hubNotServed("malformed")
    const fallbackIssue = await wrapped.tracker.dispatchSource?.issue("#11");
    expect(fallbackIssue?.identifier).toBe("#11");
    expect(directCalls).toContain("issue:#11");
    expect(wrapped.notServed()).toMatchObject([
      { part: "tracker", code: "malformed" },
    ]);
  });
});

describe("freshPickup live blocker check", () => {
  test("refuses a direct factory pickup when a live open blocker was added since the copy", async () => {
    const directCalls: string[] = [];
    const item: PoolIssue = {
      identifier: "#20",
      title: "Direct factory item",
      url: `https://github.com/${REPO}/issues/20`,
      createdAt: AT,
      updatedAt: AT,
      priority: 2,
      type: "feature",
      size: "small",
      isEpic: false,
      hasOpenChildren: false,
      labels: [],
      truncated: [],
      assignee: { id: "U_bot", name: "factory-bot" },
      state: { id: "todo", name: "Todo", type: "unstarted" },
    };
    const openBlocker: PoolIssue = {
      ...item,
      identifier: "#19",
      title: "Open blocker",
    };
    const { tracker } = fakeDirectTracker({
      directCalls,
      directPool: { "#20": item, "#19": openBlocker },
      directRelations: { "#20": [{ type: "blocked_by", issue: "#19" }] },
    });
    const section = {
      identity: "factory-bot",
      states: ["todo"],
    } as unknown as DispatchSection;
    const refused = await freshPickup(tracker, section, "#20", {});
    expect(typeof refused).toBe("string");
    expect(refused).toContain("blocked by #19");
  });
});
