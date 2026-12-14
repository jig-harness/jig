/**
 * The Linear change probe on the Linear adapter's own requests, answered by
 * a fake Linear the test holds (its filters evaluated over the issues and
 * comments it keeps) and a clock it moves: a comment, an assignment and a
 * state change on a served item each wake every repository of the scope;
 * several changes between two probes are all found by the tick that
 * follows, whose changed-since mark the probe never moves; an unrelated
 * team's change wakes nothing; a rate-limited answer wakes nothing and
 * holds the scope until the reset; a run without `--apply` writes nothing;
 * a scope whose credential here is not the tick's is not asked. In the
 * budget: every request is the probe's, recorded under `probe` in the
 * ledger, and the probe share refuses one past it with nothing sent.
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failed, ok } from "../../shared/outcome.ts";
import {
  budgetGovernor,
  memoryBudgetStore,
  TrackerRateLimited,
} from "../../shared/outbound/budget.ts";
import {
  callerForChild,
  ledgerReport,
  withLedgerPath,
} from "../../shared/outbound/ledger.ts";
import {
  PROBE_CALLER,
  setProbeShare,
} from "../../shared/outbound/probe-share.ts";
import { closeDatabase } from "../../shared/records/db.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import { queueOperations } from "../../skills/do-item/scripts/lib/tracker/linear-queue.ts";
import {
  httpTransport,
  type LinearTransport,
} from "../../skills/do-item/scripts/lib/tracker/linear-transport.ts";
import type { StateNames } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { FIRST_WINDOW_MS } from "../lib/change-probe.ts";
import {
  type LinearProbeDeps,
  linearProbe,
  readLinearProbeState,
} from "../lib/change-probe-linear.ts";
import {
  ENTRY_TTL_MS,
  probeScopes,
  readLinearScopes,
  retireLinearScopes,
  type ScopeEntry,
  scopeId,
  writeLinearScopes,
} from "../lib/linear-scopes.ts";
import { LOAD_DEFAULTS } from "../lib/load-config.ts";
import type { MachineConfig } from "../lib/machine-config.ts";
import { probeIntervals } from "../lib/probe-floor.ts";
import { linearScopeCount } from "../lib/probe-intervals.ts";
import { probeMain } from "../probe-command.ts";
import { linearProbeJobSpec } from "../install.ts";
import { recordLinearScopes } from "../lib/tick-trackers.ts";
import type { ServedView } from "../lib/sources/served-reads.ts";
import type { Tracker } from "../../skills/do-item/scripts/lib/tracker/port.ts";

const T0 = parseMs("2026-11-30T10:00:00.000Z");
const WEB = "/home/person/dev/web";
const API = "/home/person/dev/api";
const DESIGN = "/home/person/dev/design";
const PERSON = "person@example.com";
const CREDENTIAL = "linear-credential-identity";

const directories: string[] = [];
const databases: string[] = [];
afterEach(() => {
  setProbeShare(null);
  setSystemTime();
  for (const path of databases.splice(0)) closeDatabase(path);
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "linear-probe-"));
  directories.push(dir);
  return dir;
}

interface Item {
  key: string;
  team: string;
  number: number;
  assignee: string | null;
  parent: string | null;
  /** When the issue itself last changed: a state, an assignment, a label. */
  updatedAt: number;
  /** When each of its comments last changed; a comment does not move `updatedAt` here. */
  comments: number[];
}

type Filter = Record<string, unknown>;

/** Whether `item` (or, for a comment, the comment at `at` on it) meets `filter`, as Linear reads the filters the adapter sends. */
function meets(
  filter: Filter,
  item: Item,
  items: readonly Item[],
  at: number,
): boolean {
  return Object.entries(filter).every(([field, value]) => {
    const v = value as Filter;
    switch (field) {
      case "and":
        return (value as Filter[]).every((f) => meets(f, item, items, at));
      case "or":
        return (value as Filter[]).some((f) => meets(f, item, items, at));
      case "updatedAt":
        return at > parseMs(v.gt as string);
      case "team":
        return item.team === ((v.key as Filter).eq as string);
      case "number":
        return (v.in as number[]).includes(item.number);
      case "assignee":
        return (v.or as Filter[]).some((clause) => {
          const [, test] = Object.entries(clause)[0] as [string, Filter];
          return (
            item.assignee !== null &&
            item.assignee.toLowerCase() ===
              (test.eqIgnoreCase as string).toLowerCase()
          );
        });
      case "parent": {
        const parent = items.find((i) => i.key === item.parent);
        return (
          parent !== undefined && meets(v, parent, items, parent.updatedAt)
        );
      }
      case "issue":
        return meets(v, item, items, item.updatedAt);
      default:
        throw new Error(`the fake does not read the filter field ${field}`);
    }
  });
}

/** A Linear workspace the test holds, answering the adapter's probe and change reads. */
function fakeLinear() {
  const world = {
    items: [] as Item[],
    calls: [] as { query: string; variables: Record<string, unknown> }[],
    limited: null as TrackerRateLimited | null,
    down: false,
  };
  const transport: LinearTransport = async (query, variables) => {
    world.calls.push({ query, variables });
    expect(callerForChild()).toBe(PROBE_CALLER);
    if (world.down)
      throw new Error("Linear API unreachable: connect ECONNRESET");
    if (world.limited !== null) throw world.limited;
    if (query.includes("TrackerChangeProbe")) {
      const issues = world.items
        .filter((i) =>
          meets(variables.issues as Filter, i, world.items, i.updatedAt),
        )
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 1);
      const comments = world.items
        .flatMap((i) => i.comments.map((at) => ({ i, at })))
        .filter((c) =>
          meets(variables.comments as Filter, c.i, world.items, c.at),
        )
        .sort((a, b) => b.at - a.at)
        .slice(0, 1);
      return {
        issues: {
          nodes: issues.map((i) => ({
            identifier: i.key,
            updatedAt: isoFromMs(i.updatedAt),
          })),
        },
        comments: {
          nodes: comments.map((c) => ({
            updatedAt: isoFromMs(c.at),
            issue: { identifier: c.i.key },
          })),
        },
      };
    }
    if (query.includes("TrackerChanges")) {
      const nodes = world.items
        .filter((i) =>
          meets(variables.filter as Filter, i, world.items, i.updatedAt),
        )
        .map((i) => ({ identifier: i.key, updatedAt: isoFromMs(i.updatedAt) }));
      return { issues: { pageInfo: { hasNextPage: false }, nodes } };
    }
    throw new Error(`the fake does not answer ${query}`);
  };
  return { world, transport };
}

const STATES = {
  triage: "Triage",
  backlog: "Backlog",
  todo: "Todo",
  in_progress: "In Progress",
  in_review: "In Review",
  done: "Done",
  canceled: "Canceled",
  pr_open: null,
  blocked: null,
  ops_pending: null,
  duplicate: null,
} as unknown as StateNames;

/** The Linear adapter's queue reads for `team`, over `transport`. */
function linearTracker(team: string, transport: LinearTransport) {
  return queueOperations({
    team,
    states: STATES,
    transport,
    pageAll: async () => [],
    extra: "",
    parsePool: () => {
      throw new Error("not read by the probe");
    },
    parseRelation: () => [],
    poolIssue: async () => null,
  });
}

function machine(linear: number | null = 60_000): MachineConfig {
  const repo = (path: string) => ({
    path,
    stages: ["pickup" as const],
    followupSince: null,
    owner: true,
  });
  return {
    path: "/home/person/.jig/dispatch.yaml",
    repositories: [repo(WEB), repo(API), repo(DESIGN)],
    accounts: [],
    intervalMs: 300_000,
    wallBackoffMs: 3_600_000,
    runtimeTimeoutMs: 60_000,
    unclaimedAfterMs: 900_000,
    workspaceTimeoutMs: 60_000,
    opensPerTick: 4,
    followupOpensPerTick: 2,
    followupConcurrency: 2,
    receiptsDays: 30,
    dashboardListen: null,
    dashboardRequireToken: true,
    dashboardAllowedHosts: [],
    dashboardFront: null,
    dashboardSocket: null,
    dashboardActs: null,
    sharedRecords: "forge",
    pickupClaims: [],
    send: true,
    changeProbe: true,
    probeIntervals: { forge: 60_000, linear, jira: 300_000 },
    serve: [{ name: "person", forge: ["person"], tracker: { linear: PERSON } }],
    load: LOAD_DEFAULTS,
  };
}

function entry(team: string, keys: string[] = [], at = T0): ScopeEntry {
  return {
    scope: scopeId({ instance: "", team, credential: CREDENTIAL }),
    team,
    instance: "",
    credential: CREDENTIAL,
    identities: [PERSON],
    keys,
    slug: `acme/${team.toLowerCase()}`,
    issueTracker: { adapter: "linear", team },
    at,
  };
}

/** A host whose tick recorded the ENG scope for `web` and `api` and the DES scope for `design`, on a fake Linear. */
function host() {
  const dir = tempDir();
  const clock = { at: T0 };
  const { world, transport } = fakeLinear();
  writeLinearScopes(
    [WEB, API, DESIGN],
    {
      [WEB]: entry("ENG", ["ENG-7"]),
      [API]: entry("ENG", ["ENG-8"]),
      [DESIGN]: entry("DES"),
    },
    dir,
  );
  const woken: { path: string; reason: string }[] = [];
  const credential = { value: CREDENTIAL };
  const deps: LinearProbeDeps = {
    clock: { now: () => clock.at },
    dir,
    open: async (e) =>
      ok({
        credential: credential.value,
        tracker: linearTracker(e.team, transport),
      }),
    wake: async (path, reason) => {
      woken.push({ path, reason });
      return ok("woken");
    },
  };
  return { dir, clock, world, deps, woken, credential };
}

const item = (over: Partial<Item> & Pick<Item, "key">): Item => {
  const [team, number] = over.key.split("-") as [string, string];
  return {
    team,
    number: Number(number),
    assignee: null,
    parent: null,
    updatedAt: T0 - 3_600_000,
    comments: [],
    ...over,
  };
};

const wokenPaths = (woken: { path: string }[]) =>
  [...new Set(woken.map((w) => w.path))].sort();

describe("the Linear change probe", () => {
  it("wakes every repository of the scope for a comment on a served item, and the same comment does not wake twice", async () => {
    const h = host();
    h.world.items.push(item({ key: "ENG-3", assignee: PERSON }));
    expect(
      (await linearProbe(machine(), true, h.deps)).scopes.map((s) => s.status),
    ).toEqual(["unchanged", "unchanged"]);
    h.clock.at += 60_000;
    h.world.items[0]?.comments.push(h.clock.at - 5_000);
    const report = await linearProbe(machine(), true, h.deps);
    const eng = report.scopes.find((s) => s.team === "ENG");
    expect(eng?.status).toBe("changed");
    expect(eng?.what?.[0]).toContain("a comment on ENG-3");
    expect(wokenPaths(h.woken)).toEqual([API, WEB].sort());
    expect(h.woken[0]?.reason).toContain("probe: linear ENG");
    h.clock.at += 60_000;
    h.woken.length = 0;
    await linearProbe(machine(), true, h.deps);
    expect(h.woken).toEqual([]);
  });

  it("wakes the scope for an assignment to a served person and for a state change on an item the reading names", async () => {
    const h = host();
    h.world.items.push(item({ key: "ENG-7" }), item({ key: "ENG-9" }));
    await linearProbe(machine(), true, h.deps);
    h.clock.at += 60_000;
    const assigned = h.world.items[1] as Item;
    assigned.assignee = PERSON;
    assigned.updatedAt = h.clock.at - 1_000;
    const eng = (await linearProbe(machine(), true, h.deps)).scopes.find(
      (s) => s.team === "ENG",
    );
    expect(eng?.what).toEqual([
      `ENG-9 updated ${isoFromMs(assigned.updatedAt)}`,
    ]);
    expect(wokenPaths(h.woken)).toEqual([API, WEB].sort());
    h.woken.length = 0;
    h.clock.at += 60_000;
    // ENG-7 is not assigned to anyone served; the tick's reading names it.
    (h.world.items[0] as Item).updatedAt = h.clock.at - 1_000;
    const report = await linearProbe(machine(), true, h.deps);
    expect(report.scopes.find((s) => s.team === "ENG")?.what?.[0]).toContain(
      "ENG-7 updated",
    );
    expect(wokenPaths(h.woken)).toEqual([API, WEB].sort());
  });

  it("finds a child of an item the reading names", async () => {
    const h = host();
    h.world.items.push(
      item({ key: "ENG-8" }),
      item({ key: "ENG-20", parent: "ENG-8" }),
    );
    await linearProbe(machine(), true, h.deps);
    h.clock.at += 60_000;
    (h.world.items[1] as Item).comments.push(h.clock.at - 1_000);
    await linearProbe(machine(), true, h.deps);
    expect(wokenPaths(h.woken)).toEqual([API, WEB].sort());
  });

  it("wakes nothing for a change in an unrelated team, even on an item assigned to a served person", async () => {
    const h = host();
    h.world.items.push(item({ key: "OPS-4", assignee: PERSON }));
    await linearProbe(machine(), true, h.deps);
    h.clock.at += 60_000;
    const ops = h.world.items[0] as Item;
    ops.updatedAt = h.clock.at - 1_000;
    ops.comments.push(h.clock.at - 1_000);
    const report = await linearProbe(machine(), true, h.deps);
    expect(report.scopes.map((s) => s.status)).toEqual([
      "unchanged",
      "unchanged",
    ]);
    expect(h.woken).toEqual([]);
  });

  it("finds every change between two probes in the tick that follows: the probe's one record never moves the tick's mark", async () => {
    const h = host();
    h.world.items.push(
      item({ key: "ENG-1", assignee: PERSON }),
      item({ key: "ENG-2", assignee: PERSON }),
      item({ key: "DES-5" }),
    );
    await linearProbe(machine(), true, h.deps);
    const tickMark = isoFromMs(h.clock.at);
    h.clock.at += 60_000;
    (h.world.items[0] as Item).updatedAt = h.clock.at - 30_000;
    (h.world.items[1] as Item).updatedAt = h.clock.at - 20_000;
    const des = h.world.items[2] as Item;
    des.assignee = PERSON;
    des.updatedAt = h.clock.at - 10_000;
    const report = await linearProbe(machine(), true, h.deps);
    // One record a selection: ENG-2, the latest, stands for both ENG changes.
    expect(report.scopes.find((s) => s.team === "ENG")?.what).toEqual([
      `ENG-2 updated ${isoFromMs(h.clock.at - 20_000)}`,
    ]);
    expect(wokenPaths(h.woken)).toEqual([API, DESIGN, WEB].sort());
    // The tick that follows reads from its own mark, which the probe never wrote.
    const { transport } = { transport: fakeTransportFor(h.world) };
    const eng = await linearTracker("ENG", transport).changedSince({
      since: tickMark,
      identity: PERSON,
      keys: ["ENG-7", "ENG-8"],
    });
    expect(eng.keys.sort()).toEqual(["ENG-1", "ENG-2"]);
    expect(eng.complete).toBe(true);
    const design = await linearTracker("DES", transport).changedSince({
      since: tickMark,
      identity: PERSON,
      keys: [],
    });
    expect(design.keys).toEqual(["DES-5"]);
    expect(existsSync(join(h.dir, "state.json"))).toBe(true);
  });

  it("holds a scope whose request a rate limit refused until the reset, waking nothing", async () => {
    const h = host();
    h.world.items.push(item({ key: "ENG-3", assignee: PERSON }));
    await linearProbe(machine(), true, h.deps);
    h.clock.at += 60_000;
    (h.world.items[0] as Item).updatedAt = h.clock.at - 1_000;
    const reset = h.clock.at + 30 * 60_000;
    h.world.limited = new TrackerRateLimited(
      "linear",
      reset,
      "Linear refused the request (HTTP 429, RATELIMITED)",
    );
    const refused = await linearProbe(machine(), true, h.deps);
    expect(refused.scopes.map((s) => s.status)).toEqual(["refused", "refused"]);
    expect(refused.scopes[0]?.until).toBe(isoFromMs(reset));
    expect(h.woken).toEqual([]);
    const asked = h.world.calls.length;
    h.world.limited = null;
    h.clock.at += 60_000;
    const held = await linearProbe(machine(), true, h.deps);
    expect(held.scopes.map((s) => s.status)).toEqual(["held", "held"]);
    expect(held.calls).toBe(0);
    expect(h.world.calls.length).toBe(asked);
    expect(h.woken).toEqual([]);
    h.clock.at = reset + 1;
    const after = await linearProbe(machine(), true, h.deps);
    expect(after.scopes.find((s) => s.team === "ENG")?.status).toBe("changed");
    expect(wokenPaths(h.woken)).toEqual([API, WEB].sort());
  });

  it("says a scope got no answer, wakes nothing, keeps its marks and exits 1", async () => {
    const h = host();
    h.world.items.push(item({ key: "ENG-3", assignee: PERSON }));
    await linearProbe(machine(), true, h.deps);
    const before = readLinearProbeState(h.dir);
    h.clock.at += 60_000;
    (h.world.items[0] as Item).updatedAt = h.clock.at - 1_000;
    h.world.down = true;
    const code = await probeMain(
      { apply: true, json: true, service: "linear" },
      machine(),
      {},
      h.deps,
    );
    expect(code).toBe(1);
    expect(h.woken).toEqual([]);
    const after = readLinearProbeState(h.dir);
    expect(after.ok ? after.value?.scopes : undefined).toEqual(
      before.ok ? before.value?.scopes : undefined,
    );
    h.world.down = false;
    h.clock.at += 60_000;
    await linearProbe(machine(), true, h.deps);
    expect(wokenPaths(h.woken)).toEqual([API, WEB].sort());
  });

  it("finds again, at the next probe, a change whose wake did not record, a scope's first probe included", async () => {
    const h = host();
    h.world.items.push(
      item({ key: "ENG-3", assignee: PERSON, updatedAt: T0 - 30_000 }),
    );
    const wake = h.deps.wake;
    const failing: LinearProbeDeps = {
      ...h.deps,
      wake: async () => failed("failed", "the woken tick did not start"),
    };
    const first = await linearProbe(machine(), true, failing);
    expect(first.unkept).toBe("a wake did not record");
    h.clock.at += 60_000;
    const again = await linearProbe(machine(), true, { ...h.deps, wake });
    expect(again.scopes.find((s) => s.team === "ENG")?.status).toBe("changed");
    expect(wokenPaths(h.woken)).toEqual([API, WEB].sort());
  });

  it("does not ask a scope whose credential here is not the one the tick read it with", async () => {
    const h = host();
    h.credential.value = "another-credential";
    const report = await linearProbe(machine(), true, h.deps);
    expect(report.scopes.map((s) => s.status)).toEqual([
      "unresolved",
      "unresolved",
    ]);
    expect(report.scopes[0]?.reason).toContain("credential");
    expect(h.world.calls).toEqual([]);
  });

  it("without --apply asks and says what it would wake, and writes and wakes nothing", async () => {
    const h = host();
    h.world.items.push(
      item({ key: "ENG-3", assignee: PERSON, updatedAt: T0 - 1_000 }),
    );
    const report = await linearProbe(machine(), false, h.deps);
    expect(report.scopes.find((s) => s.team === "ENG")?.status).toBe("changed");
    expect(report.calls).toBe(2);
    expect(h.woken).toEqual([]);
    expect(existsSync(join(h.dir, "state.json"))).toBe(false);
  });

  it("starts a scope's first marks a minute back, and does nothing when change_probe.linear is off", async () => {
    const h = host();
    await linearProbe(machine(), true, h.deps);
    const since = h.world.calls[0]?.variables.issues as Filter;
    expect(JSON.stringify(since)).toContain(isoFromMs(T0 - FIRST_WINDOW_MS));
    const off = await linearProbe(machine(null), true, h.deps);
    expect(off.status).toBe("off");
  });

  it("records every request under the probe in the ledger, and the probe share refuses one past it with nothing sent", async () => {
    setSystemTime(T0);
    const h = host();
    const ledger = join(tempDir(), "budget.sqlite");
    databases.push(ledger);
    let sent = 0;
    const fetchImpl = (async () => {
      sent += 1;
      return new Response(
        JSON.stringify({
          data: { issues: { nodes: [] }, comments: { nodes: [] } },
        }),
        { status: 200, headers: { "x-complexity": "4" } },
      );
    }) as unknown as typeof fetch;
    const transport = httpTransport(
      "lin_api_probe",
      fetchImpl,
      budgetGovernor(memoryBudgetStore()),
    );
    const deps: LinearProbeDeps = {
      ...h.deps,
      open: async (e) =>
        ok({
          credential: CREDENTIAL,
          tracker: linearTracker(e.team, transport),
        }),
    };
    // Room for one request an hour: 2,500 × 0.0004.
    setProbeShare(0.0004);
    const first = await withLedgerPath(ledger, () =>
      linearProbe(machine(), true, deps),
    );
    expect(first.scopes.map((s) => s.status)).toEqual(["unchanged", "refused"]);
    expect(first.scopes[1]?.reason).toContain("change probes' share");
    expect(first.scopes[1]?.until).toBe("2026-11-30T11:00:00.000Z");
    expect(sent).toBe(1);
    const rows = ledgerReport({
      path: ledger,
      since: T0 - 60_000,
      until: T0 + 60_000,
    }).rows;
    const probes = rows.filter((r) => r.caller === PROBE_CALLER);
    expect(probes.map((r) => [r.operation, r.requests, r.cost])).toEqual([
      ["TrackerChangeProbe", 1, 4],
    ]);
  });
});

/** The fake's transport again, for the tick's own read after the probe (the tick is not a probe). */
function fakeTransportFor(world: { items: Item[] }): LinearTransport {
  return async (_query, variables) => ({
    issues: {
      pageInfo: { hasNextPage: false },
      nodes: world.items
        .filter((i) =>
          meets(variables.filter as Filter, i, world.items, i.updatedAt),
        )
        .map((i) => ({ identifier: i.key, updatedAt: isoFromMs(i.updatedAt) })),
    },
  });
}

describe("the Linear scope register", () => {
  it("replaces only the opened repositories' entries, and probes a scope's live entries for the dispatched repositories together", () => {
    const dir = tempDir();
    writeLinearScopes(
      [WEB, API],
      { [WEB]: entry("ENG", ["ENG-1"]), [API]: entry("ENG", ["ENG-2"]) },
      dir,
    );
    writeLinearScopes(
      [DESIGN],
      { [DESIGN]: entry("DES", [], T0 - ENTRY_TTL_MS - 1) },
      dir,
    );
    const register = readLinearScopes(dir);
    expect(register.ok).toBe(true);
    if (!register.ok) return;
    expect(Object.keys(register.value.repositories).sort()).toEqual(
      [API, DESIGN, WEB].sort(),
    );
    const scopes = probeScopes(register.value, [WEB, API, DESIGN], T0);
    expect(scopes.map((s) => [s.team, s.paths, s.keys])).toEqual([
      ["ENG", [API, WEB], ["ENG-1", "ENG-2"]],
    ]);
    expect(probeScopes(register.value, [WEB], T0)[0]?.paths).toEqual([WEB]);
    writeLinearScopes([WEB], {}, dir);
    const after = readLinearScopes(dir);
    expect(after.ok && Object.keys(after.value.repositories).sort()).toEqual(
      [API, DESIGN].sort(),
    );
  });

  it("is written by an applying tick from the scopes it read, never for a credential no other process can identify", () => {
    const dir = tempDir();
    const tracker = (adapter: string, persistent = true) =>
      ({
        adapter,
        team: "ENG",
        instance: undefined,
        dispatchSource: { persistent },
      }) as unknown as Tracker;
    const web = tracker("linear");
    const api = tracker("linear", false);
    const other = tracker("github");
    const view = {
      open: () => [
        {
          issue: { identifier: "ENG-1" },
          relations: [{ issue: "ENG-2" }],
          parent: { issue: { identifier: "ENG-3" } },
        },
      ],
      progress: () => [{ identifier: "ENG-4" }],
    } as unknown as ServedView;
    const opened = (path: string) =>
      ({
        repo: { path, slug: `acme/${path.split("/").at(-1)}` },
        values: { issue_tracker: { adapter: "linear", team: "ENG" } },
      }) as unknown as Parameters<typeof recordLinearScopes>[0][number];
    recordLinearScopes(
      [opened(WEB), opened(API), opened(DESIGN)],
      {
        needs: [{ tracker: web }, { tracker: api }, { tracker: other }],
        readings: [
          { status: "fulfilled", value: view },
          { status: "fulfilled", value: view },
          { status: "fulfilled", value: view },
        ],
        origins: new Map([
          [web, opened(WEB)],
          [api, opened(API)],
          [other, opened(DESIGN)],
        ]),
        credentials: new Map([
          [web, CREDENTIAL],
          [api, "cli-session"],
          [other, "gh"],
        ]),
        identities: new Map([[web, [PERSON]]]),
        nowMs: T0,
      },
      dir,
    );
    const register = readLinearScopes(dir);
    expect(register.ok && Object.keys(register.value.repositories)).toEqual([
      WEB,
    ]);
    const written = register.ok ? register.value.repositories[WEB] : undefined;
    expect(written?.keys.sort()).toEqual(["ENG-1", "ENG-2", "ENG-3", "ENG-4"]);
    expect(written?.identities).toEqual([PERSON]);
    expect(written?.credential).toBe(CREDENTIAL);
    expect(written?.scope).toBe(
      scopeId({ instance: "", team: "ENG", credential: CREDENTIAL }),
    );
    // A later tick whose reading of the repository failed keeps its entry.
    recordLinearScopes(
      [opened(WEB)],
      {
        needs: [{ tracker: web }],
        readings: [{ status: "rejected", reason: new Error("no answer") }],
        origins: new Map([[web, opened(WEB)]]),
        credentials: new Map([[web, CREDENTIAL]]),
        identities: new Map([[web, [PERSON]]]),
        nowMs: T0 + 60_000,
      },
      dir,
    );
    const kept = readLinearScopes(dir);
    expect(kept.ok ? kept.value.repositories[WEB]?.at : null).toBe(T0);
  });

  it("names a recorded scope that does not read, and probes the others", async () => {
    const h = host();
    writeFileSync(join(h.dir, "scopes", "0000000000000000.json"), "{not json");
    const report = await linearProbe(machine(), false, h.deps);
    expect(report.dropped).toEqual(["0000000000000000.json"]);
    expect(report.scopes).toHaveLength(2);
  });

  it("retires stale entries and entries for repositories no longer dispatched", () => {
    const dir = tempDir();
    writeLinearScopes(
      [WEB, API, DESIGN],
      {
        [WEB]: entry("ENG"),
        [API]: entry("ENG", [], T0 - ENTRY_TTL_MS - 1),
        [DESIGN]: entry("DES"),
      },
      dir,
    );
    expect(retireLinearScopes([WEB], T0, dir)).toEqual(
      ok([API, DESIGN].sort()),
    );
    const register = readLinearScopes(dir);
    expect(register.ok && Object.keys(register.value.repositories)).toEqual([
      WEB,
    ]);
  });
});

describe("the Linear probe's interval and job", () => {
  it("floors its interval by the scopes it asks: thirty on one allowance install at 432 seconds, ten minutes on cron", () => {
    const linear = (scheduler: "cron" | "systemd") =>
      probeIntervals(machine(), scheduler, null, 30).find(
        (p) => p.service === "linear",
      );
    expect(Math.round(linear("systemd")?.floorSeconds ?? 0)).toBe(432);
    expect(linear("systemd")?.minutes).toBe(8);
    expect(linear("cron")?.minutes).toBe(10);
    expect(linear("cron")?.raised).toBe(true);
    expect(
      probeIntervals(machine(), "systemd", null, 1).find(
        (p) => p.service === "linear",
      )?.minutes,
    ).toBe(1);
    expect(
      probeIntervals(machine(), "systemd", null, null).some(
        (p) => p.service === "linear",
      ),
    ).toBe(false);
  });

  it("runs where the machine file serves a Linear person or the tick recorded a Linear scope, and not when it is off", () => {
    const dir = tempDir();
    expect(linearScopeCount(machine(), dir, T0)).toBe(0);
    expect(linearScopeCount({ ...machine(), serve: [] }, dir, T0)).toBeNull();
    writeLinearScopes([WEB], { [WEB]: entry("ENG") }, dir);
    expect(linearScopeCount({ ...machine(), serve: [] }, dir, T0)).toBe(1);
    expect(linearScopeCount(machine(null), dir, T0)).toBeNull();
  });

  it("is its own instance of the probe job, at its own interval", () => {
    const job = linearProbeJobSpec(null, {}, {}, 3);
    expect(job.name).toBe("jig-dispatch-probe-linear");
    expect(job.args).toEqual([
      "dispatch",
      "probe",
      "--service",
      "linear",
      "--apply",
    ]);
    expect(job.schedule).toEqual({ everyMinutes: 3 });
    expect(job.stateRoot.endsWith(join("probe", "linear"))).toBe(true);
  });
});
