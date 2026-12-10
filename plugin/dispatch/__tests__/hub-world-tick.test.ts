/**
 * dispatch: an enrolled host's tick reads through the hub's world view
 * (`lib/hub-world.ts`). Over one fixture (a drive running, a drive
 * stopped, a merge and an assigned item), a tick whose hub serves which
 * repository the checkout is plans what a direct tick plans, and a tick whose hub
 * fails a read after `hello` plans the same and records the read failure.
 * Each tick runs in a child with its own home
 * (fixtures.ts); the hub is a local server that signs its answers as a
 * real one does.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { reportHostTick } from "../../hub/host/report.ts";
import { currentIso, currentMs, isoFromMs } from "../../shared/time.ts";
import type { HubReadTarget } from "../lib/hub-tick.ts";
import { cloneReadSeconds, hubWorldView } from "../lib/hub-world.ts";
import { pickupReads } from "../lib/pickup-reads.ts";
import type { WorldView } from "../lib/world-view.ts";
import type { TickReceipt } from "../receipts.ts";
import {
  assignedIssue,
  ledgerComment,
  mergedPr,
  openPr,
  runningLedger,
  SLUG,
  stoppedLedger,
  TICK_CONFIG,
  TICK_STAGES,
  type World,
  world,
} from "./fixtures.ts";
import {
  fromCopy,
  heldCopy,
  holdHubCredentials,
  publishConfig,
  signedHub,
} from "./hub-copy-fixture.ts";
import { account, dispatchState, machineFile } from "./launch-fixtures.ts";
import { withOrigin } from "./pickup-fixtures.ts";

let current: World | null = null;
const recentMergeAt = currentIso();
afterEach(() => {
  current?.close();
  current = null;
});

/** PR #7's drive running, PR #8's stopped with no exit, PR #5 merged, issue #12 assigned. */
function fixture(): World {
  const w = world();
  current = w;
  w.setConfig(TICK_CONFIG);
  const running = runningLedger(7);
  w.setPrs("open", [openPr(7, "feature/7"), openPr(8, "feature/8")]);
  w.setComments(7, [ledgerComment(701, running)]);
  w.setComments(8, [ledgerComment(801, stoppedLedger(8, undefined))]);
  w.setPrs("merged", [mergedPr(5, "feature/5", recentMergeAt)]);
  w.setComments(5, []);
  w.setIssues([assignedIssue(12, "factory-bot", [])]);
  w.setAssigner(12, "maintainer", "WRITE");
  withOrigin(w);
  publishConfig(w, TICK_CONFIG);
  return w;
}

/** What a receipt's first repository planned: each action's stage, target and reason. */
const planned = (receipt: TickReceipt | undefined) =>
  (receipt?.repos[0]?.actions ?? []).map((a) => [a.stage, a.target, a.reason]);

/** How the fake hub answers a `read`: from the fixture's copy, its repository spelled `slug`, or by failing as a hub stopping would. */
type Answering = "serve" | "fail-reads";

/** A hub over `w`'s copy that answers its reads as `answering` says. */
function fakeHub(w: World, answering: Answering, slug = SLUG) {
  const copy = heldCopy(w);
  const repo = copy.get("repo");
  if (repo !== undefined)
    repo.facts.slug = { ...(repo.facts.slug as object), value: slug };
  return signedHub(answering === "serve" ? fromCopy(copy) : () => null);
}

/** Enroll the fixture's host with `hub`: its machine file names it, its credentials are held. */
function enroll(w: World, url: string, fingerprint: string): void {
  machineFile(
    w,
    [account(w, "a", "a@example.com")],
    { hub: { url, fingerprint } },
    TICK_STAGES,
  );
  holdHubCredentials(w, url, fingerprint);
}

/** Stage `count` unacknowledged records, 500 to a report page. */
async function seedReportPages(w: World, count: number): Promise<void> {
  const root = dispatchState(w);
  const staged = await reportHostTick(
    root,
    {
      knownIncarnation: false,
      acknowledgement: 0,
      repositories: [SLUG],
      capabilities: ["report-v1"],
    },
    async () => null,
  );
  expect(staged.ok).toBe(true);
  const db = new Database(join(root, "hub-report.sqlite"));
  try {
    const insert = db.query(`INSERT INTO report_records
      (repository, kind, key, generation, revision, body, observed_at)
      VALUES (?, 'line', ?, 0, ?, ?, ?)`);
    db.transaction(() => {
      db.run("DELETE FROM report_records");
      for (let revision = 1; revision <= count; revision++)
        insert.run(
          SLUG.toLowerCase(),
          `seed-${revision}`,
          revision,
          JSON.stringify({ seed: revision }),
          currentMs(),
        );
      db.query("UPDATE report_state SET revision = ?, acknowledgement = 0").run(
        count,
      );
    })();
  } finally {
    db.close();
  }
}

/** What one enrolled tick's report did, as `reportTicks` prints it. */
interface ReportTick {
  /** Each report page's call deadline, in milliseconds. */
  pages: number[];
  status: TickReceipt["hub"];
  hubReport?: TickReceipt["hubReport"];
  hubReportFailure?: TickReceipt["hubReportFailure"];
  retryRecord: boolean;
  hellos: number;
}

/**
 * Run `ticks` enrolled ticks' report phases in one child whose hub calls are
 * faked: a hello takes 100 ms and a report call runs `report`, a function
 * body over `body` and `options` that advances the fake clock `now` and
 * returns the call's result (`acknowledge(body)` acknowledges the page).
 * `seed` unacknowledged records wait in the outbox first. `breakObservations`
 * puts a directory where the observations database would open, so the tick
 * cannot stage what it observed, and each tick observes once before it
 * reports.
 */
async function reportTicks(
  w: World,
  report: string,
  {
    seed = 1_001,
    ticks = 1,
    breakObservations = false,
    failHello = false,
  }: {
    seed?: number;
    ticks?: number;
    breakObservations?: boolean;
    failHello?: boolean;
  } = {},
): Promise<ReportTick[]> {
  const entry = join(w.root, "report-ticks.ts");
  const client = resolve(import.meta.dir, "../../hub/host/client.ts");
  const hubTick = resolve(import.meta.dir, "../lib/hub-tick.ts");
  const machineConfig = resolve(import.meta.dir, "../lib/machine-config.ts");
  const receipts = resolve(import.meta.dir, "../receipts.ts");
  const fingerprint = "f".repeat(64);
  writeFileSync(
    entry,
    `import { spyOn, mock } from "bun:test";
import { existsSync${breakObservations ? ", mkdirSync, rmSync" : ""} } from "node:fs";
import { join } from "node:path";
const client = ${JSON.stringify(client)};
const real = await import(client);
let now = 0;
let pages = [];
let hellos = 0;
const fingerprint = ${JSON.stringify(fingerprint)};
const acknowledge = (body) => ({ ok: true, value: { fingerprint, body: {
  acknowledgement: body.records.at(-1)?.revision ?? 0,
} } });
mock.module(client, () => ({
  ...real,
  callHub: async (_target, call, body, options) => {
    if (call === "hello") {
      hellos++;
      ${failHello ? 'return { ok: false, failure: { code: "unreachable" } };' : ""}
      now += 100;
      return { ok: true, value: { fingerprint, body: {
        knownIncarnation: true,
        acknowledgement: 0,
        repositories: [${JSON.stringify(SLUG)}],
        capabilities: ["report-v1"],
      } } };
    }
    if (call === "report") {
      pages.push(options.timeoutMs);
      ${report}
    }
    throw new Error("unexpected hub call: " + call);
  },
}));
spyOn(performance, "now").mockImplementation(() => now);
const { beginHubTick } = await import(${JSON.stringify(hubTick)});
const { readMachineConfig } = await import(${JSON.stringify(machineConfig)});
const { stateRoot } = await import(${JSON.stringify(receipts)});
const machine = readMachineConfig();
if (!machine.ok) throw new Error(machine.failure.reason);
${breakObservations ? 'const brokenObservations = join(stateRoot(), "hub-report-observations.sqlite"); rmSync(brokenObservations, { force: true }); mkdirSync(brokenObservations);' : ""}
const results = [];
for (let index = 0; index < ${ticks}; index++) {
  pages = [];
  const tick = await beginHubTick(machine.value);
  if (!tick) throw new Error("the enrolled tick is absent");
  ${breakObservations ? "await tick.observe(async () => 1);" : ""}
  const receipt = {};
  await tick.report(receipt);
  results.push({
    pages,
    status: tick.status(),
    hubReport: receipt.hubReport,
    hubReportFailure: receipt.hubReportFailure,
    retryRecord: existsSync(join(stateRoot(), "hub-retry-" + fingerprint + ".json")),
    hellos,
  });
}
console.log(JSON.stringify(results));
`,
  );
  try {
    enroll(w, "http://127.0.0.1:1", fingerprint);
    await seedReportPages(w, seed);
    const result = await w.dispatch([], entry);
    expectSpawnExit(result, 0);
    return JSON.parse(result.stdout) as ReportTick[];
  } finally {
    w.close();
    current = null;
  }
}

/** One tick of the fixture's world, as its receipt. */
async function tick(w: World): Promise<TickReceipt> {
  const r = await w.dispatch([
    "--followup-since",
    "2026-10-30T00:00:00Z",
    "--json",
  ]);
  expectSpawnExit(r, 0);
  return JSON.parse(r.stdout) as TickReceipt;
}

/** The plan a tick over the fixture makes with no hub. */
async function directPlan() {
  const w = fixture();
  machineFile(w, [account(w, "a", "a@example.com")], {}, TICK_STAGES);
  const receipt = await tick(w);
  w.close();
  current = null;
  return planned(receipt);
}

describe("an enrolled tick's world view", () => {
  it("resends the same report page after the hub's signed write-conflict delay", async () => {
    const w = fixture();
    const attempts: { page: unknown; at: number }[] = [];
    const retryMs = 250;
    const hub = signedHub(fromCopy(heldCopy(w)), [SLUG], (page) => {
      attempts.push({ page, at: performance.now() });
      if (attempts.length === 1)
        return {
          status: 409,
          body: { error: { code: "report-busy", retryMs } },
        };
      const { records } = page as { records: { revision: number }[] };
      return {
        status: 200,
        body: { acknowledgement: records.at(-1)?.revision ?? 0 },
      };
    });
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(attempts.length).toBeGreaterThanOrEqual(2);
      expect(attempts[1]?.page).toEqual(attempts[0]?.page);
      expect(
        (attempts[1]?.at ?? 0) - (attempts[0]?.at ?? 0),
      ).toBeGreaterThanOrEqual(retryMs);
      expect(receipt.hub).toBeUndefined();
    } finally {
      await hub.server.stop(true);
    }
  }, 90_000);

  it("defers the next report page when a successful answer spends the tick budget", async () => {
    const w = fixture();
    const [result] = await reportTicks(
      w,
      "now += options.timeoutMs; return acknowledge(body);",
    );
    expect(result?.pages).toEqual([2_000, 2_000]);
    expect(result?.status).toBeUndefined();
  }, 90_000);

  it("stops a backlog's drain before a page's deadline would be cut short, deferring it without marking the hub", async () => {
    const w = fixture();
    // Each page is answered in 1.5 s: the window after hello holds three
    // full calls, and then less than one.
    const [result] = await reportTicks(
      w,
      "now += 1_500; return acknowledge(body);",
      { seed: 5_000 },
    );
    expect(result?.pages).toEqual([2_000, 2_000, 2_000]);
    expect(result?.status).toBeUndefined();
    expect(result?.retryRecord).toBe(false);
    expect(result?.hubReport?.deferred).toBe(true);
    expect(result?.hubReport?.acknowledged.records).toBe(1_500);
    expect(result?.hubReport?.waiting).toBeGreaterThanOrEqual(3_500);
    expect(result?.hubReportFailure).toBeUndefined();
  }, 90_000);

  it("records a report page that times out inside its full deadline on the report alone, leaving the next tick's hub reads enabled", async () => {
    const w = fixture();
    const [first, second] = await reportTicks(
      w,
      `now += options.timeoutMs;
    return { ok: false, failure: { code: "unreachable", reason: "the hub did not answer in time" } };`,
      { ticks: 2 },
    );
    expect(first?.pages).toEqual([2_000]);
    expect(first?.status).toBeUndefined();
    expect(first?.retryRecord).toBe(false);
    expect(first?.hubReportFailure).toEqual({
      code: "unreachable",
      reason: "the hub did not answer in time",
    });
    expect(first?.hubReport?.deferred).toBeUndefined();
    // The next tick says hello and reports again instead of staying local.
    expect(second?.hellos).toBe(2);
    expect(second?.pages).toEqual([2_000]);
  }, 90_000);

  it("measures the queued report when hello fails", async () => {
    const [offline] = await reportTicks(
      fixture(),
      "return acknowledge(body);",
      {
        failHello: true,
      },
    );
    expect(offline?.hellos).toBe(1);
    expect(offline?.status?.code).toBe("unreachable");
    expect(offline?.pages).toEqual([]);
    expect(offline?.hubReport).toMatchObject({
      acknowledgement: 0,
      waiting: 1_001,
      deferred: true,
    });
  }, 90_000);

  it("records a failure staging the tick's observations on the receipt, without holding the hub off the next tick", async () => {
    const w = fixture();
    // The observations database cannot open, so the tick cannot stage what
    // it observed: a local fault, not the hub's.
    const [first, second] = await reportTicks(w, "return acknowledge(body);", {
      ticks: 2,
      breakObservations: true,
    });
    expect(first?.status).toBeUndefined();
    expect(first?.retryRecord).toBe(false);
    expect(first?.hubReportFailure?.code).toBeString();
    expect(first?.hubReportFailure?.reason).toBeString();
    // The next tick says hello and reports again instead of staying local.
    expect(second?.hellos).toBe(2);
    expect(second?.status).toBeUndefined();
    expect(second?.retryRecord).toBe(false);
  }, 90_000);

  it("leaves local budget contention out of the hub status and counts it in the ledger", async () => {
    const w = fixture();
    const hub = fakeHub(w, "serve");
    const entry = join(w.root, "local-budget.ts");
    const ledger = resolve(import.meta.dir, "../../shared/outbound/ledger.ts");
    const hubTick = resolve(import.meta.dir, "../lib/hub-tick.ts");
    const machineConfig = resolve(import.meta.dir, "../lib/machine-config.ts");
    writeFileSync(
      entry,
      `import { Database } from "bun:sqlite";
import { currentLedgerPath, ledgerReport, withLedgerPath } from ${JSON.stringify(ledger)};
const { beginHubTick } = await import(${JSON.stringify(hubTick)});
const { readMachineConfig } = await import(${JSON.stringify(machineConfig)});
const machine = readMachineConfig();
if (!machine.ok) throw new Error(machine.failure.reason);
await withLedgerPath(${JSON.stringify(join(w.root, "local-budget.sqlite"))}, async () => {
  const tick = await beginHubTick(machine.value);
  if (!tick) throw new Error("the enrolled tick is absent");
  if (tick.status() !== undefined) throw new Error(JSON.stringify(tick.status()));
  const writer = new Database(currentLedgerPath());
  writer.run("BEGIN IMMEDIATE");
  let read;
  try {
    read = await tick.read([{ kind: "repo", repository: ${JSON.stringify(SLUG)} }], 0);
  } finally {
    writer.close();
  }
  let rows;
  const deadline = performance.now() + 2_000;
  do {
    rows = ledgerReport().rows.filter((row) => row.operation === "read");
    if (rows.length > 0) break;
    await Bun.sleep(10);
  } while (performance.now() < deadline);
  console.log(JSON.stringify({ read, status: tick.status(), rows }));
});
`,
    );
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const result = await w.dispatch([], entry);
      expectSpawnExit(result, 0);
      const { read, status, rows } = JSON.parse(result.stdout);
      expect(status).toBeUndefined();
      expect(read).toBeNull();
      expect(hub.requests).not.toContain("/v1/read");
      expect(rows).toEqual([
        expect.objectContaining({
          requests: 0,
          cost: 0,
          failures: { "local-contention": 1 },
        }),
      ]);
    } finally {
      await hub.server.stop(true);
    }
  }, 90_000);

  it("plans through the hub what a direct tick plans, reading the repository's facts from it", async () => {
    const direct = await directPlan();
    expect(direct.map(([stage, target]) => `${stage} ${target}`)).toEqual([
      "pickup #12",
      "rearm PR #8",
      "followup PR #5",
    ]);
    const w = fixture();
    const hub = fakeHub(w, "serve");
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(hub.requests).toContain("/v1/read");
      expect(receipt.hub).toBeUndefined();
      expect(receipt.repos[0]?.refused).toBeNull();
      expect(planned(receipt)).toEqual(direct);
    } finally {
      await hub.server.stop(true);
    }
  }, 90_000);

  it("takes which repository a checkout is from the hub's copy", async () => {
    const w = fixture();
    // The copy spells the name as the forge does; the checkout's remote spells it in lower case.
    const hub = fakeHub(w, "serve", "Example-Org/Example-Repo");
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub).toBeUndefined();
      expect(receipt.repos[0]?.slug).toBe("Example-Org/Example-Repo");
    } finally {
      await hub.server.stop(true);
    }
  }, 90_000);

  it("plans the same when the hub stops answering mid-tick, and notes it on the receipt", async () => {
    const direct = await directPlan();
    const w = fixture();
    const hub = fakeHub(w, "fail-reads");
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(hub.requests.slice(0, 2)).toEqual(["/v1/hello", "/v1/read"]);
      expect(hub.requests).toContain("/v1/report");
      expect(receipt.hub?.since).toBeDefined();
      expect(receipt.hub?.code).toBeString();
      expect(planned(receipt)).toEqual(direct);
    } finally {
      await hub.server.stop(true);
    }
  }, 90_000);
});

describe("the hub's world view", () => {
  it("asks for each distinct repository once", async () => {
    const calls: HubReadTarget[][] = [];
    const hub = {
      read: async (targets: readonly HubReadTarget[]) => {
        calls.push([...targets]);
        return targets.map((target) => ({
          target: "repo",
          open: false,
          confirmedAt: currentMs(),
          facts: {
            slug: {
              value: "repository" in target ? target.repository : "",
              confirmedAt: currentMs(),
            },
            defaultBranch: { value: "main", confirmedAt: currentMs() },
          },
        }));
      },
    };
    const slugs: Record<string, string> = {
      "/a": "owner/a",
      "/b": "Owner/B",
      "/c": "owner/a",
    };
    const view = hubWorldView(
      {} as WorldView,
      hub,
      Object.keys(slugs),
      (path) => slugs[path] ?? null,
    );
    const [a, b] = await Promise.all([view.target("/a"), view.target("/b")]);
    expect(calls).toEqual([
      [{ kind: "repo", repository: "owner/a" }],
      [{ kind: "repo", repository: "owner/b" }],
    ]);
    expect(a).toMatchObject({
      ok: true,
      value: { value: { slug: "owner/a" } },
    });
    expect(b).toMatchObject({
      ok: true,
      value: { value: { slug: "owner/b" } },
    });
  });

  it("asks for the merges of the tick's own follow-up window, however long after the tick started it asks", async () => {
    const day = 24 * 60 * 60_000;
    // The tick started an hour before the hub is asked, and one merge is
    // inside its 7-day look-back only as the tick counts it.
    const tickMs = currentMs() - 60 * 60_000;
    const mergedMs = tickMs - 7 * day + 30 * 60_000;
    const asked: HubReadTarget[] = [];
    const held = (value: unknown) => ({ value, confirmedAt: 1 });
    const hub = {
      read: async (targets: readonly HubReadTarget[]) => {
        asked.push(...targets);
        return targets.map((target) =>
          target.kind !== "repo"
            ? null
            : {
                target: "repo",
                open: false,
                confirmedAt: currentMs(),
                facts: {
                  slug: held(target.repository),
                  defaultBranch: held("main"),
                  openPulls: held([]),
                  recentMerges: held([4]),
                  mergesSince: held(tickMs - 30 * day),
                  recentMergeTimes: held({ "4": mergedMs }),
                },
              },
        );
      },
    };
    const owed = spyOn(pickupReads, "read").mockImplementation(
      <T>() => ({ v: 1, from: "2000-01-01T00:00:00.000Z", merges: {} }) as T,
    );
    try {
      const view = hubWorldView(
        { gatherQueues: async () => undefined } as unknown as WorldView,
        hub,
        [],
        () => null,
        { reads: {} as never },
      );
      await view.gatherQueues(
        [
          {
            repo: { slug: "owner/a", path: "/a", defaultBranch: "main" },
            section: { followupCommand: "followup {pr}" },
            report: { followupSince: isoFromMs(tickMs - 30 * day) },
          },
        ] as never,
        { nowMs: tickMs } as never,
      );
    } finally {
      owed.mockRestore();
    }
    expect(asked).toContainEqual({
      kind: "pull",
      repository: "owner/a",
      pull: 4,
    });
  });

  it("gives the clone's read at most ten seconds, and leaves ten of the tick's bound for the forge's", () => {
    const bound = (seconds: number) => ({
      deadline: currentMs() + seconds * 1000,
      signal: new AbortController().signal,
    });
    expect(cloneReadSeconds(undefined)).toBe(10);
    expect(cloneReadSeconds(bound(120))).toBe(10);
    expect(cloneReadSeconds(bound(15.5))).toBe(5);
    // Less than a second left beside the forge's read: the forge is read at once.
    expect(cloneReadSeconds(bound(10.5))).toBeNull();
  });

  it("gates Linear queue reads on the hub's read-linear-queues-v1 capability", async () => {
    const now = currentMs();
    const teamsAnswer = {
      target: "linear-teams",
      kind: "linear",
      open: true,
      departed: false as const,
      copiedAt: now,
      confirmedAt: now,
      facts: {
        teams: { value: ["team-eng"], confirmedAt: now },
        served: { value: ["ENG"], confirmedAt: now },
      },
    };
    const rowsAnswer = {
      target: "rows:ENG",
      kind: "linear",
      open: true,
      departed: false as const,
      copiedAt: now,
      confirmedAt: now,
      facts: {
        rows: { value: [], confirmedAt: now },
        capped: { value: false, confirmedAt: now },
        behind: { value: false, confirmedAt: now },
        closedStates: { value: [], confirmedAt: now },
        foreign: { value: false, confirmedAt: now },
      },
    };
    const answerTargets = (targets: { kind: string }[]) =>
      targets.map((target) =>
        target.kind === "teams"
          ? teamsAnswer
          : target.kind === "queue-rows"
            ? rowsAnswer
            : null,
      );
    const hubTick = resolve(import.meta.dir, "../lib/hub-tick.ts");
    const machineConfig = resolve(import.meta.dir, "../lib/machine-config.ts");
    const probe = async (
      capabilities: readonly string[],
      queues: readonly string[] = ["linear:eng"],
    ) => {
      const w = fixture();
      const hub = signedHub(
        answerTargets,
        [SLUG],
        undefined,
        capabilities,
        queues,
      );
      const entry = join(w.root, "linear-cap.ts");
      writeFileSync(
        entry,
        `const { beginHubTick } = await import(${JSON.stringify(hubTick)});
const { readMachineConfig } = await import(${JSON.stringify(machineConfig)});
const machine = readMachineConfig();
if (!machine.ok) throw new Error(machine.failure.reason);
const tick = await beginHubTick(machine.value);
if (!tick) throw new Error("the enrolled tick is absent");
const teams = await tick.read([{ kind: "teams" }], 0);
const rows = await tick.read([{ kind: "queue-rows", queue: "ENG", assignees: ["u1"], states: ["Todo"] }], 0);
console.log(JSON.stringify({ teams, rows, status: tick.status() }));
`,
      );
      try {
        enroll(w, hub.server.url.origin, hub.fingerprint);
        const result = await w.dispatch([], entry);
        expectSpawnExit(result, 0);
        return {
          out: JSON.parse(result.stdout) as {
            teams: unknown[];
            rows: unknown[];
            status: unknown;
          },
          requests: [...hub.requests],
        };
      } finally {
        await hub.server.stop(true);
      }
    };

    const without = await probe(["report-v1", "read-v1"]);
    expect(without.out.status).toBeUndefined();
    expect(without.out.teams).toEqual([null]);
    expect(without.out.rows).toEqual([null]);
    expect(without.requests).not.toContain("/v1/read");

    const unapproved = await probe(
      ["report-v1", "read-v1", "read-linear-queues-v1"],
      [],
    );
    expect(unapproved.out.status).toBeUndefined();
    expect(unapproved.out.teams).toEqual([null]);
    expect(unapproved.out.rows).toEqual([null]);
    expect(unapproved.requests).not.toContain("/v1/read");

    const withCap = await probe([
      "report-v1",
      "read-v1",
      "read-linear-queues-v1",
    ]);
    expect(withCap.out.status).toBeUndefined();
    expect(withCap.out.teams[0]).toMatchObject({ target: "linear-teams" });
    expect(withCap.out.rows[0]).toMatchObject({ target: "rows:ENG" });
    expect(withCap.requests.filter((p) => p === "/v1/read")).toHaveLength(2);
  }, 90_000);
});
