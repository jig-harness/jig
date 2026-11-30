/**
 * The floor under each change probe's interval: a probe's cost per run,
 * summed over every probe on the same allowance, times an hour, over the
 * probe share of that allowance; an interval under it is raised to it in
 * whole minutes, and on cron to the next interval a crontab line expresses,
 * and says so; one at or above it runs as configured.
 */
import { describe, expect, it } from "bun:test";
import {
  CRON_MINUTES,
  cronMinutes,
  floorSeconds,
  forgeSpends,
  type ProbeSpend,
  probeInterval,
  probeIntervals,
} from "../lib/probe-floor.ts";
import type { MachineConfig } from "../lib/machine-config.ts";

/** Thirty Linear scopes on one person's allowance, one request a run each. */
const LINEAR_SCOPES: ProbeSpend[] = Array.from({ length: 30 }, () => ({
  service: "linear",
  owner: "linear:person",
  unit: "requests",
  perRun: 1,
  allowance: 2_500,
}));

describe("the floor under a probe's interval", () => {
  it("sums every probe on one allowance: thirty Linear scopes floor at 432 seconds", () => {
    const floor = floorSeconds(LINEAR_SCOPES, "linear", 0.1);
    expect(floor.seconds).toBe(432);
    expect(floor.binds).toContain(
      "30 requests a run (30 probes on one allowance)",
    );
    expect(floor.binds).toContain("against 250 an hour");
  });

  it("takes the unit that binds, and leaves another owner's spending apart", () => {
    const spends: ProbeSpend[] = [
      {
        service: "linear",
        owner: "a",
        unit: "requests",
        perRun: 1,
        allowance: 2_500,
      },
      {
        service: "linear",
        owner: "a",
        unit: "points",
        perRun: 5,
        allowance: 3_000_000,
      },
      {
        service: "linear",
        owner: "b",
        unit: "requests",
        perRun: 9,
        allowance: 2_500,
      },
    ];
    // Owner a's own requests bind: 1 × 3,600 / 250; b's nine do not join them.
    expect(floorSeconds(spends.slice(0, 2), "linear", 0.1).seconds).toBeCloseTo(
      14.4,
    );
    expect(floorSeconds(spends, "linear", 0.1).seconds).toBeCloseTo(129.6);
    expect(floorSeconds(spends, "forge", 0.1)).toEqual({
      seconds: 0,
      binds: null,
    });
  });

  it("raises a configured interval under its floor to whole minutes, and says so", () => {
    const floor = floorSeconds(LINEAR_SCOPES, "linear", 0.1);
    const systemd = probeInterval("linear", 60_000, floor, "systemd");
    expect([systemd.minutes, systemd.raised]).toEqual([8, true]);
    expect(systemd.note).toBe(
      "change probe linear: configured 1m, floor 432s, installed every 8m: raised, since its floor is 432s (30 requests a run (30 probes on one allowance) against 250 an hour (probe_share 0.1 of 2,500)), 8m in whole minutes",
    );
  });

  it("on cron, installs 432 seconds at 10 minutes, the next interval a crontab line expresses, and says so", () => {
    const floor = floorSeconds(LINEAR_SCOPES, "linear", 0.1);
    const cron = probeInterval("linear", 60_000, floor, "cron");
    expect(cron.minutes).toBe(10);
    expect(cron.raised).toBe(true);
    expect(cron.note).toContain("installed every 10m: raised");
    expect(cron.note).toContain(
      "a crontab line cannot run every 8 minutes, so 10m",
    );
  });

  it("keeps an interval at or above its floor as configured", () => {
    const floor = { seconds: 14.4, binds: "2 GraphQL points a run" };
    const kept = probeInterval("forge", 120_000, floor, "cron");
    expect([kept.minutes, kept.raised]).toEqual([2, false]);
    expect(kept.note).toBe(
      "change probe forge: configured 2m, floor 15s, installed every 2m",
    );
    // A configured span that is not whole minutes rounds up, and is not raised by the floor.
    const rounded = probeInterval("forge", 90_000, floor, "systemd");
    expect([rounded.minutes, rounded.raised]).toEqual([2, false]);
    expect(rounded.note).toContain(
      "an interval is whole minutes, so 90s is 2m",
    );
  });

  it("rounds to the intervals a crontab line expresses", () => {
    expect(
      CRON_MINUTES.every((m) => (m < 60 ? 60 % m === 0 : 1_440 % m === 0)),
    ).toBe(true);
    expect([7, 11, 31, 61, 300].map(cronMinutes)).toEqual([
      10, 12, 60, 120, 360,
    ]);
    expect(cronMinutes(721)).toBe(720);
  });
});

describe("the forge probe's floor", () => {
  const machine = (fields: Partial<MachineConfig> = {}) =>
    ({
      changeProbe: true,
      repositories: [
        { path: "/a", stages: ["pickup"], followupSince: null, owner: true },
        { path: "/b", stages: ["rearm"], followupSince: null, owner: true },
      ],
      ...fields,
    }) as MachineConfig;

  it("estimates the search's points and one listing a pickup repository on a serving host, and takes a run that cost more", () => {
    expect(forgeSpends(machine()).map((s) => [s.unit, s.perRun])).toEqual([
      ["GraphQL points", 2],
      ["core requests", 0],
    ]);
    const serving = machine({
      serve: [{ name: "me", forge: ["me"], tracker: {} }],
    });
    expect(forgeSpends(serving).map((s) => s.perRun)).toEqual([2, 1]);
    expect(
      forgeSpends(serving, { points: 9, requests: 0 }).map((s) => s.perRun),
    ).toEqual([9, 1]);
  });

  it("raises the forge's interval once its observed run costs past the share's room for a minute", () => {
    const quiet = probeIntervals(machine(), "systemd");
    expect(quiet.map((p) => [p.service, p.minutes, p.raised])).toEqual([
      ["forge", 1, false],
    ]);
    // 30 points a run: 30 × 3,600 / 500 = 216 seconds, 4 minutes.
    const grown = probeIntervals(machine(), "systemd", {
      points: 30,
      requests: 0,
    });
    expect(grown.map((p) => [p.minutes, p.raised])).toEqual([[4, true]]);
    expect(probeIntervals(machine({ changeProbe: false }), "systemd")).toEqual(
      [],
    );
    const wider = probeIntervals(machine({ probeShare: 0.5 }), "systemd", {
      points: 30,
      requests: 0,
    });
    expect(wider.map((p) => [p.minutes, p.raised])).toEqual([[1, false]]);
  });
});
