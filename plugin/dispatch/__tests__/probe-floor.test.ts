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
  type ProbeSpend,
  probeInterval,
  forgeSpends,
  ownerFloorLines,
  probeIntervals,
  probeLine,
} from "../lib/probe-floor.ts";
import type { MachineConfig } from "../lib/machine-config.ts";
import { SIGNED_IN } from "../lib/change-probe-credentials.ts";

/** A last run of the signed-in account's that cost `points`. */
const signedIn = (points: number, requests = 0) => ({
  [SIGNED_IN]: { points, requests },
});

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
    expect(probeLine(systemd, true)).toBe(
      "change probe linear: configured 1m, floor 432s, installed every 8m: raised, since its floor is 432s (30 requests a run (30 probes on one allowance) against 250 an hour (probe_share 0.1 of 2,500)), 8m in whole minutes",
    );
  });

  it("on cron, installs 432 seconds at 10 minutes, the next interval a crontab line expresses, and says so", () => {
    const floor = floorSeconds(LINEAR_SCOPES, "linear", 0.1);
    const cron = probeInterval("linear", 60_000, floor, "cron");
    expect(cron.minutes).toBe(10);
    expect(cron.raised).toBe(true);
    expect(probeLine(cron, true)).toContain("installed every 10m: raised");
    expect(probeLine(cron, true)).toContain(
      "a crontab line cannot run every 8 minutes, so 10m",
    );
  });

  it("keeps an interval at or above its floor as configured", () => {
    const floor = { seconds: 14.4, binds: "2 GraphQL points a run" };
    const kept = probeInterval("forge", 120_000, floor, "cron");
    expect([kept.minutes, kept.raised]).toEqual([2, false]);
    expect(probeLine(kept, true)).toBe(
      "change probe forge: configured 2m, floor 15s, installed every 2m",
    );
    // A configured span that is not whole minutes rounds up, and is not raised by the floor.
    const rounded = probeInterval("forge", 90_000, floor, "systemd");
    expect([rounded.minutes, rounded.raised]).toEqual([2, false]);
    expect(probeLine(rounded, true)).toContain(
      "an interval is whole minutes, so 90s is 2m",
    );
  });

  it("says a report's probe runs at most that often, since a host keeps an earlier timer until it installs again", () => {
    const floor = floorSeconds(LINEAR_SCOPES, "linear", 0.1);
    expect(
      probeLine(probeInterval("linear", 60_000, floor, "systemd"), false),
    ).toStartWith(
      "change probe linear: configured 1m, floor 432s, targets every 8m: raised",
    );
  });

  it("on cron, says an interval longer than any crontab line runs more often than configured", () => {
    const quiet = { seconds: 14.4, binds: null };
    const long = probeInterval("forge", 24 * 3_600_000, quiet, "cron");
    expect([long.minutes, long.raised]).toEqual([720, false]);
    expect(probeLine(long, true)).toBe(
      "change probe forge: configured 1440m, floor 15s, installed every 720m, since no crontab line runs every 1440 minutes, so it runs more often than configured, at the longest one a crontab line expresses, 720m",
    );
    expect(
      probeInterval("forge", 24 * 3_600_000, quiet, "systemd").why,
    ).toEqual([]);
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

/** A machine file probing the forge, with `fields` over it. */
const machine = (fields: Partial<MachineConfig> = {}) =>
  ({
    changeProbe: true,
    repositories: [
      { path: "/a", stages: ["pickup"], followupSince: null, owner: true },
      { path: "/b", stages: ["rearm"], followupSince: null, owner: true },
    ],
    ...fields,
  }) as MachineConfig;

describe("the forge probe's floor", () => {
  it("keeps the one-minute interval with 1 or 13 pickup repositories and ignores old listing costs", () => {
    for (const count of [1, 13]) {
      const serving = machine({
        serve: [{ name: "me", forge: ["me"], tracker: {} }],
        repositories: Array.from({ length: count }, (_, i) => ({
          path: `/repo-${i}`,
          stages: ["pickup"],
          followupSince: null,
          owner: true,
        })),
      });
      expect(
        probeIntervals(serving, "systemd", signedIn(2, 13)).map((p) => [
          p.minutes,
          p.floorSeconds,
        ]),
      ).toEqual([[1, 14.4]]);
    }
  });

  it("asks a person to look only where the file names an interval under the estimate's floor, not where a run grew", () => {
    const grown = probeIntervals(machine(), "systemd", signedIn(30));
    expect(grown.map((p) => [p.raised, p.needed])).toEqual([[true, false]]);
    const named = machine({
      probeIntervals: { forge: 60_000, linear: null, jira: null },
      probeExplicit: ["forge"],
      probeShare: 0.002,
    });
    // 2 points a run against 10 an hour: a floor of 720 seconds, over the minute named.
    expect(
      probeIntervals(named, "systemd").map((p) => [p.raised, p.needed]),
    ).toEqual([[true, true]]);
    expect(
      probeIntervals({ ...named, probeExplicit: [] }, "systemd").map(
        (p) => p.needed,
      ),
    ).toEqual([false]);
  });

  it("raises the forge's interval once its observed run costs past the share's room for a minute", () => {
    const quiet = probeIntervals(machine(), "systemd");
    expect(quiet.map((p) => [p.service, p.minutes, p.raised])).toEqual([
      ["forge", 1, false],
    ]);
    // 30 points a run: 30 × 3,600 / 500 = 216 seconds, 4 minutes.
    const grown = probeIntervals(machine(), "systemd", signedIn(30));
    expect(grown.map((p) => [p.minutes, p.raised])).toEqual([[4, true]]);
    expect(probeIntervals(machine({ changeProbe: false }), "systemd")).toEqual(
      [],
    );
    const wider = probeIntervals(
      machine({ probeShare: 0.5 }),
      "systemd",
      signedIn(30),
    );
    expect(wider.map((p) => [p.minutes, p.raised])).toEqual([[1, false]]);
  });
});

describe("the forge's floor on a host serving several forge credentials", () => {
  // Alice's run costs 30 points, bob's 60: 216 and 432 seconds on their own allowances.
  const observed = {
    "owner-alice": { points: 30, requests: 0, account: "GitHub account alice" },
    "owner-bob": { points: 60, requests: 0, account: "GitHub account bob" },
  };

  it("computes each quota owner's floor on its own and binds on the largest", () => {
    const spends = forgeSpends(observed);
    expect(spends.map((s) => [s.owner, s.perRun])).toEqual([
      ["owner-alice", 30],
      ["owner-bob", 60],
    ]);
    const floor = floorSeconds(spends, "forge", 0.1);
    // Not 90 points on one allowance (648 seconds): each owner's own.
    expect(floor.seconds).toBe(432);
    expect(floor.binds).toContain(
      "60 GraphQL points a run on GitHub account bob",
    );
    // An owner's cost never falls under the estimate.
    expect(
      forgeSpends({ "owner-carol": { points: 0, requests: 0 } })[0]?.perRun,
    ).toBe(2);
  });

  it("gives each owner's floor beside the interval, and none with one owner", () => {
    const [forge] = probeIntervals(machine(), "systemd", observed);
    expect([forge?.floorSeconds, forge?.minutes]).toEqual([432, 8]);
    expect(forge?.owners?.map((o) => [o.account, o.floorSeconds])).toEqual([
      ["GitHub account alice", 216],
      ["GitHub account bob", 432],
    ]);
    expect(forge === undefined ? [] : ownerFloorLines(forge)).toEqual([
      "  floor for GitHub account alice: 216s (30 GraphQL points a run against 500 an hour (probe_share 0.1 of 5,000))",
      "  floor for GitHub account bob: 432s (60 GraphQL points a run against 500 an hour (probe_share 0.1 of 5,000))",
    ]);
    const [one] = probeIntervals(machine(), "systemd", {
      "owner-alice": observed["owner-alice"],
    });
    expect(one?.owners).toBeUndefined();
    expect(one === undefined ? ["none"] : ownerFloorLines(one)).toEqual([]);
  });
});
