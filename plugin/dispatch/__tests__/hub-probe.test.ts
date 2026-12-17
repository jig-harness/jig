/**
 * Regression tests for the enrolled host's hub change-feed probe:
 * timer-boundary answer reuse, scheduler hold headroom, and immediate
 * shared-budget host-count fallback when the hub stops answering.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  currentFallbackCounts,
  setFallbackCounts,
} from "../../shared/outbound/fallback-share.ts";
import { keepFallbackCounts } from "../lib/hub-budget-counts.ts";
import {
  hubCallDeadlineMs,
  type HubProbeDeps,
  liveHubProbe,
  probeHub,
} from "../lib/hub-probe.ts";
import { entryName } from "../lib/linear-scopes.ts";
import { LOAD_DEFAULTS } from "../lib/load-config.ts";
import type { MachineConfig } from "../lib/machine-config.ts";
import { probeMain } from "../probe-command.ts";
import { parseMs } from "../../shared/time.ts";
import { stateRoot } from "../receipts.ts";

const T0 = parseMs("2026-11-07T10:00:00.000Z") as number;
const WEB = "/home/person/dev/web";
const API = "/home/person/dev/api";

const dirs: string[] = [];
afterEach(() => {
  setFallbackCounts(null);
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function enrolledMachine(
  overrides: Partial<MachineConfig> = {},
): MachineConfig & { hub: NonNullable<MachineConfig["hub"]> } {
  return {
    path: "/home/person/.jig/dispatch.yaml",
    repositories: [
      { path: WEB, stages: ["rearm"], followupSince: null, owner: true },
      { path: API, stages: ["pickup"], followupSince: null, owner: true },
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
    changeProbe: true,
    load: LOAD_DEFAULTS,
    hub: { url: "https://hub.example", fingerprint: "test-pin" },
    ...overrides,
  };
}

it("keeps a successful feed result while reporting an owner renewal failure", async () => {
  const h = harness();
  const report = await probeHub(enrolledMachine(), true, {
    dir: h.dir,
    clock: { now: () => T0 },
    open: () =>
      ok({
        host: "test-host",
        read: async () => ok({ cursor: "feed-kept", changes: [] }),
        renewOwners: async () =>
          failed("unavailable", "owner renewal unavailable"),
      }),
    slug: () => ok("acme/widgets"),
    linearScopes: () => ok({ v: 1, repositories: {}, dropped: [] }),
    requestWake: () => ok(async () => ok("woken")),
  });
  expect(report).toMatchObject({
    status: "probed",
    ownerRenewal: "owner renewal unavailable",
  });
});

function harness(machineOverrides: Partial<MachineConfig> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hub-probe-"));
  dirs.push(dir);
  const clock = { at: T0, now: () => clock.at };
  const config = enrolledMachine(machineOverrides);
  const seen: [string | null, number][] = [];
  const wakes: [string, string][] = [];
  let forgeSearches = 0;
  let observedFallbackCounts: ReturnType<typeof currentFallbackCounts> = null;

  const hub = {
    read: async (
      _cursor: string | null,
      holdMs: number,
    ): Promise<Outcome<unknown>> => {
      clock.at += holdMs;
      return ok({ cursor: `c-${seen.length}`, changes: [] });
    },
  };

  const hubDeps: HubProbeDeps = {
    dir: join(dir, "hub"),
    clock,
    open: () =>
      ok({
        host: "test-host",
        read: (cursor, holdMs) => {
          seen.push([cursor, holdMs]);
          return hub.read(cursor, holdMs);
        },
      }),
    slug: (path) =>
      ok(path === WEB ? "acme/web" : path === API ? "acme/api" : null),
    linearScopes: () => ok({ v: 1, repositories: {}, dropped: [] }),
    requestWake: (path, _reason, by) => {
      wakes.push([path, by]);
      return ok(async () => ok("woken"));
    },
  };

  const run = async (
    options: { apply?: boolean; service?: "linear"; jira?: boolean } = {},
  ) => {
    const out: string[] = [];
    const errors: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: string) => {
      out.push(line);
    });
    const err = spyOn(console, "error").mockImplementation((line: string) => {
      errors.push(line);
    });
    try {
      const code = await probeMain(
        { apply: true, json: true, ...options },
        config,
        {
          dir,
          clock,
          forge: {
            slug: async (path) => ok(path === WEB ? "acme/web" : "acme/api"),
            search: async () => {
              forgeSearches += 1;
              observedFallbackCounts = currentFallbackCounts();
              return ok({
                changed: [],
                open: [],
                unseen: [],
                calls: 1,
                cost: 1,
                remaining: 4999,
              });
            },
          },
          wake: async () => ok("woken"),
        },
        {
          dir: join(dir, "linear"),
          clock,
          open: async () => failed("unreadable", "fake tracker stopped"),
          wake: async () => ok("woken"),
        },
        hubDeps,
        // The Jira job reads no scope it did not discover in a spawned tick, so
        // the case supplies them instead of reading the developer's state.
        {
          dir: join(dir, "jira"),
          clock,
          scopes: async () => ok({ scopes: [], dropped: [] }),
        },
      );
      return {
        code,
        out,
        errors,
        report: out.length > 0 ? JSON.parse(out[0] as string) : null,
      };
    } finally {
      log.mockRestore();
      err.mockRestore();
    }
  };

  return {
    dir,
    clock,
    config,
    seen,
    wakes,
    hub,
    hubDeps,
    run,
    forgeSearches: () => forgeSearches,
    observedFallbackCounts: () => observedFallbackCounts,
  };
}

describe("hub change-feed probe timing and fallback", () => {
  it("does not reuse the previous cycle's answer across a timer boundary after a full hold", async () => {
    const h = harness();
    // First call acquires the initial cursor immediately (holdMs = 0).
    expect((await h.run()).code).toBe(0);
    expect(h.seen).toEqual([[null, 0]]);

    // Cycle 1 starts at T0 + 60s and holds until 200ms past holdMs.
    h.clock.at = T0 + 60_000;
    h.hub.read = async (_cursor, holdMs) => {
      h.clock.at += holdMs + 200;
      return ok({ cursor: "c-held", changes: [] });
    };
    const cycle1 = await h.run();
    expect(cycle1.code).toBe(0);
    expect(cycle1.report.status).toBe("probed");

    // Even if the next timer tick fires only 3 seconds after cycle 1 finished,
    // neither the same service nor a sibling may reuse cycle 1's answer.
    h.clock.at += 3_000;
    const nextForge = await h.run();
    expect(nextForge.code).toBe(0);
    expect(nextForge.report.status).toBe("probed");
    expect(h.seen).toHaveLength(3);

    // Same check when a different service (linear) runs after the hold finished.
    h.clock.at += 3_000;
    const nextLinear = await h.run({ service: "linear" });
    expect(nextLinear.code).toBe(0);
    expect(nextLinear.report.status).toBe("probed");
    expect(h.seen).toHaveLength(4);
  });

  it("shares an in-flight cycle's answer with a sibling that arrived during the hold", async () => {
    const h = harness();
    expect((await h.run()).code).toBe(0);

    h.clock.at = T0 + 60_000;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<Outcome<unknown>>();
    h.hub.read = () => {
      entered.resolve();
      return release.promise;
    };

    const forge = probeHub(
      h.config,
      true,
      { ...liveHubProbe, ...h.hubDeps },
      "forge",
    );
    await entered.promise;

    // Sibling starts 20s into forge's hold (e.g. drifted scheduler timer).
    // `probeHub` reads `clock.now()` synchronously before awaiting the file lock.
    h.clock.at = T0 + 80_000;
    const linear = probeHub(
      h.config,
      true,
      { ...liveHubProbe, ...h.hubDeps },
      "linear",
    );

    // Forge finishes at T0 + 105s.
    h.clock.at = T0 + 105_000;
    release.resolve(ok({ cursor: "c-shared", changes: [] }));

    const [forgeRes, linearRes] = await Promise.all([forge, linear]);
    expect(forgeRes?.status).toBe("probed");
    expect(linearRes?.status).toBe("shared");
    // Only the initial cursor call and forge's held call hit the hub.
    expect(h.seen).toHaveLength(2);
    expect(hubCallDeadlineMs(0)).toBe(5_000);
    expect(hubCallDeadlineMs(45_000)).toBe(50_000);
    expect(hubCallDeadlineMs(55_000)).toBe(60_000);
  });

  it("bounds the feed hold inside the shortest enabled probe interval so a quiet run does not delay the next scheduled tick", async () => {
    const oneMin = harness();
    expect((await oneMin.run()).code).toBe(0);
    oneMin.clock.at = T0 + 60_000;
    expect((await oneMin.run()).code).toBe(0);
    expect(oneMin.seen[1]?.[1]).toBe(45_000);

    const twoMin = harness({
      probeIntervals: { forge: 120_000, linear: null, jira: 300_000 },
    });
    expect((await twoMin.run()).code).toBe(0);
    twoMin.clock.at = T0 + 120_000;
    expect((await twoMin.run()).code).toBe(0);
    expect(twoMin.seen[1]?.[1]).toBe(55_000);

    // Mixed intervals (1m forge + 5m Linear) still bound the shared hold to the 1m job.
    const mixed = harness({
      probeIntervals: { forge: 60_000, linear: 300_000, jira: 300_000 },
    });
    expect((await mixed.run()).code).toBe(0);
    mixed.clock.at = T0 + 300_000;
    expect((await mixed.run({ service: "linear" })).code).toBe(0);
    expect(mixed.seen[1]?.[1]).toBe(45_000);
  });

  it("applies the hub's shared-budget host counts immediately when the feed fails before a tick writes a retry file", async () => {
    const fingerprint = `fallback-${randomUUID()}`;
    const root = stateRoot();
    keepFallbackCounts(root, fingerprint, { forge: 3, tracker: 2 });
    const budgetsFile = join(root, `hub-budgets-${fingerprint}.json`);
    try {
      const h = harness({
        hub: { url: "https://hub.example", fingerprint },
      });
      // No hub-retry-<fingerprint>.json exists yet: the probe discovers the outage first.
      h.hub.read = async () => failed("unavailable", "fake hub stopped");
      const res = await h.run();
      expect(res.code).toBe(0);
      expect(h.forgeSearches()).toBe(1);
      expect(h.observedFallbackCounts()).toEqual({ forge: 3, tracker: 2 });
    } finally {
      rmSync(budgetsFile, { force: true });
    }
  });

  it("says a failed hub answer's state was not kept when its record cannot be written", async () => {
    const h = harness();
    // The probe's state path is taken by a directory, so the record does not write.
    mkdirSync(join(h.dir, "hub", "state.json"), { recursive: true });
    h.hub.read = async () => failed("unavailable", "fake hub stopped");
    const res = await h.run();
    // The fallback still runs, and the operator is told what was not kept.
    expect(res.code).toBe(0);
    expect(h.forgeSearches()).toBe(1);
    expect(res.errors.join("\n")).toContain("what this probe saw was not kept");
  });

  it("retries the hub on the next cycle after a failed hold instead of reusing the stale failure", async () => {
    const h = harness();
    expect((await h.run()).code).toBe(0);

    h.clock.at = T0 + 60_000;
    h.hub.read = async (_cursor, holdMs) => {
      h.clock.at += holdMs + 4_500;
      return failed("unavailable", "hub timed out");
    };
    expect((await h.run()).code).toBe(0);
    expect(h.forgeSearches()).toBe(1);

    // Next minute starts right after the timed-out hold; it must try the hub again.
    h.clock.at += 2_000;
    h.hub.read = async () => ok({ cursor: "c-back", changes: [] });
    const recovered = await h.run({ service: "linear" });
    expect(recovered.code).toBe(0);
    expect(recovered.report.status).toBe("probed");
    expect(h.seen).toHaveLength(3);
  });

  it("resets a cursor the hub rejects as invalid so the next probe resynchronizes", async () => {
    const h = harness();
    expect((await h.run()).code).toBe(0);
    expect(h.seen).toEqual([[null, 0]]);

    // Simulate a hub returning invalid-cursor on the next cycle.
    h.clock.at = T0 + 60_000;
    h.hub.read = async () =>
      ({
        ok: false,
        failure: {
          code: "invalid",
          reason: "the cursor is not one this hub minted",
          protocolCode: "invalid-cursor",
        },
      }) as Outcome<unknown>;
    expect((await h.run()).code).toBe(0);
    expect(h.forgeSearches()).toBe(1);

    // On the following cycle, the stored cursor must be cleared to null so the hub resyncs.
    h.clock.at = T0 + 120_000;
    h.hub.read = async () => ok({ cursor: "c-fresh", changes: [] });
    const resynced = await h.run();
    expect(resynced.code).toBe(0);
    expect(h.seen.at(-1)).toEqual([null, 0]);
  });

  it("leaves a Jira probe to its own service, which the feed does not carry", async () => {
    // The hub supplies forge and Linear changes; it has no Jira partition.
    const h = harness({
      probeIntervals: { forge: 60_000, linear: null, jira: 300_000 },
    });
    const res = await h.run({ jira: true });
    // A Jira job never reads the feed, so its own probe is what answers.
    expect(res.report?.service).toBe("jira");
    expect(h.seen).toHaveLength(0);
  });

  it("reports a checkout whose repository cannot be read and holds the cursor for the next probe", async () => {
    const h = harness();
    let readable = true;
    h.hub.read = async (_cursor, holdMs) => {
      h.clock.at += holdMs;
      return ok({
        cursor: `c-${h.seen.length}`,
        changes: [{ repository: "acme/api", kinds: ["pull-request"] }],
      });
    };
    h.hubDeps.slug = (path) =>
      path === API && !readable
        ? failed("unreadable", "the remote could not be read")
        : ok(path === API ? "acme/api" : "acme/web");

    expect((await h.run()).code).toBe(0);
    // A failed read must not read as a checkout no change names: it holds the page.
    readable = false;
    h.clock.at += 90_000;
    const unread = await h.run();
    expect(unread.code).toBe(3);
    expect(unread.report?.unkept).toContain(API);
    expect(unread.report?.paths).toEqual([]);
    // The next probe re-reads the held page, and its wake lands once the read does.
    readable = true;
    h.clock.at += 90_000;
    expect((await h.run()).code).toBe(0);
    expect(h.seen.map(([cursor]) => cursor)).toEqual([null, "c-1", "c-1"]);
    expect(h.wakes).toEqual([
      [API, "probe:hub"],
      [API, "probe:hub"],
    ]);
  });

  it("wakes the checkout a feed queue's default names, by the Linear team's namespace", async () => {
    // A serve_defaults key is a tracker namespace (`linear:eng`), and the feed
    // names the team itself (`ENG`).
    const named = harness({ serveDefaults: { "linear:eng": API } });
    named.hub.read = async (_cursor, holdMs) => {
      named.clock.at += holdMs;
      return ok({
        cursor: `c-${named.seen.length}`,
        changes: [{ queue: "ENG", kinds: ["linear"] }],
      });
    };
    const woken = await named.run();
    expect(woken.code).toBe(0);
    expect(woken.report?.paths).toEqual([API]);
    expect(named.wakes).toEqual([[API, "probe:hub"]]);

    // Another tracker's namespace can share the key: a Jira project named ENG is
    // never the feed's Linear queue.
    const other = harness({ serveDefaults: { "jira:https://x.net:eng": API } });
    other.hub.read = async (_cursor, holdMs) => {
      other.clock.at += holdMs;
      return ok({
        cursor: `c-${other.seen.length}`,
        changes: [{ queue: "ENG", kinds: ["linear"] }],
      });
    };
    const unwoken = await other.run();
    expect(unwoken.code).toBe(0);
    expect(unwoken.report?.paths).toEqual([]);
    expect(other.wakes).toEqual([]);
  });

  it("holds the page when the Linear register dropped a dispatched checkout's entry, so a queue's checkout is not skipped", async () => {
    // A register that reads with an unreadable entry leaves the queue-to-
    // checkout mapping incomplete: the dropped entry's checkout may be the one
    // the queue names, so the page is held and the next probe reads it again.
    const dropped = entryName(API);
    const h = harness({ serveDefaults: { "linear:eng": API } });
    h.hub.read = async (_cursor, holdMs) => {
      h.clock.at += holdMs;
      return ok({
        cursor: `c-${h.seen.length}`,
        changes: [{ queue: "ENG", kinds: ["linear"] }],
      });
    };
    h.hubDeps.linearScopes = () =>
      ok({ v: 1, repositories: {}, dropped: [dropped] });

    const held = await h.run();
    expect(held.code).toBe(3);
    expect(held.report?.unkept).toContain(dropped);
    h.clock.at += 90_000;
    expect((await h.run()).code).toBe(3);

    // A register that reads whole acknowledges the page, so the next probe
    // moves on from it.
    h.hubDeps.linearScopes = () => ok({ v: 1, repositories: {}, dropped: [] });
    h.clock.at += 90_000;
    expect((await h.run()).code).toBe(0);
    expect((await h.run()).code).toBe(0);
    expect(h.seen.map(([cursor]) => cursor)).toEqual([null, null, null, "c-3"]);
  });

  it("acknowledges the page when the register dropped only an entry no dispatched checkout names", async () => {
    // A corrupt entry for a checkout this machine has since removed can
    // never be a queue's checkout, so it does not hold the cursor: holding
    // would re-read the same page on every probe, forever, and the later
    // changes behind it would never be woken.
    const h = harness({ serveDefaults: { "linear:eng": API } });
    h.hub.read = async (_cursor, holdMs) => {
      h.clock.at += holdMs;
      return ok({
        cursor: `c-${h.seen.length}`,
        changes: [{ queue: "ENG", kinds: ["linear"] }],
      });
    };
    h.hubDeps.linearScopes = () =>
      ok({
        v: 1,
        repositories: {},
        dropped: [entryName("/home/person/dev/gone")],
      });

    const first = await h.run();
    expect(first.code).toBe(0);
    expect(first.report?.unkept).toBeUndefined();
    expect(first.report?.paths).toEqual([API]);
    h.clock.at += 90_000;
    expect((await h.run()).code).toBe(0);
    expect(h.seen.map(([cursor]) => cursor)).toEqual([null, "c-1"]);
  });

  it("reads a Jira job with the hosts' divided share, which no feed answer covers", async () => {
    const fingerprint = `jira-share-${randomUUID()}`;
    const root = stateRoot();
    keepFallbackCounts(root, fingerprint, { forge: 3, tracker: 2 });
    const budgetsFile = join(root, `hub-budgets-${fingerprint}.json`);
    try {
      const h = harness({
        hub: { url: "https://hub.example", fingerprint },
        probeIntervals: { forge: null, linear: null, jira: 300_000 },
      });
      const res = await h.run({ jira: true });
      expect(res.report?.service).toBe("jira");
      // The hub has no Jira partition, so the job reads for itself even while
      // the hub answers: it spends the divided share, never the whole one.
      expect(currentFallbackCounts()).toEqual({ forge: 3, tracker: 2 });
    } finally {
      rmSync(budgetsFile, { force: true });
    }
  });
});
