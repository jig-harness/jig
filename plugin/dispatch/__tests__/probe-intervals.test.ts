/**
 * A probe whose interval the floor raised says so in the tick's report. The
 * dashboard raises a host need only for an interval the machine file names
 * under the floor from the design's estimate; it keeps its age while that
 * stands, is withdrawn once it does not, and a probe state that does not
 * read keeps the needs the tick before raised. A probe that runs as
 * configured says nothing there.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineConfig } from "../lib/machine-config.ts";
import { outboundNeeds } from "../lib/outbound-report.ts";
import {
  floorSeconds,
  type ProbeSpend,
  probeInterval,
} from "../lib/probe-floor.ts";
import { raisedProbes } from "../lib/probe-intervals.ts";
import { formatReceipt } from "../lib/report.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const SPEND: ProbeSpend = {
  service: "forge",
  owner: "github",
  unit: "GraphQL points",
  perRun: 60,
  allowance: 5_000,
};
const RAISED = probeInterval(
  "forge",
  60_000,
  floorSeconds([SPEND], "forge", 0.1),
  "systemd",
);
/** The same probe, its interval named in the machine file under the estimate's floor. */
const NAMED = { ...RAISED, needed: true };

describe("a probe the floor slowed", () => {
  it("is said in the tick's report", () => {
    const text = formatReceipt(
      { runId: "r", apply: true, repos: [], probeFloors: [RAISED] } as never,
      "receipt.json",
    );
    expect(text).toContain(
      "change probe forge: configured 1m, floor 432s, runs at most every 8m: raised, since its floor is 432s",
    );
  });

  it("raises no host need where only a run's observed cost raised the floor", () => {
    expect(
      outboundNeeds(
        { quotaRisks: [], failingCallers: [], probeFloors: [RAISED] },
        [],
        "2026-11-07T10:00:00.000Z",
      ),
    ).toEqual([]);
  });

  it("is one host need on the dashboard for a named interval, keeping its age, withdrawn once it runs as configured", () => {
    const first = outboundNeeds(
      { quotaRisks: [], failingCallers: [], probeFloors: [NAMED] },
      [],
      "2026-11-07T10:00:00.000Z",
    );
    expect(first.map((n) => [n.cause, n.repo, n.target, n.title])).toEqual([
      [
        "probe-floor",
        "host",
        "change probe forge",
        "Probe interval raised to its floor",
      ],
    ]);
    expect(first[0]?.reason).toContain(
      "change_probe.forge names is under the floor the design's estimate of a run's cost puts under it; set it to 8m or more, or raise probe_share",
    );
    const again = outboundNeeds(
      { quotaRisks: [], failingCallers: [], probeFloors: [NAMED] },
      first,
      "2026-11-07T10:05:00.000Z",
    );
    expect(again[0]?.since).toBe("2026-11-07T10:00:00.000Z");
    // A tick whose probe state did not read gives no floors, and keeps the need.
    expect(
      outboundNeeds(
        { quotaRisks: [], failingCallers: [] },
        again,
        "2026-11-07T10:07:00.000Z",
      ).map((n) => n.since),
    ).toEqual(["2026-11-07T10:00:00.000Z"]);
    expect(
      outboundNeeds(
        { quotaRisks: [], failingCallers: [], probeFloors: [] },
        again,
        "2026-11-07T10:10:00.000Z",
      ),
    ).toEqual([]);
  });

  it("is found from the forge's last run's cost, and only when the floor raised it", () => {
    const dir = mkdtempSync(join(tmpdir(), "probe-floor-report-"));
    dirs.push(dir);
    const machine = {
      changeProbe: true,
      repositories: [],
    } as unknown as MachineConfig;
    const kept = (points: number) =>
      writeFileSync(
        join(dir, "state.json"),
        JSON.stringify({
          v: 1,
          probedAt: 0,
          updated: {},
          checks: {},
          slugs: {},
          spend: { points, requests: 0 },
        }),
      );
    kept(2);
    expect(raisedProbes(machine, dir)).toEqual([]);
    kept(60);
    expect(
      raisedProbes(machine, dir)?.map((p) => [p.service, p.raised]),
    ).toEqual([["forge", true]]);
    // A state that does not read gives no floors, so the tick keeps the needs before.
    writeFileSync(join(dir, "state.json"), "not json");
    expect(raisedProbes(machine, dir)).toBeUndefined();
  });
});
