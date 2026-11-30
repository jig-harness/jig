/**
 * A probe whose interval the floor raised says so where a person looks: in
 * the tick's report, and on the dashboard as one host need per probe, which
 * keeps its age while the floor stands and is withdrawn once it does not.
 * A probe that runs as configured says nothing there.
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

describe("a probe the floor slowed", () => {
  it("is said in the tick's report", () => {
    const text = formatReceipt(
      { runId: "r", apply: true, repos: [], probeFloors: [RAISED] } as never,
      "receipt.json",
    );
    expect(text).toContain(
      "change probe forge: configured 1m, floor 432s, installed every 8m: raised, since its floor is 432s",
    );
  });

  it("is one host need on the dashboard, keeping its age, withdrawn once it runs as configured", () => {
    const first = outboundNeeds(
      { quotaRisks: [], failingCallers: [], probeFloors: [RAISED] },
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
      "set change_probe.forge to 8m or more, or raise probe_share",
    );
    const again = outboundNeeds(
      { quotaRisks: [], failingCallers: [], probeFloors: [RAISED] },
      first,
      "2026-11-07T10:05:00.000Z",
    );
    expect(again[0]?.since).toBe("2026-11-07T10:00:00.000Z");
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
      raisedProbes(machine, dir).map((p) => [p.service, p.raised]),
    ).toEqual([["forge", true]]);
  });
});
