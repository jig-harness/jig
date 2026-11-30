/**
 * The probe share at the forge client's boundary: a change probe's request
 * is recorded under the caller `probe` and its query's name, and admitted
 * after the forge's hold and the dispatcher's floor against the probes' own
 * share of the window, counted from the probe rows of the clock hour; one
 * that would pass it is refused until the next hour with nothing sent. A
 * request that is not a probe's spends no part of the share.
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budgetGovernor, memoryBudgetStore } from "../outbound/budget.ts";
import type { OutboundFailure } from "../outbound/failure.ts";
import {
  forgeAnswerOf,
  githubCredential,
  setForgeGovernor,
} from "../outbound/github-budget.ts";
import { ghRunFailure } from "../outbound/github.ts";
import { ledgerReport, withLedgerPath } from "../outbound/ledger.ts";
import {
  inProbe,
  PROBE_CALLER,
  probeShareRefusal,
  setProbeShare,
} from "../outbound/probe-share.ts";
import { closeDatabase } from "../records/db.ts";
import { isoFromMs, parseMs } from "../time.ts";
import { traceGhRunner } from "../trace.ts";

interface Run {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  held?: OutboundFailure;
}

const ENV = { GH_TOKEN: "probe-share-token" };
const KEY = githubCredential(ENV);
const NOW = parseMs("2026-11-07T10:20:00.000Z");
const directories: string[] = [];
const databases: string[] = [];

afterEach(() => {
  setForgeGovernor(null);
  setProbeShare(null);
  setSystemTime();
  for (const path of databases.splice(0)) closeDatabase(path);
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function databasePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-probe-share-"));
  directories.push(dir);
  const path = join(dir, "budget.sqlite");
  databases.push(path);
  return path;
}

/** A forge whose every GraphQL answer reports `cost` points, counting what it was asked to run. */
function forge(cost: number) {
  const sent: string[][] = [];
  const runner = traceGhRunner<
    Run,
    { env?: Record<string, string>; timeoutSec?: number }
  >(
    async (argv) => {
      sent.push(argv);
      const head = `HTTP/2.0 200 OK\nX-Ratelimit-Limit: 5000\nX-Ratelimit-Remaining: 4000\nX-Ratelimit-Resource: graphql\nX-Ratelimit-Reset: ${Math.floor(NOW / 1000) + 1800}\n\n`;
      return {
        code: 0,
        stdout: `${argv.includes("--include") ? head : ""}{"data":{"rateLimit":{"cost":${cost},"remaining":4000}}}`,
        stderr: "",
        timedOut: false,
      };
    },
    () => 10,
    { env: ENV },
    (failure) => ({
      code: 1,
      stdout: "",
      stderr: `${failure.reason}\n`,
      timedOut: false,
      held: failure,
    }),
  );
  const search = () =>
    runner(
      [
        "api",
        "graphql",
        "-f",
        "query=query ChangeProbe { rateLimit { cost } }",
      ],
      {
        env: ENV,
      },
    );
  const rateLimit = () => runner(["api", "rate_limit"], { env: ENV });
  return { search, rateLimit, sent };
}

describe("the probe share", () => {
  it("admits a request while the hour's probe spending and its cost stay inside the share, and refuses one that would pass it until the next hour", () => {
    const at = {
      system: "GitHub",
      owner: KEY,
      window: "complexity",
      label: "GraphQL points",
      allowance: 5_000,
      share: 0.1,
      now: NOW,
    };
    expect(probeShareRefusal({ ...at, spent: 498, cost: 2 })).toBeNull();
    const refused = probeShareRefusal({ ...at, spent: 499, cost: 2 });
    expect(refused?.code).toBe("rate-limited");
    expect(refused?.until).toBe(parseMs("2026-11-07T11:00:00.000Z"));
    expect(refused?.quota).toEqual({ system: "GitHub", share: true });
    expect(refused?.reason).toContain(
      "the change probes' share of GitHub's GraphQL points is spent: 499 of 500 this hour (probe_share 0.1 of 5,000)",
    );
  });

  it("records a probe's requests under the caller probe and its query's name, and refuses the one over the share with nothing sent", async () => {
    setSystemTime(NOW);
    const path = databasePath();
    setForgeGovernor(
      budgetGovernor(memoryBudgetStore(), { share: () => null }),
      null,
      false,
    );
    const gh = forge(200);
    await withLedgerPath(path, async () => {
      // 200, then 400 of the 500 the share allows; a third would pass it.
      for (let i = 0; i < 3; i++) await inProbe(() => gh.search());
      expect(gh.sent).toHaveLength(2);
      const refused = await inProbe(() => gh.search());
      const failure = ghRunFailure(refused);
      expect(failure?.code).toBe("rate-limited");
      expect(failure?.until).toBe(parseMs("2026-11-07T11:00:00.000Z"));
      expect(failure?.reason).toContain(
        `clears at ${isoFromMs(failure?.until ?? 0)}`,
      );
      // A request that is not a probe's spends none of the share.
      await gh.search();
      expect(gh.sent).toHaveLength(3);
    });
    const rows = ledgerReport({ path, since: NOW - 60_000, until: NOW });
    const probes = rows.rows.filter((r) => r.caller === PROBE_CALLER);
    expect(
      probes.map((r) => [r.operation, r.requests, r.cost, r.window]),
    ).toEqual([["ChangeProbe", 2, 400, "complexity"]]);
    expect(probes[0]?.failures).toEqual({ "rate-limited": 2 });
    expect(
      rows.rows.some((r) => r.caller !== PROBE_CALLER && r.cost === 200),
    ).toBe(true);
  });

  it("follows the share the process sets", async () => {
    setSystemTime(NOW);
    setProbeShare(0.02);
    setForgeGovernor(
      budgetGovernor(memoryBudgetStore(), { share: () => null }),
      null,
      false,
    );
    const gh = forge(60);
    await withLedgerPath(databasePath(), async () => {
      // 60, then 60 + 60 would pass the 100 points of a 0.02 share.
      for (let i = 0; i < 2; i++) await inProbe(() => gh.search());
    });
    expect(gh.sent).toHaveLength(1);
  });

  it("asks the forge's hold first: a held credential is refused for the hold, not the share", async () => {
    setSystemTime(NOW);
    const store = memoryBudgetStore();
    const governor = budgetGovernor(store, { share: () => null });
    governor.observe(
      KEY,
      forgeAnswerOf(
        ["api", "graphql"],
        null,
        "",
        {
          code: "rate-limited",
          reason: "secondary rate limit",
          until: NOW + 120_000,
        },
        NOW,
      ),
    );
    setForgeGovernor(governor, null, false);
    const gh = forge(1);
    const held = await withLedgerPath(databasePath(), () =>
      inProbe(() => gh.search()),
    );
    expect(gh.sent).toHaveLength(0);
    const failure = ghRunFailure(held);
    expect(failure?.code).toBe("rate-limited");
    expect(failure?.reason).not.toContain("change probes' share");
  });

  it("refuses a probe request whose hour of spending cannot be read, never taking the share as unspent", async () => {
    setSystemTime(NOW);
    setForgeGovernor(
      budgetGovernor(memoryBudgetStore(), { share: () => null }),
      null,
      false,
    );
    const path = databasePath();
    writeFileSync(path, "not a database");
    const gh = forge(1);
    const refused = await withLedgerPath(path, () =>
      inProbe(() => gh.search()),
    );
    expect(gh.sent).toHaveLength(0);
    const failure = ghRunFailure(refused);
    expect(failure?.code).toBe("rate-limited");
    expect(failure?.until).toBe(parseMs("2026-11-07T11:00:00.000Z"));
    expect(failure?.reason).toContain(
      "the change probes' spending of GitHub's GraphQL points this hour cannot be read",
    );
  });

  it("never refuses a route that spends no limit, however spent the share", async () => {
    setSystemTime(NOW);
    setProbeShare(0.0001);
    setForgeGovernor(
      budgetGovernor(memoryBudgetStore(), { share: () => null }),
      null,
      false,
    );
    const gh = forge(1);
    await withLedgerPath(databasePath(), async () => {
      // Half a point an hour: a search, at least a point, is refused.
      await inProbe(() => gh.search());
      expect(gh.sent).toHaveLength(0);
      await inProbe(() => gh.rateLimit());
    });
    expect(gh.sent).toHaveLength(1);
    expect(gh.sent[0]?.slice(0, 2)).toEqual(["api", "rate_limit"]);
  });
});
