/**
 * Post-ranking batching under `priorities.enforce` and footprint-aware batch
 * formation: lane isolation, paused-lead independence, in-flight non-poisoning,
 * and file/directory/epic sibling affinity.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classify } from "../../shared/priorities/classify.ts";
import { PRIORITIES_FILE } from "../../shared/priorities/record.ts";
import { rank } from "../../shared/priorities/ranker.ts";
import { dump } from "../../shared/yaml.ts";
import {
  input,
  item,
  objectiveWork,
} from "../../shared/__tests__/priorities-fixtures.ts";
import type { ItemClass } from "../lib/allocation-store.ts";
import {
  type Footprint,
  type InFlight,
  type OverlapModel,
  UNKNOWN_FOOTPRINT,
} from "../lib/overlap.ts";
import { overlapOf } from "../lib/overlap-config.ts";
import { overlapModel } from "../lib/overlap-plan.ts";
import { planPickups } from "../lib/plan-pickups.ts";
import { enforcePickupOrder } from "../lib/priorities-order.ts";
import { batchPickups } from "../lib/queue-batch.ts";
import {
  type BatchFootprintContext,
  epicOf,
  inFlightBucket,
  siblingAffinity,
} from "../lib/queue-batch-footprints.ts";
import { preparePriorities, rankPriorities } from "../lib/tick-priorities.ts";
import { batchesAfterRanking } from "../lib/tick-plan.ts";
import type { QueueIssue } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import type { Action, DispatchSection, WantedItem } from "../lib/types.ts";
import { git, scratchDir } from "./git-fixtures.ts";
import { report } from "./line-fixtures.ts";

const SLUG = "example-org/web";
const NOW = Date.parse("2026-11-18T08:00:00Z");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  return scratchDir("jig-batch-order-", dirs);
}

/** A checkout with size taxonomy and optional priorities record on `origin/main`. */
function checkout(withPriorities = false): string {
  const dir = scratch();
  writeFileSync(
    join(dir, "label-taxonomy.yaml"),
    `version: 1
types:
  - id: task
statuses:
  - id: todo
groups:
  - id: size
    required: true
    labels:
      - id: xs
      - id: small
      - id: medium
`,
  );
  if (withPriorities) {
    git(dir, "init", "-q", "-b", "main");
    mkdirSync(join(dir, ".config"), { recursive: true });
    const objective = (id: string, cls: string) => ({
      id,
      class: cls,
      purpose: `the ${id} purpose`,
      endState: `the ${id} end state`,
      owner: "maintainers",
      epics: [{ scope: SLUG, labels: [id] }],
    });
    writeFileSync(
      join(dir, PRIORITIES_FILE),
      dump({
        level: "repository",
        scope: SLUG,
        revision: 1,
        objectives: [
          objective("core-goal", "core"),
          objective("tactical-goal", "tactical"),
          objective("peripheral-goal", "peripheral"),
        ],
      }),
    );
    git(dir, "add", PRIORITIES_FILE);
    git(dir, "commit", "-q", "-m", "record");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  }
  return dir;
}

const VALUES: Record<string, unknown> = {
  do_item: {
    agents: {
      codearea_areas: {
        "area:tools": "tools",
        "area:ui": "ui",
      },
    },
  },
};

function wantedItem(
  key: string,
  opts: {
    area?: string;
    size?: string;
    priority?: number;
    labels?: string[];
    epic?: string;
    parent?: string;
  } = {},
): WantedItem {
  const areaLabel = opts.area ?? "area:tools";
  const queueIssue: QueueIssue = {
    identifier: key,
    title: `task ${key}`,
    url: null,
    priority: opts.priority ?? 2,
    type: "task",
    size: opts.size ?? "small",
    createdAt: "2026-01-01T00:00:00Z",
    state: { id: "s", name: "Todo", type: "unstarted" },
    assignee: { id: "a", name: "alex" },
    labels: [areaLabel, ...(opts.labels ?? [])],
    isEpic: false,
    hasOpenChildren: false,
    truncated: [],
    relations: [],
    parent:
      opts.parent === undefined
        ? null
        : {
            issue: { ...queueIssueBase(), identifier: opts.parent },
            description: "",
            parent: null,
          },
  };
  return {
    key,
    title: `task ${key}`,
    url: null,
    state: "Todo",
    assignee: "alex",
    assignedBy: "writer",
    servedPerson: "alex",
    ...(opts.epic === undefined ? {} : { ancestorEpic: opts.epic }),
    queueIssue,
  };
}

/** The issue fields a parent's `PoolIssue` needs; its identifier is replaced per parent. */
function queueIssueBase(): QueueIssue {
  return {
    identifier: "",
    title: "",
    url: null,
    priority: 2,
    type: "task",
    size: "small",
    createdAt: "2026-01-01T00:00:00Z",
    state: { id: "s", name: "Todo", type: "unstarted" },
    assignee: { id: "a", name: "alex" },
    labels: [],
    isEpic: false,
    hasOpenChildren: false,
    truncated: [],
    relations: [],
    parent: null,
  };
}

function pickupAction(key: string, relaunch = false): Action {
  return {
    stage: "pickup",
    target: key,
    record: "tracker",
    reason: "ready",
    ...(relaunch
      ? {
          relaunch: {
            record: "rec-1",
            workspace: { id: "w1", path: "/tmp/w1" },
            head: "abc123",
          },
        }
      : {}),
    evidence: { servedPerson: "alex" },
  };
}

function membersOfAction(a: Action): string[] | null {
  if (a.evidence.batchItems === undefined) return null;
  return (JSON.parse(String(a.evidence.batchItems)) as { key: string }[]).map(
    (m) => m.key,
  );
}

function fp(
  files: string[] = [],
  dirsList: string[] = [],
  areas: string[] = [],
): Footprint {
  return { known: true, files, dirs: dirsList, areas };
}

function model(
  overrides: { maxPerFile?: number; ignore?: string[] } = {},
): OverlapModel {
  const base = overlapOf({} as DispatchSection);
  return overlapModel(
    {
      ...base,
      ...(overrides.maxPerFile === undefined
        ? {}
        : { maxPerFile: overrides.maxPerFile }),
      ...(overrides.ignore === undefined ? {} : { ignore: overrides.ignore }),
    },
    () => 0.25,
    null,
  );
}

function inFlightPr(ref: string, files: string[]): InFlight {
  return {
    kind: "pull request",
    ref,
    url: null,
    state: "open",
    footprint: fp(files),
    quiet: false,
  };
}

describe("post-ranking batching under priorities.enforce", () => {
  it("groups same-area items only within the same active lane and preserves memberLanes", () => {
    const root = checkout();
    const items = [
      ...objectiveWork(2, ["core", "tactical"]),
      item("#901"),
      item("#902"),
    ];
    const base = input({
      snapshot: { readAt: "now", items },
      capacity: { starts: items.length },
    });
    const ranking = rank(base);
    const classes: Record<string, ItemClass> = {};
    for (const c of classify(items, base.records, null, false))
      classes[c.item.key] = {
        lane: c.lane,
        objective: c.placement?.objective ?? null,
        owners: c.owners as Record<string, string>,
      };

    const wanted = [
      wantedItem("#101"),
      wantedItem("#102"),
      wantedItem("#201"),
      wantedItem("#202"),
      wantedItem("#901"),
      wantedItem("#902"),
    ];
    // Queue order puts unallocated and tactical before core; enforced order must govern.
    const rawActions = ["#901", "#201", "#102", "#902", "#202", "#101"].map(
      (k) => pickupAction(k),
    );
    const { actions, order } = enforcePickupOrder(
      rawActions,
      ranking,
      classes,
      "start",
      items,
      (ordered, laneOf) =>
        batchPickups(ordered, wanted, VALUES, root, undefined, {
          ...(laneOf === undefined ? {} : { groupKey: laneOf }),
        }),
    );

    // Core #101 + #102 batch together even though tactical #201 sits between them in the shortlist.
    // Tactical #201 + #202 batch in their own lane; unallocated #901 + #902 batch after ranked work.
    expect(actions.map((a) => [a.target, membersOfAction(a)])).toEqual([
      ["#101", ["#101", "#102"]],
      ["#201", ["#201", "#202"]],
      ["#901", ["#901", "#902"]],
    ]);
    expect(
      order.starts.map((s) => ({
        target: s.target,
        lane: s.lane,
        memberLanes: s.memberLanes,
      })),
    ).toEqual([
      { target: "#101", lane: "core", memberLanes: ["core", "core"] },
      {
        target: "#201",
        lane: "tactical",
        memberLanes: ["tactical", "tactical"],
      },
      {
        target: "#901",
        lane: "unallocated",
        memberLanes: ["unallocated", "unallocated"],
      },
    ]);
  });

  it("lets active core siblings batch when a higher-queued peripheral item is paused", () => {
    const root = checkout();
    const items = [...objectiveWork(2, ["core", "peripheral"])];
    const base = input({
      snapshot: { readAt: "now", items },
      capacity: { starts: items.length },
      weights: {
        weights: { core: 50, tactical: 25, peripheral: 0, "bug-other": 15 },
        source: "file",
        problems: [],
      },
    });
    const ranking = rank(base);
    const classes: Record<string, ItemClass> = {};
    for (const c of classify(items, base.records, null, false))
      classes[c.item.key] = {
        lane: c.lane,
        objective: c.placement?.objective ?? null,
        owners: c.owners as Record<string, string>,
      };
    const wanted = [wantedItem("#301"), wantedItem("#101"), wantedItem("#102")];
    // Peripheral #301 arrives first in queue order, ahead of core #101 and #102.
    const { actions, order } = enforcePickupOrder(
      ["#301", "#101", "#102"].map((k) => pickupAction(k)),
      ranking,
      classes,
      "start",
      items,
      (ordered, laneOf) =>
        batchPickups(ordered, wanted, VALUES, root, undefined, {
          ...(laneOf === undefined ? {} : { groupKey: laneOf }),
        }),
    );
    expect(actions.map((a) => [a.target, membersOfAction(a)])).toEqual([
      ["#101", ["#101", "#102"]],
    ]);
    expect(order.withheld.map((w) => [w.target, w.lane])).toEqual([
      ["#301", "peripheral"],
    ]);
  });

  it("keeps unranked items out of batches with ranked or unallocated work", () => {
    const root = checkout();
    const items = [...objectiveWork(1, ["core"])];
    const base = input({
      snapshot: { readAt: "now", items },
      capacity: { starts: items.length },
    });
    const ranking = rank(base);
    const classes: Record<string, ItemClass> = {};
    for (const c of classify(items, base.records, null, false))
      classes[c.item.key] = {
        lane: c.lane,
        objective: c.placement?.objective ?? null,
        owners: c.owners as Record<string, string>,
      };
    const wanted = [wantedItem("#101"), wantedItem("#999")];
    const { actions } = enforcePickupOrder(
      ["#101", "#999"].map((k) => pickupAction(k)),
      ranking,
      classes,
      "start",
      items,
      (ordered, laneOf) =>
        batchPickups(ordered, wanted, VALUES, root, undefined, {
          ...(laneOf === undefined ? {} : { groupKey: laneOf }),
        }),
    );
    expect(actions.map((a) => [a.target, membersOfAction(a)])).toEqual([
      ["#101", null],
      ["#999", null],
    ]);
  });

  it("reports per-batch member counts to hostStartOrder and runs deferred batching through rankPriorities", () => {
    const repo = checkout(true);
    const home = scratch();
    const state = scratch();
    mkdirSync(join(home, ".jig"), { recursive: true });
    const wanted = [
      wantedItem("#1", { labels: ["core-goal"] }),
      wantedItem("#2", { labels: ["tactical-goal"] }),
      wantedItem("#3", { labels: ["core-goal"] }),
    ];
    const r = report({
      path: repo,
      slug: SLUG,
      actions: wanted.map((w) => pickupAction(w.key)),
    });
    const prepared = preparePriorities(r, {
      slug: SLUG,
      path: repo,
      defaultBranch: "main",
      scope: SLUG,
      pickups: wanted,
      unplaced: [],
      trackerComplete: true,
      nowMs: NOW,
      env: { JIG_HOME: join(home, ".jig") },
      stateRoot: state,
      enforce: true,
    });
    expect(prepared).not.toBeNull();
    if (!prepared) return;
    prepared.batch = (ordered, laneOf) =>
      batchPickups(ordered, wanted, VALUES, repo, undefined, {
        ...(laneOf === undefined ? {} : { groupKey: laneOf }),
      });
    const host = rankPriorities([prepared], NOW, true, true);
    expect(r.actions.map((a) => [a.target, membersOfAction(a)])).toEqual([
      ["#1", ["#1", "#3"]],
      ["#2", null],
    ]);
    expect(host?.repos[0]?.members?.get("#1")).toBe(2);
    expect(host?.repos[0]?.members?.get("#2")).toBe(1);
  });

  it("defers batching only for an owned repository with a prepared ranking under enforce", () => {
    expect(batchesAfterRanking(true, {}, true)).toBe(true);
    expect(batchesAfterRanking(false, {}, true)).toBe(false);
    expect(batchesAfterRanking(true, null, true)).toBe(false);
    expect(batchesAfterRanking(true, {}, false)).toBe(false);
  });

  it("defers batching in planPickups when deferBatch is set", () => {
    const root = checkout();
    const pickups = [wantedItem("#1"), wantedItem("#2")];
    const baseInput = {
      slug: SLUG,
      section: {
        identity: "factory",
        pickupStates: ["Todo"],
        inProgressState: "In Progress",
        prOpenState: null,
        stalledAfterMs: 60_000,
        blockedAfterMs: 60_000,
        pickupDeadlineMs: 60_000,
        followupCommand: null,
      } as unknown as DispatchSection,
      pickups,
      claimed: [],
      sessions: { ok: true as const, source: "test", workspaces: [] },
      launches: [],
      idleSince: new Map<string, number>(),
      nowMs: NOW,
      values: VALUES,
      root,
    };
    const immediate = planPickups(baseInput);
    expect(immediate.actions).toHaveLength(1);
    expect(membersOfAction(immediate.actions[0] as Action)).toEqual([
      "#1",
      "#2",
    ]);

    const deferred = planPickups({ ...baseInput, batch: false });
    expect(deferred.actions).toHaveLength(2);
    expect(
      deferred.actions.every((a) => a.evidence.batchItems === undefined),
    ).toBe(true);
  });

  it("never batches a relaunch action with new pickups", () => {
    const root = checkout();
    const wanted = [wantedItem("#1"), wantedItem("#2")];
    const actions = [pickupAction("#1", true), pickupAction("#2")];
    const result = batchPickups(actions, wanted, VALUES, root);
    expect(result.map((a) => [a.target, membersOfAction(a)])).toEqual([
      ["#1", null],
      ["#2", null],
    ]);
  });
});

describe("footprint-aware batching", () => {
  it("keeps an in-flight overlapping sibling out of a clean batch", () => {
    const root = checkout();
    const wanted = [wantedItem("#1"), wantedItem("#2"), wantedItem("#3")];
    const footprints: BatchFootprintContext = {
      footprints: new Map([
        ["#1", fp(["src/a.ts"])],
        ["#2", fp(["src/hot.ts"])],
        ["#3", fp(["src/c.ts"])],
      ]),
      inFlight: [inFlightPr("#10", ["src/hot.ts"])],
      model: model(),
    };
    expect(inFlightBucket("#1", footprints)).toBe("clean");
    expect(inFlightBucket("#2", footprints)).toBe("overlap");
    expect(inFlightBucket("#3", footprints)).toBe("clean");

    const result = batchPickups(
      wanted.map((w) => pickupAction(w.key)),
      wanted,
      VALUES,
      root,
      undefined,
      { footprints },
    );
    expect(result.map((a) => [a.target, membersOfAction(a)])).toEqual([
      ["#1", ["#1", "#3"]],
      ["#2", null],
    ]);
  });

  it("isolates unknown-footprint items from clean batches while still batching unknown items together", () => {
    const root = checkout();
    const wanted = [
      wantedItem("#1"),
      wantedItem("#2"),
      wantedItem("#3"),
      wantedItem("#4"),
    ];
    const footprints: BatchFootprintContext = {
      footprints: new Map([
        ["#1", fp(["src/a.ts"])],
        ["#2", UNKNOWN_FOOTPRINT],
        ["#3", fp(["src/c.ts"])],
        ["#4", UNKNOWN_FOOTPRINT],
      ]),
      inFlight: [],
      model: model(),
    };
    const result = batchPickups(
      wanted.map((w) => pickupAction(w.key)),
      wanted,
      VALUES,
      root,
      undefined,
      { footprints },
    );
    expect(result.map((a) => [a.target, membersOfAction(a)])).toEqual([
      ["#1", ["#1", "#3"]],
      ["#2", ["#2", "#4"]],
    ]);
  });

  it("isolates over-bound items from clean batches and lets over-bound siblings batch together", () => {
    const root = checkout();
    const wanted = [wantedItem("#1"), wantedItem("#2"), wantedItem("#3")];
    const footprints: BatchFootprintContext = {
      footprints: new Map([
        ["#1", fp(["src/a.ts"])],
        ["#2", fp(["src/hot.ts"])],
        ["#3", fp(["src/hot.ts"])],
      ]),
      inFlight: [
        inFlightPr("#10", ["src/hot.ts"]),
        inFlightPr("#11", ["src/hot.ts"]),
      ],
      model: model({ maxPerFile: 2 }),
    };
    expect(inFlightBucket("#2", footprints)).toBe("bound");
    expect(inFlightBucket("#3", footprints)).toBe("bound");
    const result = batchPickups(
      wanted.map((w) => pickupAction(w.key)),
      wanted,
      VALUES,
      root,
      undefined,
      { footprints },
    );
    expect(result.map((a) => [a.target, membersOfAction(a)])).toEqual([
      ["#1", null],
      ["#2", ["#2", "#3"]],
    ]);
  });

  it("prefers a sibling sharing a file over a higher-ranked disjoint sibling when budget binds", () => {
    const root = checkout();
    const values = { ...VALUES, work_batch: { max_items: 2 } };
    const wanted = [wantedItem("#1"), wantedItem("#2"), wantedItem("#3")];
    const footprints: BatchFootprintContext = {
      footprints: new Map([
        ["#1", fp(["src/billing.ts"])],
        ["#2", fp(["src/invoices.ts"])],
        ["#3", fp(["src/billing.ts"])],
      ]),
      inFlight: [],
      model: model(),
    };
    const result = batchPickups(
      wanted.map((w) => pickupAction(w.key)),
      wanted,
      values,
      root,
      undefined,
      { footprints },
    );
    expect(result.map((a) => [a.target, membersOfAction(a)])).toEqual([
      ["#1", ["#1", "#3"]],
      ["#2", null],
    ]);
  });

  it("reads the served epic before a non-epic direct parent", () => {
    const lead = wantedItem("#1", { epic: "E-1", parent: "SUB-9" });
    const sibling = wantedItem("#2", { epic: "E-1", parent: "SUB-8" });
    expect(epicOf(lead)).toBe("E-1");
    expect(epicOf(sibling)).toBe("E-1");
    expect(
      siblingAffinity(
        fp(["src/a/x.ts"]),
        epicOf(lead),
        fp(["src/b/y.ts"]),
        epicOf(sibling),
        model(),
      ),
    ).toBe(2);
    expect(epicOf(wantedItem("#3", { parent: "SUB-9" }))).toBe("SUB-9");
  });

  it("prefers directory locality and then same-epic affinity when no direct file matches", () => {
    const root = checkout();
    const values = { ...VALUES, work_batch: { max_items: 2 } };
    const wanted = [
      wantedItem("#1", { epic: "E-1" }),
      wantedItem("#2"),
      wantedItem("#3", { epic: "E-1" }),
      wantedItem("#4"),
    ];
    const footprints: BatchFootprintContext = {
      footprints: new Map([
        ["#1", fp(["src/billing/a.ts"])],
        ["#2", fp(["src/auth/b.ts"])],
        ["#3", fp(["src/other/c.ts"])],
        ["#4", fp(["src/billing/d.ts"])],
      ]),
      inFlight: [],
      model: model(),
    };
    // Directory locality (#4 in src/billing/) beats same-epic disjoint (#3) and unrelated (#2).
    const withDir = batchPickups(
      wanted.map((w) => pickupAction(w.key)),
      wanted,
      values,
      root,
      undefined,
      { footprints },
    );
    expect(withDir.map((a) => [a.target, membersOfAction(a)])).toEqual([
      ["#1", ["#1", "#4"]],
      ["#2", null],
      ["#3", null],
    ]);

    // Without footprints (or disjoint files), same-epic (#3) beats unrelated (#2).
    const epicOnly = batchPickups(
      wanted.slice(0, 3).map((w) => pickupAction(w.key)),
      wanted.slice(0, 3),
      values,
      root,
    );
    expect(epicOnly.map((a) => [a.target, membersOfAction(a)])).toEqual([
      ["#1", ["#1", "#3"]],
      ["#2", null],
    ]);
  });

  it("ignores configured ignored files for both in-flight isolation and sibling affinity", () => {
    const m = model({ ignore: ["bun.lock"] });
    const footprints: BatchFootprintContext = {
      footprints: new Map([
        ["#1", fp(["src/a/one.ts", "bun.lock"])],
        ["#2", fp(["src/b/two.ts", "bun.lock"])],
      ]),
      inFlight: [inFlightPr("#10", ["bun.lock"])],
      model: m,
    };
    expect(inFlightBucket("#1", footprints)).toBe("clean");
    expect(
      siblingAffinity(
        fp(["src/a/one.ts", "bun.lock"]),
        undefined,
        fp(["src/b/two.ts", "bun.lock"]),
        undefined,
        m,
      ),
    ).toBe(0);
  });

  it("still runs deferred batching when priorities ranking fails under a permissive start policy", () => {
    const repo = checkout(true);
    const home = scratch();
    mkdirSync(join(home, ".jig"), { recursive: true });
    // Point stateRoot at an existing regular file so stateDb throws and exercises rankingFailure.
    const badState = join(scratch(), "not-a-dir");
    writeFileSync(badState, "x");
    const wanted = [
      wantedItem("#1", { labels: ["core-goal"] }),
      wantedItem("#2", { labels: ["core-goal"] }),
    ];
    const r = report({
      path: repo,
      slug: SLUG,
      actions: wanted.map((w) => pickupAction(w.key)),
    });
    const prepared = preparePriorities(r, {
      slug: SLUG,
      path: repo,
      defaultBranch: "main",
      scope: SLUG,
      pickups: wanted,
      unplaced: [],
      trackerComplete: true,
      nowMs: NOW,
      env: { JIG_HOME: join(home, ".jig") },
      stateRoot: badState,
      enforce: true,
    });
    expect(prepared).not.toBeNull();
    if (!prepared) return;
    prepared.batch = (ordered, laneOf) =>
      batchPickups(ordered, wanted, VALUES, repo, undefined, {
        ...(laneOf === undefined ? {} : { groupKey: laneOf }),
      });
    rankPriorities([prepared], NOW, true, true);
    expect(r.priorities && "failed" in r.priorities).toBe(true);
    expect(r.actions.map((a) => [a.target, membersOfAction(a)])).toEqual([
      ["#1", ["#1", "#2"]],
    ]);
  });
});
