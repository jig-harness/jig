/**
 * The fall-back share: while a host reads for itself with the hub's count of
 * the hosts that share a service's budget, the dispatcher's share of each
 * window of that service, and the change probes' share, are divided by the
 * count; a service with no count, and a process with none, keep the whole
 * share.
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  budgetGovernor,
  inheritDispatcherShare,
  memoryBudgetStore,
  setDispatcherShare,
  shareForChild,
  TrackerRateLimited,
} from "../outbound/budget.ts";
import {
  currentFallbackCounts,
  FALLBACK_COUNTS_ENV,
  fallbackDivisor,
  setFallbackCounts,
} from "../outbound/fallback-share.ts";
import { withLedgerPath } from "../outbound/ledger.ts";
import {
  admitProbeRequest,
  inProbe,
  setProbeShare,
} from "../outbound/probe-share.ts";
import { closeDatabase } from "../records/db.ts";
import { parseMs } from "../time.ts";

const NOW = parseMs("2026-12-07T10:20:00.000Z");
const RESET = NOW + 1_800_000;
const KEY = "fallback-owner";
const directories: string[] = [];

afterEach(() => {
  setFallbackCounts(null);
  setDispatcherShare(null);
  setProbeShare(null);
  setSystemTime();
  for (const directory of directories.splice(0)) {
    closeDatabase(join(directory, "budget.sqlite"));
    rmSync(directory, { recursive: true, force: true });
  }
});

/** A governor over one record whose `requests` window holds `remaining` of 100, as the process's share sets. */
function seeded(system: string, remaining: number) {
  const store = memoryBudgetStore();
  const governor = budgetGovernor(store, { clock: () => NOW });
  governor.observe(
    KEY,
    { requests: { limit: 100, remaining, resetAt: RESET } },
    NOW,
  );
  // How many requests go before the share (or, with none, the empty window) stops the next one.
  const admitted = (atShare = true): number => {
    let count = 0;
    for (;;) {
      try {
        governor.admit(system, KEY);
        count++;
      } catch (error) {
        if (!(error instanceof TrackerRateLimited)) throw error;
        expect(error.share).toBe(atShare);
        expect(error.resetAt).toBeGreaterThan(NOW);
        return count;
      }
    }
  };
  return { admitted, store };
}

describe("the dispatcher's share while the host reads for itself", () => {
  it("stops a shared budget's reads at the share divided by the count, and pauses until the window allows", () => {
    setDispatcherShare(0.5);
    setFallbackCounts({ forge: 2, tracker: 4 });
    // Half of 100 for the dispatcher, a quarter with two hosts: the record
    // keeps 75, so 25 of the 100 go.
    const github = seeded("GitHub", 100);
    expect(github.admitted()).toBe(25);
    expect(github.store.read(KEY)?.requests.remaining).toBe(75);
    // The tracker's count is the tracker's: an eighth of 100 is 12.5.
    expect(seeded("linear", 100).admitted()).toBe(13);
  });

  it("reads with the whole share with no count, and for a service the hub does not count", () => {
    setDispatcherShare(0.5);
    expect(seeded("GitHub", 100).admitted()).toBe(50);
    setFallbackCounts({ forge: 2 });
    expect(seeded("linear", 100).admitted()).toBe(50);
    expect(seeded("claude", 100).admitted()).toBe(50);
  });

  it("leaves a pass or a person's skill the whole budget", () => {
    setFallbackCounts({ forge: 2 });
    expect(seeded("GitHub", 10).admitted(false)).toBe(10);
  });

  it("hands the counts to a child with the share, which takes them back", () => {
    setDispatcherShare(0.5);
    setFallbackCounts({ forge: 2, tracker: 3 });
    const env = shareForChild();
    expect(env[FALLBACK_COUNTS_ENV]).toBe("forge=2,tracker=3");
    setFallbackCounts(null);
    inheritDispatcherShare(env);
    expect(currentFallbackCounts()).toEqual({ forge: 2, tracker: 3 });
    expect(fallbackDivisor("Jira")).toBe(3);
  });
});

describe("the probes' share while the host reads for itself", () => {
  it("divides the probe share by the count", () => {
    setSystemTime(NOW);
    const dir = mkdtempSync(join(tmpdir(), "jig-fallback-share-"));
    directories.push(dir);
    const request = {
      system: "GitHub",
      owner: KEY,
      window: "complexity",
      label: "GraphQL points",
      allowance: 30,
      now: NOW,
      path: join(dir, "budget.sqlite"),
    };
    withLedgerPath(request.path, () =>
      inProbe(() => {
        setProbeShare(0.1);
        // A GraphQL request costs at least 2 points: 3 of 30 hold it.
        expect(admitProbeRequest(request)).toBeNull();
        // With two hosts, the 1.5 points left of the share do not.
        setFallbackCounts({ forge: 2 });
        const refused = admitProbeRequest(request);
        expect(refused?.code).toBe("rate-limited");
        expect(refused?.reason).toContain("probe_share 0.05 of 30");
        // The tracker's count leaves the forge's share whole.
        setFallbackCounts({ tracker: 2 });
        expect(admitProbeRequest(request)).toBeNull();
      }),
    );
  });
});
