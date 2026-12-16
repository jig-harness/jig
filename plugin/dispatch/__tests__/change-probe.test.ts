/**
 * The change probe on a forge the test holds and a clock it moves: a new
 * review comment, a merge or a check that ends on a dispatched pull request
 * wakes that repository's tick at the next probe, a minute later at most; a
 * minute with no change wakes nothing; a change the forge's search reports
 * late is still found; a forge that does not read wakes nothing and keeps
 * what the last probe saw; a run without `--apply` and a machine file with
 * the probe off write and wake nothing. In the budget: every request is the
 * probe's; a request refused for a rate limit skips the run, waking nothing
 * and saying why; an applying probe keeps to the floor its last run's cost
 * puts under its interval.
 */
import { setFallbackCounts } from "../../shared/outbound/fallback-share.ts";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeIdentity, lockIdentity } from "../../shared/liveness.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  failedBy,
  type OutboundFailure,
} from "../../shared/outbound/failure.ts";
import { callerForChild } from "../../shared/outbound/ledger.ts";
import { PROBE_CALLER } from "../../shared/outbound/probe-share.ts";
import {
  FIRST_WINDOW_MS,
  FLOOR_SLACK,
  PROBE_OVERLAP_MS,
  type ProbeForge,
  type ProbeRead,
  probe,
  readProbeState,
  searchTime,
} from "../lib/change-probe.ts";
import { localJobSpec, probeJobSpec } from "../install.ts";
import type { HubProbeDeps } from "../lib/hub-probe.ts";
import {
  readLinearScopes,
  writeLinearScopes,
  type ScopeEntry,
} from "../lib/linear-scopes.ts";
import { probeMain } from "../probe-command.ts";
import { LOAD_DEFAULTS } from "../lib/load-config.ts";
import {
  type MachineConfig,
  readMachineConfig,
} from "../lib/machine-config.ts";

const T0 = Date.parse("2026-11-07T10:00:00.000Z");
const WEB = "/home/person/dev/web";
const API = "/home/person/dev/api";
const IDLE = "/home/person/dev/idle";
const SLUGS: Record<string, string> = {
  [WEB]: "acme/web",
  [API]: "acme/api",
  [IDLE]: "acme/idle",
};

interface FakePr {
  slug: string;
  number: number;
  updatedAt: number;
  head: string;
  checks: string;
  /** The digest of each check; the aggregate `checks` can stay while it moves. */
  detail?: string;
  open: boolean;
  /** The forge's search reports the pull request only from this time on: its index is late. */
  indexedAt?: number;
}

/** A forge holding `prs`, searched at the clock's time, that fails while `down` is set. */
function fakeForge(clock: { at: number }) {
  const state = {
    prs: [] as FakePr[],
    down: false,
    /** A rate-limited refusal the forge's client answers each request with, while set. */
    limited: null as OutboundFailure | null,
    /** What each search costs in points. */
    cost: 1,
    searches: [] as { slugs: string[]; since: string }[],
    /** The caller each request was made as. */
    callers: [] as string[],
  };
  const forge: ProbeForge = {
    slug: async (path) => {
      state.callers.push(callerForChild());
      return SLUGS[path] === undefined
        ? failed("unreadable", `${path} has no remote`)
        : ok(SLUGS[path] as string);
    },
    search: async (slugs, since): Promise<Outcome<ProbeRead, "unreadable">> => {
      state.searches.push({ slugs: [...slugs], since });
      state.callers.push(callerForChild());
      if (state.limited !== null)
        return failedBy("unreadable", state.limited, state.limited.reason);
      if (state.down)
        return failed("unreadable", "gh api graphql exited 1: HTTP 502");
      const visible = state.prs.filter(
        (pr) =>
          slugs.includes(pr.slug) && (pr.indexedAt ?? pr.updatedAt) <= clock.at,
      );
      return ok({
        changed: visible
          .filter((pr) => pr.updatedAt >= Date.parse(since))
          .map((pr) => ({
            slug: pr.slug,
            number: pr.number,
            updatedAt: new Date(pr.updatedAt).toISOString(),
          })),
        open: visible
          .filter((pr) => pr.open)
          .map((pr) => ({
            slug: pr.slug,
            number: pr.number,
            head: pr.head,
            checks: pr.checks,
            detail: pr.detail ?? "-",
          })),
        unseen: [],
        calls: 1,
        cost: state.cost,
        remaining: 4999,
      });
    },
  };
  return { forge, state };
}

function machine(changeProbe = true): MachineConfig {
  const repo = (
    path: string,
    stages: MachineConfig["repositories"][number]["stages"],
  ) => ({
    path,
    stages,
    followupSince: null,
    owner: true,
  });
  return {
    path: "/home/person/.jig/dispatch.yaml",
    repositories: [
      repo(WEB, ["rearm"]),
      repo(API, ["rearm", "notify"]),
      repo(IDLE, []),
    ],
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
    send: true,
    changeProbe,
    load: LOAD_DEFAULTS,
  };
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** A probe world: the forge, the clock, the wakes made and the state directory. */
function world() {
  const dir = mkdtempSync(join(tmpdir(), "change-probe-"));
  dirs.push(dir);
  const clock = { at: T0, now: () => clock.at };
  const { forge, state } = fakeForge(clock);
  const wakes: { path: string; reason: string }[] = [];
  const run = (apply = true, config = machine()) =>
    probe(config, apply, {
      clock,
      forge,
      dir,
      wake: async (path, reason) => {
        wakes.push({ path, reason });
        return ok("woken");
      },
    });
  return { dir, clock, forge: state, probeForge: forge, wakes, run };
}

/** An open pull request on `slug`, updated `ago` ms before the clock. */
function pr(
  slug: string,
  number: number,
  updatedAt: number,
  fields: Partial<FakePr> = {},
): FakePr {
  return {
    slug,
    number,
    updatedAt,
    head: "a".repeat(40),
    checks: "SUCCESS",
    open: true,
    ...fields,
  };
}

function hubWorld(w = world()) {
  const config = {
    ...machine(),
    hub: { url: "https://hub.example", fingerprint: "test" },
  };
  const entry: ScopeEntry = {
    scope: "engineering",
    team: "ENG",
    instance: "",
    credential: "local-key",
    identities: [],
    keys: [],
    slug: "acme/api",
    issueTracker: { adapter: "linear", team: "ENG" },
    at: T0,
  };
  const linearDir = join(w.dir, "linear");
  expect(writeLinearScopes([API], { [API]: entry }, linearDir).ok).toBe(true);
  const seen: [string | null, number][] = [];
  const wakes: [string, string][] = [];
  const hub: {
    read: (cursor: string | null, holdMs: number) => Promise<Outcome<unknown>>;
    wait: () => Promise<Outcome<string>>;
  } = {
    wait: async () => ok("woken"),
    read: async () =>
      ok({
        cursor: "next",
        changes: [
          { kind: "pull", repository: "Acme/WEB" },
          { kind: "issue", repository: "acme/web" },
          { kind: "pull", repository: "acme/foreign" },
          { kind: "linear", queue: "ENG" },
        ],
      }),
  };
  const deps: Partial<HubProbeDeps> = {
    dir: join(w.dir, "hub"),
    clock: w.clock,
    open: () =>
      ok({
        host: "test-host",
        read: (cursor, holdMs) => {
          seen.push([cursor, holdMs]);
          return hub.read(cursor, holdMs);
        },
      }),
    linearScopes: () => readLinearScopes(linearDir),
    slug: (path) => ok(SLUGS[path] ?? null),
    requestWake: (path, _reason, by) => {
      wakes.push([path, by]);
      return ok(() => hub.wait());
    },
  };
  const tracker = { opened: [] as string[] };
  const run = (options: Partial<Parameters<typeof probeMain>[0]> = {}) =>
    probeMain(
      { apply: true, json: true, ...options },
      config,
      {
        clock: w.clock,
        forge: w.probeForge,
        dir: w.dir,
        wake: async () => ok("woken"),
      },
      {
        dir: linearDir,
        clock: w.clock,
        open: async ({ team }) => {
          tracker.opened.push(team);
          return failed("unreadable", "fake tracker stopped");
        },
      },
      deps,
    );
  return { w, config, hub, tracker, seen, wakes, run };
}

describe("the change probe", () => {
  it("wakes a repository within a minute of a new review comment on one of its pull requests", async () => {
    const w = world();
    w.forge.prs = [
      pr("acme/web", 12, T0 - 3_600_000),
      pr("acme/api", 7, T0 - 3_600_000),
    ];
    const first = await w.run();
    expect(first.ok).toBe(true);
    expect(w.wakes).toEqual([]);
    // A person comments on acme/web#12 twenty seconds after that probe.
    w.clock.at = T0 + 20_000;
    (w.forge.prs[0] as FakePr).updatedAt = w.clock.at;
    w.clock.at = T0 + 60_000;
    const next = await w.run();
    expect(next.ok && next.value.changes.map((c) => c.slug)).toEqual([
      "acme/web",
    ]);
    expect(w.wakes).toEqual([
      {
        path: WEB,
        reason: `probe: acme/web #12 updated ${new Date(T0 + 20_000).toISOString()}`,
      },
    ]);
  });

  it("starts no tick in a minute with no change, and keeps reading", async () => {
    const w = world();
    w.forge.prs = [
      pr("acme/web", 12, T0 - 30_000),
      pr("acme/api", 7, T0 - 3_600_000),
    ];
    // The first probe reads the last minute: acme/web#12 changed in it.
    await w.run();
    expect(w.wakes.map((x) => x.path)).toEqual([WEB]);
    for (let minute = 1; minute <= 3; minute++) {
      w.clock.at = T0 + minute * 60_000;
      const r = await w.run();
      expect(r.ok && r.value.changes).toEqual([]);
    }
    expect(w.wakes.map((x) => x.path)).toEqual([WEB]);
    expect(w.forge.searches).toHaveLength(4);
  });

  it("reads only the repositories with a stage, in one search", async () => {
    const w = world();
    await w.run();
    expect(w.forge.searches).toEqual([
      {
        slugs: ["acme/web", "acme/api"],
        since: searchTime(T0 - FIRST_WINDOW_MS),
      },
    ]);
    w.clock.at = T0 + 60_000;
    await w.run();
    expect(w.forge.searches[1]?.since).toBe(searchTime(T0 - PROBE_OVERLAP_MS));
  });

  it("wakes a repository whose pull request merged", async () => {
    const w = world();
    w.forge.prs = [pr("acme/api", 7, T0 - 3_600_000)];
    await w.run();
    w.clock.at = T0 + 60_000;
    w.forge.prs = [pr("acme/api", 7, T0 + 50_000, { open: false })];
    const r = await w.run();
    expect(r.ok && r.value.changes).toEqual([
      {
        slug: "acme/api",
        paths: [API],
        what: [`#7 updated ${new Date(T0 + 50_000).toISOString()}`],
        woke: { [API]: "woken" },
      },
    ]);
  });

  it("wakes a repository whose checks ended, though the pull request's update time did not move", async () => {
    const w = world();
    w.forge.prs = [pr("acme/web", 12, T0 - 3_600_000, { checks: "PENDING" })];
    await w.run();
    w.clock.at = T0 + 60_000;
    (w.forge.prs[0] as FakePr).checks = "FAILURE";
    await w.run();
    expect(w.wakes).toEqual([
      { path: WEB, reason: "probe: acme/web #12 checks FAILURE" },
    ]);
  });

  it("finds a change the forge's search reports late, and counts no change twice", async () => {
    const w = world();
    w.forge.prs = [pr("acme/web", 12, T0 - 3_600_000)];
    await w.run();
    // Updated at +30s, but the search reports it only from +90s on.
    (w.forge.prs[0] as FakePr).updatedAt = T0 + 30_000;
    (w.forge.prs[0] as FakePr).indexedAt = T0 + 90_000;
    w.clock.at = T0 + 60_000;
    await w.run();
    expect(w.wakes).toEqual([]);
    w.clock.at = T0 + 120_000;
    await w.run();
    expect(w.wakes.map((x) => x.path)).toEqual([WEB]);
    w.clock.at = T0 + 180_000;
    await w.run();
    expect(w.wakes).toHaveLength(1);
  });

  it("wakes nothing and keeps what it saw when the forge does not read", async () => {
    const w = world();
    w.forge.prs = [pr("acme/web", 12, T0 - 3_600_000)];
    await w.run();
    const kept = readProbeState(w.dir);
    w.forge.down = true;
    (w.forge.prs[0] as FakePr).updatedAt = T0 + 30_000;
    w.clock.at = T0 + 60_000;
    const r = await w.run();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.failure.reason).toContain("HTTP 502");
    expect(w.wakes).toEqual([]);
    expect(readProbeState(w.dir)).toEqual(kept);
    // Once the forge reads again, the change is found.
    w.forge.down = false;
    w.clock.at = T0 + 120_000;
    await w.run();
    expect(w.wakes.map((x) => x.path)).toEqual([WEB]);
  });

  it("only says what it would wake without --apply, and writes nothing", async () => {
    const w = world();
    w.forge.prs = [pr("acme/web", 12, T0 - 10_000)];
    const r = await w.run(false);
    expect(
      r.ok && r.value.changes.map((c) => [c.slug, c.paths, c.woke]),
    ).toEqual([["acme/web", [WEB], undefined]]);
    expect(w.wakes).toEqual([]);
    expect(existsSync(join(w.dir, "state.json"))).toBe(false);
  });

  it("reads and wakes nothing when the machine file turns it off", async () => {
    const w = world();
    w.forge.prs = [pr("acme/web", 12, T0 - 10_000)];
    const r = await w.run(true, machine(false));
    expect(r.ok && r.value.status).toBe("off");
    expect(w.forge.searches).toEqual([]);
    expect(w.wakes).toEqual([]);
  });

  it("says which checkouts' repositories did not read, and probes the rest", async () => {
    const w = world();
    const config = machine();
    config.repositories.push({
      path: "/home/person/dev/local",
      stages: ["rearm"],
      followupSince: null,
      owner: true,
    });
    const r = await w.run(true, config);
    expect(r.ok && r.value.unresolved).toEqual([
      {
        path: "/home/person/dev/local",
        reason: "/home/person/dev/local has no remote",
      },
    ]);
    expect(w.forge.searches[0]?.slugs).toEqual(["acme/web", "acme/api"]);
  });

  it("starts over from a state file that does not read", async () => {
    const w = world();
    writeFileSync(join(w.dir, "state.json"), "{not json");
    w.forge.prs = [pr("acme/web", 12, T0 - 10_000)];
    const r = await w.run();
    expect(r.ok && r.value.restarted).toContain("is not JSON");
    expect(w.wakes.map((x) => x.path)).toEqual([WEB]);
    expect(readProbeState(w.dir).ok).toBe(true);
  });

  it("keeps no state when a wake fails, so the next probe wakes it again", async () => {
    const w = world();
    w.forge.prs = [pr("acme/web", 12, T0 - 10_000)];
    const failing = await probe(machine(), true, {
      clock: w.clock,
      forge: w.probeForge,
      dir: w.dir,
      wake: async () => failed("failed", "the wake did not record: EACCES"),
    });
    expect(failing.ok && failing.value.unkept).toBe("a wake did not record");
    expect(existsSync(join(w.dir, "state.json"))).toBe(false);
  });
  it("wakes when one of several checks ends while the aggregate state stays", async () => {
    const w = world();
    w.forge.prs = [
      pr("acme/web", 12, T0 - 3_600_000, { checks: "PENDING", detail: "aaa" }),
    ];
    await w.run();
    w.clock.at = T0 + 60_000;
    (w.forge.prs[0] as FakePr).detail = "bbb";
    await w.run();
    expect(w.wakes).toEqual([
      {
        path: WEB,
        reason: "probe: acme/web #12 checks PENDING (a check moved)",
      },
    ]);
  });

  it("starts over from a state whose times a date cannot hold", async () => {
    const w = world();
    writeFileSync(
      join(w.dir, "state.json"),
      '{"v":1,"probedAt":1e309,"updated":{},"checks":{},"slugs":{}}',
    );
    expect(readProbeState(w.dir).ok).toBe(false);
    writeFileSync(
      join(w.dir, "state.json"),
      '{"v":1,"probedAt":9e15,"updated":{},"checks":{},"slugs":{}}',
    );
    expect(readProbeState(w.dir).ok).toBe(false);
    w.forge.prs = [pr("acme/web", 12, T0 - 10_000)];
    const r = await w.run();
    expect(r.ok && r.value.restarted).toContain("is not a probe's state");
  });

  it("does nothing while another applying probe holds the lock, and releases it after", async () => {
    const w = world();
    w.forge.prs = [pr("acme/web", 12, T0 - 10_000)];
    mkdirSync(join(w.dir, "lock"), { recursive: true });
    writeFileSync(
      join(w.dir, "lock", "waiter"),
      encodeIdentity(lockIdentity()),
    );
    const busy = await w.run();
    expect(busy.ok && busy.value.status).toBe("busy");
    expect(w.wakes).toEqual([]);
    expect(w.forge.searches).toEqual([]);
    rmSync(join(w.dir, "lock"), { recursive: true });
    await w.run();
    expect(w.wakes.length).toBe(1);
    expect(existsSync(join(w.dir, "lock", "waiter"))).toBe(false);
  });

  it("wakes the changed repositories together, not one after another", async () => {
    const w = world();
    w.forge.prs = [
      pr("acme/web", 12, T0 - 10_000),
      pr("acme/api", 3, T0 - 10_000),
    ];
    let live = 0;
    let peak = 0;
    await probe(machine(), true, {
      clock: w.clock,
      forge: w.probeForge,
      dir: w.dir,
      wake: async () => {
        peak = Math.max(peak, ++live);
        await new Promise((r) => setTimeout(r, 20));
        live--;
        return ok("woken");
      },
    });
    expect(peak).toBe(2);
  });
});

describe("the machine file's change_probe switch", () => {
  it("is on unless the file says change_probe: false, and refuses anything but true, false or a map", () => {
    const dir = mkdtempSync(join(tmpdir(), "change-probe-config-"));
    dirs.push(dir);
    const read = (body: string) => {
      const file = join(dir, "dispatch.yaml");
      writeFileSync(file, body);
      const machine = readMachineConfig(file);
      return machine.ok ? machine.value?.changeProbe : machine.failure;
    };
    expect(read("repositories: []\n")).toBe(true);
    expect(read("change_probe: false\n")).toBe(false);
    expect(read("change_probe: sometimes\n")).toEqual({
      code: "invalid",
      reason: expect.stringContaining(
        "change_probe must be true, false or a map of service to interval",
      ),
    });
  });
});

describe("the change probe in the budget", () => {
  it("makes every request as the probe, and keeps what its run cost", async () => {
    const w = world();
    w.forge.cost = 3;
    await w.run();
    expect(new Set(w.forge.callers)).toEqual(new Set([PROBE_CALLER]));
    const kept = readProbeState(w.dir);
    expect(kept.ok && kept.value?.spend).toEqual({ points: 3, requests: 0 });
  });

  it("skips a run whose request is refused for a rate limit: nothing woken, the state kept, and why said", async () => {
    const w = world();
    w.forge.prs = [pr("acme/web", 12, T0 - 3_600_000)];
    await w.run();
    const before = readProbeState(w.dir);
    w.clock.at = T0 + 60_000;
    (w.forge.prs[0] as FakePr).updatedAt = T0 + 30_000;
    const until = Date.parse("2026-11-07T11:00:00.000Z");
    w.forge.limited = {
      code: "rate-limited",
      reason:
        "the change probes' share of GitHub's GraphQL points is spent; nothing was sent",
      until,
      quota: { system: "GitHub", share: true },
    };
    const refused = await w.run();
    expect(refused.ok && refused.value.status).toBe("refused");
    expect(refused.ok && refused.value.refused).toEqual({
      reason:
        "the change probes' share of GitHub's GraphQL points is spent; nothing was sent",
      until: "2026-11-07T11:00:00.000Z",
    });
    expect(w.wakes).toEqual([]);
    expect(readProbeState(w.dir)).toEqual(before);
    // Once the share has room, the next probe finds the change the refused one did not.
    w.forge.limited = null;
    w.clock.at = T0 + 120_000;
    const next = await w.run();
    expect(next.ok && next.value.changes.map((c) => c.slug)).toEqual([
      "acme/web",
    ]);
  });

  it("prints why a refused run woke nothing, and exits 0: the budget worked as meant", async () => {
    const w = world();
    w.forge.limited = {
      code: "rate-limited",
      reason: "the change probes' share of GitHub's GraphQL points is spent",
      until: T0 + 3_600_000,
    };
    const printed: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: string) => {
      printed.push(line);
    });
    try {
      const exit = await probeMain({ apply: true, json: false }, machine(), {
        clock: w.clock,
        forge: w.probeForge,
        dir: w.dir,
        wake: async () => ok("woken"),
      });
      expect(exit).toBe(0);
    } finally {
      log.mockRestore();
    }
    expect(printed).toEqual([
      "probe: a request was refused, so nothing is woken and the sweep finds what changed: the change probes' share of GitHub's GraphQL points is spent; it clears at 2026-11-07T11:00:00.000Z",
    ]);
  });

  it("leaves Jira out of a dry run that names only the forge service", async () => {
    const w = world();
    const config: MachineConfig = { ...machine(), probeExplicit: ["jira"] };
    let jiraReads = 0;
    const jiraDeps = {
      dir: join(w.dir, "jira"),
      clock: w.clock,
      scopes: async () => {
        jiraReads++;
        return failed("unreadable", "Jira is unavailable");
      },
    };
    const output: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: string) => {
      output.push(line);
    });
    const deps = {
      clock: w.clock,
      forge: w.probeForge,
      dir: w.dir,
      wake: async () => ok("woken"),
    };
    try {
      const forgeOnly = await probeMain(
        { apply: false, json: false, service: "forge" },
        config,
        deps,
        {},
        {},
        jiraDeps,
      );
      expect(forgeOnly).toBe(0);
      expect(jiraReads).toBe(0);
      expect(output.join("\n")).not.toContain("Jira probe");
      output.length = 0;
      const defaultRun = await probeMain(
        { apply: false, json: false },
        config,
        deps,
        {},
        {},
        jiraDeps,
      );
      expect(jiraReads).toBe(1);
      expect(defaultRun).toBe(1);
      expect(output.join("\n")).toContain("Jira probe: unreadable");
    } finally {
      log.mockRestore();
    }
  });

  it("shows why a dropped Jira repository's saved queue did not read", async () => {
    const w = world();
    const config: MachineConfig = { ...machine(), probeExplicit: ["jira"] };
    const dropped = "/repos/broken";
    const jiraDeps = {
      dir: join(w.dir, "jira"),
      clock: w.clock,
      scopes: async () =>
        ok({
          scopes: [],
          dropped: [dropped],
          droppedReasons: {
            [dropped]: "the saved jira queue for served is invalid",
          },
        }),
    };
    const output: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: string) => {
      output.push(line);
    });
    const deps = {
      clock: w.clock,
      forge: w.probeForge,
      dir: w.dir,
      wake: async () => ok("woken"),
    };
    try {
      const exit = await probeMain(
        { apply: false, json: false },
        config,
        deps,
        {},
        {},
        jiraDeps,
      );
      expect(exit).toBe(0);
      expect(output.join("\n")).toContain(
        `the saved Jira scope for ${dropped} did not read (the saved jira queue for served is invalid)`,
      );
    } finally {
      log.mockRestore();
    }
  });

  it("wakes only the checkouts named by the hub, without calling the forge or tracker", async () => {
    const h = hubWorld();
    expect(await Promise.all([h.run(), h.run({ service: "linear" })])).toEqual([
      0, 0,
    ]);
    expect(h.seen).toEqual([[null, 0]]);
    expect(h.w.forge.callers).toEqual([]);
    expect(h.tracker.opened).toEqual([]);
    expect(h.wakes).toEqual([
      [API, "probe:hub"],
      [WEB, "probe:hub"],
    ]);
    h.hub.read = async () => ok({ cursor: "next-again", changes: [] });
    h.w.clock.at += 60_000;
    expect(await h.run({ service: "linear" })).toBe(0);
    expect(h.seen.at(-1)).toEqual(["next", 45_000]);
    expect(h.wakes).toHaveLength(2);
  });

  it("shares a failed hub read across the due jobs and keeps the fallback inside the probe share", async () => {
    const h = hubWorld();
    expect(await h.run()).toBe(0);
    h.w.clock.at += 60_000;
    const refusal = Promise.withResolvers<Outcome<unknown>>();
    h.hub.read = () => refusal.promise;
    h.w.forge.limited = {
      code: "rate-limited",
      reason: "the change probes' share of GitHub's GraphQL points is spent",
      until: T0 + 3_600_000,
      quota: { system: "GitHub", share: true },
    };
    const wakesBeforeOutage = [...h.wakes];
    const forge = h.run();
    const linear = h.run({ service: "linear" });
    refusal.resolve(failed("unavailable", "fake hub stopped"));
    expect(await Promise.all([forge, linear])).toEqual([0, 1]);
    expect(h.seen).toEqual([
      [null, 0],
      ["next", 45_000],
    ]);
    expect(h.w.forge.searches).toHaveLength(1);
    expect(new Set(h.w.forge.callers)).toEqual(new Set([PROBE_CALLER]));
    expect(h.tracker.opened).toEqual(["ENG"]);
    expect(h.wakes).toEqual(wakesBeforeOutage);
    expect(readProbeState(h.w.dir)).toEqual(ok(null));
    h.hub.read = async () => ok({ cursor: "recovered", changes: [] });
    h.w.clock.at += 60_000;
    expect(await h.run()).toBe(0);
    expect(h.seen.at(-1)).toEqual(["next", 45_000]);
    expect(h.w.forge.searches).toHaveLength(1);
  });

  it("starts the next probe cycle while a previously woken tick is still running", async () => {
    const h = hubWorld();
    const waiting = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<Outcome<string>>();
    h.hub.wait = () => {
      waiting.resolve();
      return finish.promise;
    };
    const first = h.run();
    await waiting.promise;
    try {
      h.w.clock.at += 60_000;
      h.hub.read = async () => failed("unavailable", "fake hub stopped");
      expect(await h.run()).toBe(0);
      expect(h.seen.at(-1)).toEqual(["next", 45_000]);
      expect(h.w.forge.searches).toHaveLength(1);
    } finally {
      finish.resolve(ok("woken"));
      expect(await first).toBe(0);
    }
  });

  it("previews the hub's changes without holding, waking or advancing its cursor", async () => {
    const h = hubWorld();
    h.config.probeExplicit = ["jira"];
    // A dry run now reports Jira alongside a successful hub preview, so an
    // unreadable saved Jira scope keeps the preview's failure status.
    expect(await h.run({ apply: false })).toBe(1);
    expect(h.wakes).toEqual([]);
    expect(h.w.forge.callers).toEqual([]);
    expect(existsSync(join(h.w.dir, "hub"))).toBe(false);
    expect(await h.run()).toBe(0);
    expect(h.seen).toEqual([
      [null, 0],
      [null, 0],
    ]);
  });

  it("takes a new cursor when the pinned hub changes and uses the named resync scope", async () => {
    const h = hubWorld();
    expect(await h.run()).toBe(0);
    h.config.hub.fingerprint = "another-pin";
    h.hub.read = async () =>
      ok({
        cursor: "new-hub",
        changes: [],
        resync: {
          code: "first",
          repositories: ["acme/idle", "acme/web"],
          queues: [],
          targets: [],
        },
      });
    h.wakes.length = 0;
    expect(await h.run()).toBe(0);
    expect(h.seen).toEqual([
      [null, 0],
      [null, 0],
    ]);
    expect(h.wakes).toEqual([[WEB, "probe:hub"]]);
  });

  it("gives the hub probe's timer time to hold a call and keeps the local loop job identical", () => {
    const enrolled = hubWorld().config;
    expect(localJobSpec(30, enrolled, {})).toEqual(
      localJobSpec(30, machine(), {}),
    );
    expect(probeJobSpec(enrolled, {}).deadlineSec).toBeGreaterThan(
      probeJobSpec(machine(), {}).deadlineSec ?? 0,
    );
  });

  it("waits out the floor its last run's cost puts under its interval, and runs once it has passed", async () => {
    const w = world();
    // 30 points a run: 30 × 3,600 / 500 = 216 seconds, of which it waits three quarters.
    w.forge.cost = 30;
    await w.run();
    w.clock.at = T0 + 60_000;
    const early = await w.run();
    expect(early.ok && early.value.status).toBe("waiting");
    expect(early.ok && early.value.waiting).toEqual({
      floorSeconds: 216,
      next: new Date(T0 + 216_000 * FLOOR_SLACK).toISOString(),
    });
    expect(w.forge.searches).toHaveLength(1);
    // A run without --apply is a person's, and asks whatever the floor.
    expect((await w.run(false)).ok).toBe(true);
    expect(w.forge.searches).toHaveLength(2);
    w.clock.at = T0 + 216_000 * FLOOR_SLACK;
    const due = await w.run();
    expect(due.ok && due.value.status).toBe("probed");
    expect(w.forge.searches).toHaveLength(3);
  });

  it("paces itself by the divided share while the host reads for itself", async () => {
    const w = world();
    w.forge.cost = 30;
    await w.run();
    w.clock.at = T0 + 60_000;
    setFallbackCounts({ forge: 2 });
    try {
      const early = await w.run();
      expect(early.ok && early.value.waiting?.floorSeconds).toBe(432);
    } finally {
      setFallbackCounts(null);
    }
  });
});
