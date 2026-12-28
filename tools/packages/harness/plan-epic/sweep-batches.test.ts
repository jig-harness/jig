/**
 * `sweep` over many epics through each real adapter: the reads of the epics,
 * their children and their relations are batched, and the ranking is the one
 * a snapshot of each epic on its own gives.
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import {
  facetInputs,
  parseTrackerConfig,
} from "../../../../plugin/shared/tracker/config.ts";
import { resolveFacets } from "../../../../plugin/shared/tracker/facets/config.ts";
import { JIG_TAXONOMY } from "../../../../plugin/shared/__tests__/tracker/github-fixtures.ts";
import { linearTracker } from "../../../../packages/harness/src/shared/tracker/linear.ts";
import { formatJson } from "../../../../plugin/shared/json-out.ts";
import { DEFAULT_SCOPE } from "../../../../packages/harness/src/skills/plan-epic/lib/settings.ts";
import {
  computeEpicHealth,
  rankEpics,
} from "../../../../packages/harness/src/skills/plan-epic/lib/sweep.ts";
import {
  fetchSnapshot,
  listOpenEpics,
  type PlanTracker,
  snapshotSettings,
} from "../../../../packages/harness/src/skills/plan-epic/lib/tracker-read.ts";
import { main as sweepMain } from "../../../../packages/harness/src/skills/plan-epic/sweep.ts";
import {
  GitHubRepo,
  githubOverRepo,
  repoIssue,
} from "./adapter-github-fixtures.ts";
import { JiraSite, jiraOver } from "./adapter-jira-fixtures.ts";
import { FakeLinear, fakeIssue } from "./adapter-linear-fixtures.ts";
import { SETTINGS } from "./fixtures.ts";
import { MemoryTracker, memoryIssue, memoryState } from "./memory-tracker.ts";
import { fakeRuntime, NOW_MS } from "./runtime-fixtures.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";
import type { RelatedIssue } from "../../../../plugin/shared/tracker/epic-port.ts";

const LABELS = { epic: "epic", hitl: "hitl", manualOps: "manual-ops" };
const EPICS = 50;
const OUTSIDE = 900;

/** Epic `i` and its three children, by number. */
const epicNumber = (i: number) => 100 + i * 10;
const EPIC_NUMBERS = Array.from({ length: EPICS }, (_, i) => epicNumber(i));

/**
 * What makes the epics' health differ. In every epic the first child blocks
 * the second; every third epic has a cycle, every fourth a blocker that was
 * canceled outside the epics, and every fifth is blocked by the next epic's child.
 */
function blockers(): Array<[from: number, to: number]> {
  return EPIC_NUMBERS.flatMap((epic, i) => {
    const pairs: Array<[number, number]> = [[epic + 1, epic + 2]];
    if (i % 3 === 0) pairs.push([epic + 2, epic + 1]);
    if (i % 4 === 0) pairs.push([OUTSIDE, epic + 3]);
    if (i % 5 === 0 && i + 1 < EPICS) pairs.push([epic + 11, epic + 3]);
    return pairs;
  });
}

const childrenOf = (epic: number) => [epic + 1, epic + 2, epic + 3];
const PLAN = "## Outcome\n\nShip it.";
/** Some epics carry a plan section the planner did not render. */
const description = (epic: number) =>
  epic % 20 === 0 ? `${PLAN}\n\n## Execution Plan\n\nBy hand.` : PLAN;

interface Scope {
  tracker: PlanTracker;
  /** The name of each request sent so far. */
  requests(): string[];
}

function github(): Scope {
  const issues = [repoIssue(OUTSIDE, { open: false, reason: "NOT_PLANNED" })];
  for (const epic of EPIC_NUMBERS) {
    issues.push(repoIssue(epic, { labels: ["epic"], body: description(epic) }));
    for (const n of childrenOf(epic))
      issues.push(repoIssue(n, { parent: epic, labels: ["small"] }));
  }
  const repo = new GitHubRepo(issues);
  for (const [from, to] of blockers()) repo.get(to).blockedBy.push(from);
  const { tracker, calls } = githubOverRepo(repo);
  return { tracker, requests: () => calls.map((c) => c.op) };
}

function linear(): Scope {
  const team = new FakeLinear([
    fakeIssue(`ENG-${OUTSIDE}`, { state: "Canceled" }),
  ]);
  for (const epic of EPIC_NUMBERS)
    for (const issue of [
      fakeIssue(`ENG-${epic}`, {
        labels: ["epic"],
        description: description(epic),
      }),
      ...childrenOf(epic).map((n) =>
        fakeIssue(`ENG-${n}`, { parent: `ENG-${epic}` }),
      ),
    ])
      team.issues.set(issue.identifier, issue);
  for (const [from, to] of blockers())
    team.relate("blocks", `ENG-${from}`, `ENG-${to}`);
  const config = parseTrackerConfig({
    issue_tracker: { adapter: "linear", team: "ENG" },
  });
  const tracker = linearTracker({
    team: "ENG",
    states: config.states,
    transport: team.transport,
    facets: resolveFacets(facetInputs(config), {
      path: "label-taxonomy.yaml",
      ...JIG_TAXONOMY,
    }),
  });
  return { tracker, requests: () => team.seen.map((s) => s.op) };
}

function jira(): Scope {
  const site = new JiraSite().add(`ENG-${OUTSIDE}`, { status: "Canceled" });
  for (const epic of EPIC_NUMBERS) {
    site.add(`ENG-${epic}`, {
      type: "Epic",
      labels: ["epic"],
      description: description(epic),
    });
    for (const n of childrenOf(epic))
      site.add(`ENG-${n}`, { parent: `ENG-${epic}` });
  }
  for (const [from, to] of blockers()) site.block(`ENG-${from}`, `ENG-${to}`);
  const { tracker } = jiraOver(site);
  return {
    tracker,
    requests: () => site.calls.map((c) => c.route.replace(/ENG-\d+/, "<key>")),
  };
}

async function sweep(tracker: PlanTracker): Promise<string> {
  const lines: string[] = [];
  const ctx = {
    settings: snapshotSettings(tracker, LABELS, "execution-plan-v1"),
  };
  await sweepMain(["--format", "json"], (line) => lines.push(line), {
    ...fakeRuntime(new MemoryTracker()),
    tracker: () => tracker,
    readContext: () => ctx,
  });
  return lines.join("\n");
}

/** The ranking from one `fetchSnapshot` per epic. */
async function oneByOne(tracker: PlanTracker): Promise<string> {
  const ctx = {
    settings: snapshotSettings(tracker, LABELS, "execution-plan-v1"),
    nowMs: NOW_MS,
  };
  const healths = [];
  for (const { identifier } of await listOpenEpics(tracker, ctx.settings))
    healths.push(
      computeEpicHealth(await fetchSnapshot(tracker, identifier, ctx), {
        nowMs: NOW_MS,
        maxAgeDays: 30,
        scope: DEFAULT_SCOPE,
      }),
    );
  return formatJson(rankEpics(healths));
}

describe("a sweep of 50 epics", () => {
  for (const [name, open] of Object.entries({ github, linear, jira }))
    it(`batches each kind of read on ${name}, and ranks the epics as one read at a time does`, async () => {
      const { tracker, requests } = open();
      const swept = await sweep(tracker);
      const counts = new Map<string, number>();
      for (const request of requests())
        counts.set(request, (counts.get(request) ?? 0) + 1);
      // 50 epics, 150 children and an outside blocker: no kind of request
      // comes near one per epic.
      for (const [request, count] of counts)
        expect(`${request}: ${count <= 16}`).toBe(`${request}: true`);
      expect(requests().length).toBeLessThan(EPICS / 2);

      const ranked = JSON.parse(swept) as Array<{
        findingCounts: { error: number };
      }>;
      expect(ranked).toHaveLength(EPICS);
      // The fixture's epics do differ in health.
      expect(
        new Set(ranked.map((e) => e.findingCounts.error)).size,
      ).toBeGreaterThan(1);
      expect(swept).toBe(await oneByOne(tracker));
    });
});

describe("a batch that leaves keys out", () => {
  function scope() {
    const t = new MemoryTracker([
      memoryIssue("ENG-90", { state: memoryState("canceled") }),
    ]);
    for (const epic of ["ENG-1", "ENG-2"]) {
      t.add(memoryIssue(epic, { isEpic: true, labels: ["epic"] }));
      t.add(memoryIssue(`${epic}1`, { parent: epic }));
    }
    t.block("ENG-90", "ENG-11").block("ENG-21", "ENG-11");
    return t;
  }

  it("reads each of them on its own, and ranks the same", async () => {
    const t = scope();
    const lines: string[] = [];
    await sweepMain([], (line) => lines.push(line), fakeRuntime(t));

    const partial = scope();
    partial.epicOutlines = async (keys) =>
      new Map(
        keys
          .filter((key) => key === "ENG-1")
          .map((key) => [key, { description: "", children: ["ENG-11"] }]),
      );
    partial.relatedIssues = async () => new Map();
    const swept: string[] = [];
    await sweepMain([], (line) => swept.push(line), fakeRuntime(partial));
    expect(swept).toEqual(lines);
    expect(partial.reads).not.toContain("listChildren ENG-1");
    expect(partial.reads).toContain("listChildren ENG-2");
    expect(partial.reads).toContain("listRelations ENG-11");
  });

  it("refuses a child that neither read returns, printing nothing", async () => {
    const t = scope();
    t.epicOutlines = async (keys) =>
      new Map(
        keys.map((key) => [key, { description: "", children: ["ENG-404"] }]),
      );
    const lines: string[] = [];
    await expect(
      sweepMain([], (line) => lines.push(line), fakeRuntime(t)),
    ).rejects.toThrow(/ENG-404 is listed as a child of ENG-1/);
    expect(lines).toEqual([]);
  });

  it("ranks an outside blocker without reading that blocker's relations", async () => {
    const expected = await sweep(scope());
    const t = scope();
    t.relatedIssues = async (keys) => {
      expect(keys).not.toContain("ENG-90");
      return new Map();
    };
    expect(await sweep(t)).toBe(expected);
  });

  it("has at most four reads in flight", async () => {
    const t = new MemoryTracker();
    for (let i = 100; i < 120; i++)
      t.add(memoryIssue(`ENG-${i}`, { isEpic: true, labels: ["epic"] }));
    const read = t.getIssue.bind(t);
    let inFlight = 0;
    let most = 0;
    t.getIssue = async (key) => {
      most = Math.max(most, ++inFlight);
      await Promise.resolve();
      inFlight--;
      return read(key);
    };
    await sweepMain([], () => undefined, {
      ...fakeRuntime(t),
      readContext: () => ({ settings: SETTINGS }),
    });
    expect(most).toBe(4);
  });
});

/** The sweep's own bound, as `sweep.ts` states it. */
const SWEEP_FETCH_DEADLINE_MS = 15 * 60_000;

/** Two epics, each with one child. */
function twoEpics(): MemoryTracker {
  const t = new MemoryTracker();
  for (const epic of ["ENG-1", "ENG-2"]) {
    t.add(memoryIssue(epic, { isEpic: true, labels: ["epic"] }));
    t.add(memoryIssue(`${epic}1`, { parent: epic }));
  }
  return t;
}

describe("the sweep's deadline", () => {
  afterEach(() => setSystemTime());

  it("hands the batched reads the deadline it enforces", async () => {
    const t = twoEpics();
    const seen: Array<number | undefined> = [];
    t.epicOutlines = async (keys, options) => {
      seen.push(options?.deadline);
      return new Map(
        keys.map((key) => [key, { description: "", children: [`${key}1`] }]),
      );
    };
    t.relatedIssues = async (keys, options) => {
      seen.push(options?.deadline);
      const out = new Map<string, RelatedIssue>();
      for (const key of keys) {
        const issue = await t.poolIssue(key);
        if (issue !== null) out.set(key, { ...issue, relations: [] });
      }
      return out;
    };
    const before = currentMs();
    await sweepMain([], () => undefined, fakeRuntime(t));
    const after = currentMs();
    expect(seen).toHaveLength(2);
    for (const deadline of seen) {
      expect(deadline).toBeGreaterThanOrEqual(before + SWEEP_FETCH_DEADLINE_MS);
      expect(deadline).toBeLessThanOrEqual(after + SWEEP_FETCH_DEADLINE_MS);
    }
  });

  it("refuses the ranking when a batched read finishes past it", async () => {
    setSystemTime(new Date(currentMs()));
    const t = twoEpics();
    t.epicOutlines = async (keys, options) => {
      // The read spends the whole deadline, and returns successfully.
      setSystemTime(new Date((options?.deadline ?? 0) + 1_000));
      return new Map(
        keys.map((key) => [key, { description: "", children: [] }]),
      );
    };
    const lines: string[] = [];
    await expect(
      sweepMain([], (line) => lines.push(line), fakeRuntime(t)),
    ).rejects.toThrow(/took longer than 900s/);
    expect(lines).toEqual([]);
  });

  it("refuses the ranking when its final single read finishes past it", async () => {
    const start = currentMs();
    setSystemTime(new Date(start));
    const t = twoEpics();
    const listRelations = t.listRelations.bind(t);
    t.listRelations = async (key) => {
      const relations = await listRelations(key);
      setSystemTime(new Date(start + SWEEP_FETCH_DEADLINE_MS + 1));
      return relations;
    };
    const lines: string[] = [];
    await expect(
      sweepMain([], (line) => lines.push(line), fakeRuntime(t)),
    ).rejects.toThrow(/took longer than 900s/);
    expect(lines).toEqual([]);
  });
});

describe("what the adapters leave out of a batch", () => {
  it("GitHub: a missing issue, and one whose comments hold a legacy related link", async () => {
    const legacy = "<!-- jig:related acme/app#4 -->";
    const { tracker } = githubOverRepo(
      new GitHubRepo([
        repoIssue(1, { labels: ["epic"], body: "Ship it." }),
        repoIssue(2, { parent: 1, comments: [legacy] }),
        repoIssue(3, { parent: 1, comments: ["a note"], blockedBy: [2] }),
        repoIssue(4),
      ]),
    );
    const outlines = await tracker.epicOutlines?.(["#1", "#404"]);
    expect([...(outlines ?? [])]).toEqual([
      ["#1", { description: "Ship it.", children: ["#2", "#3"] }],
    ]);
    const related = await tracker.relatedIssues?.(["#2", "#3", "#404"]);
    expect([...(related ?? [])].map(([key, i]) => [key, i.relations])).toEqual([
      ["#3", [{ type: "blocked_by", issue: "#2" }]],
    ]);
  });

  it("GitHub: an issue with a further page of children or relations", async () => {
    const repo = new GitHubRepo([
      repoIssue(1, { labels: ["epic"] }),
      repoIssue(2, { parent: 1 }),
    ]);
    const answer = repo.answer;
    repo.answer = (call) => {
      const more = {
        pageInfo: { hasNextPage: true, endCursor: "c" },
        nodes: [],
      };
      const data = answer(call) as Record<string, { issue: object }>;
      if (!("i0" in data)) return data;
      return {
        i0: { issue: { ...data.i0?.issue, subIssues: more, blocking: more } },
      };
    };
    const { tracker } = githubOverRepo(repo);
    expect(await tracker.epicOutlines?.(["#1"])).toEqual(new Map());
    expect(await tracker.relatedIssues?.(["#2"])).toEqual(new Map());
  });

  it("Linear: an epic with a further page of children", async () => {
    const team = new FakeLinear([fakeIssue("ENG-1"), fakeIssue("ENG-2")]);
    const tracker = linearTracker({
      team: "ENG",
      states: parseTrackerConfig({
        issue_tracker: { adapter: "linear", team: "ENG" },
      }).states,
      transport: async (query, variables) => {
        const data = (await team.transport(query, variables)) as {
          issues: { nodes: Array<{ children: { pageInfo: object } }> };
        };
        const first = data.issues.nodes[0];
        if (first !== undefined)
          first.children.pageInfo = { hasNextPage: true, endCursor: "c" };
        return data;
      },
    });
    const outlines = await tracker.epicOutlines?.(["ENG-1", "ENG-2"]);
    expect([...(outlines?.keys() ?? [])]).toEqual(["ENG-2"]);
  });
});

describe("a batched read's deadline", () => {
  const past = () => ({ deadline: currentMs() - 1 });
  const stopped = /deadline has passed/;

  it("GitHub sends no request for either read once it has passed", async () => {
    const { tracker, calls } = githubOverRepo(
      new GitHubRepo([repoIssue(1, { labels: ["epic"] })]),
    );
    await expect(tracker.epicOutlines?.(["#1"], past())).rejects.toThrow(
      stopped,
    );
    await expect(tracker.relatedIssues?.(["#1"], past())).rejects.toThrow(
      stopped,
    );
    expect(calls).toEqual([]);
  });

  it("GitHub stops before its next batch when the caller cancels", async () => {
    const keys = Array.from({ length: 25 }, (_, i) => `#${i + 1}`);
    const repo = new GitHubRepo(
      keys.map((_, i) => repoIssue(i + 1, { labels: ["epic"] })),
    );
    const answer = repo.answer;
    let answered = 0;
    const controller = new AbortController();
    repo.answer = (call) => {
      const out = answer(call);
      if (++answered === 1) controller.abort();
      return out;
    };
    const { tracker } = githubOverRepo(repo);
    await expect(
      tracker.epicOutlines?.(keys, { signal: controller.signal }),
    ).rejects.toThrow(/aborted|stopped/);
    expect(answered).toBe(1);
  });

  it("Linear sends no request for either read once it has passed", async () => {
    const team = new FakeLinear([fakeIssue("ENG-1", { labels: ["epic"] })]);
    const tracker = linearTracker({
      team: "ENG",
      states: parseTrackerConfig({
        issue_tracker: { adapter: "linear", team: "ENG" },
      }).states,
      transport: team.transport,
    });
    await expect(tracker.epicOutlines?.(["ENG-1"], past())).rejects.toThrow(
      stopped,
    );
    await expect(tracker.relatedIssues?.(["ENG-1"], past())).rejects.toThrow(
      stopped,
    );
    expect(team.seen).toEqual([]);
  });

  it("Jira sends no request for either read once it has passed", async () => {
    const site = new JiraSite().add("ENG-1", {
      type: "Epic",
      labels: ["epic"],
    });
    const { tracker } = jiraOver(site);
    await expect(tracker.epicOutlines?.(["ENG-1"], past())).rejects.toThrow(
      stopped,
    );
    await expect(tracker.relatedIssues?.(["ENG-1"], past())).rejects.toThrow(
      stopped,
    );
    expect(site.calls).toEqual([]);
  });
});
