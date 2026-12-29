/**
 * The floor under each change probe's interval: the smallest interval at
 * which its requests stay inside the probe share
 * ([design/outbound-calls.md § Probes in the budget](../../../design/outbound-calls.md#probes-in-the-budget)).
 *
 * A probe spends, each run, some amount of one or more units against a
 * quota owner's allowance (`ProbeSpend`). For each unit, the floor is the
 * cost per run of every probe spending that unit on that owner, summed,
 * times 3,600 seconds, over the probe share of the unit's hourly allowance;
 * a probe's floor is the largest over its units, the one that binds. Thirty
 * Linear scopes of one request a run on one allowance of 2,500 requests an
 * hour, at a share of 0.1, floor at 30 × 3,600 / 250 = 432 seconds.
 *
 * An interval is whole minutes, so the floor rounds up to one; where the
 * scheduler is cron it rounds further up to an interval a crontab line
 * expresses: one that divides an hour, or a whole number of hours that
 * divides a day (`runtime/scheduler.ts`). A configured interval under its
 * floor is raised to it and the result says so; it is never refused.
 *
 * What a run costs is its observed one where a run was seen (the forge's
 * probe keeps its last applied run's cost in its state, every page it read
 * counted), never below the estimate this module states, so a run that
 * grows past its estimate raises the floor from the next run.
 *
 * The forge's probe runs once for each forge credential the host serves
 * (`change-probe-credentials.ts`), each run on its quota owner's allowance,
 * so it keeps each owner's last cost and spends one `ProbeSpend` per owner:
 * each owner's floor is its own, and the probe's is the largest of them.
 */
import type { MachineConfig } from "./machine-config.ts";
import {
  forgeProbeMs,
  linearProbeMs,
  type ProbeService,
} from "./probe-config.ts";
import { DEFAULT_PROBE_SHARE } from "../../shared/outbound/probe-share.ts";
import {
  LINEAR_HOURLY_POINTS,
  LINEAR_HOURLY_REQUESTS,
} from "../../skills/do-item/scripts/lib/tracker/linear-transport.ts";

/** The scheduler a probe's job is written for. */
export type SchedulerKind = "systemd" | "launchd" | "cron";

/** What one probe spends each run in one unit, against whose allowance. */
export interface ProbeSpend {
  service: ProbeService;
  /** The allowance's owner: probes naming the same owner and unit spend one allowance. */
  owner: string;
  /** Whose allowance the owner's is, for a person; absent where the service has one owner. */
  account?: string;
  /** The unit, as a person reads it (`GraphQL points`). */
  unit: string;
  perRun: number;
  /** The unit's hourly allowance. */
  allowance: number;
}

/** The floor of `service` in seconds, and the spending that binds it; 0 and `null` for a service that spends nothing. */
export function floorSeconds(
  spends: readonly ProbeSpend[],
  service: ProbeService,
  share: number,
): { seconds: number; binds: string | null } {
  let seconds = 0;
  let binds: string | null = null;
  const forService = spends.filter((s) => s.service === service);
  const owners = new Set(forService.map((s) => s.owner)).size;
  for (const own of forService) {
    const together = spends.filter(
      (s) => s.owner === own.owner && s.unit === own.unit,
    );
    const perRun = together.reduce((sum, s) => sum + s.perRun, 0);
    const room = share * own.allowance;
    if (perRun <= 0 || room <= 0) continue;
    const floor = (perRun * 3_600) / room;
    if (floor <= seconds) continue;
    seconds = floor;
    binds = `${n(perRun)} ${own.unit} a run${together.length > 1 ? ` (${together.length} probes on one allowance)` : ""}${owners > 1 && own.account !== undefined ? ` on ${own.account}` : ""} against ${n(room)} an hour (probe_share ${share} of ${n(own.allowance)})`;
  }
  return { seconds, binds };
}

/** The intervals a crontab line expresses, in minutes: those that divide an hour, then whole hours that divide a day. */
export const CRON_MINUTES: readonly number[] = [
  1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60, 120, 180, 240, 360, 480, 720,
];

/** The smallest interval a crontab line expresses at or above `minutes`; the longest one, 12 hours, where none is. */
export function cronMinutes(minutes: number): number {
  return CRON_MINUTES.find((m) => m >= minutes) ?? 720;
}

/** A probe's interval: the one configured, its floor, and the one its job runs at. */
export interface ProbeInterval {
  service: ProbeService;
  configuredMs: number;
  floorSeconds: number;
  /** What binds the floor; `null` for a probe that spends nothing. */
  binds: string | null;
  /** The interval installed, in whole minutes. */
  minutes: number;
  /** Whether the floor, or the cron rounding above it, put the installed interval above the configured one in whole minutes. */
  raised: boolean;
  /** Why the interval differs from the one configured, each reason a clause; empty when it does not. */
  why: string[];
  /**
   * Whether a person should look: the machine file names this service's
   * interval and the floor from the design's estimate, not a run's
   * observed cost, is above it. A floor raised only by a run that grew is
   * the report's to say, and comes and goes with the runs.
   */
  needed: boolean;
  /**
   * Each quota owner's own floor, where the probe spends more than one
   * owner's allowance (the forge's, on a host serving several forge
   * credentials); absent with one.
   */
  owners?: OwnerFloor[];
}

/** One quota owner's floor under a probe's interval. */
export interface OwnerFloor {
  /** Whose allowance, for a person. */
  account: string;
  floorSeconds: number;
  binds: string | null;
}

/**
 * What a person reads of `p`: the configured interval, the floor and the
 * interval, and why it differs. Install's own output says the interval it
 * `installed`; a report gives it as the target, since a host keeps the timer an
 * earlier install wrote until it installs again.
 */
export function probeLine(p: ProbeInterval, installed: boolean): string {
  const head = `change probe ${p.service}: configured ${span(p.configuredMs)}, floor ${Math.ceil(p.floorSeconds)}s, ${installed ? "installed every" : "targets every"} ${p.minutes}m`;
  return p.why.length === 0
    ? head
    : `${head}${p.raised ? ": raised" : ""}, since ${p.why.join("; ")}`;
}

/** What a person reads of each quota owner's floor under `p`, a line each; none where it spends one owner's allowance. */
export function ownerFloorLines(p: ProbeInterval): string[] {
  return (p.owners ?? []).map(
    (o) =>
      `  floor for ${o.account}: ${Math.ceil(o.floorSeconds)}s${o.binds === null ? "" : `: ${o.binds}`}`,
  );
}

/** `ms` as a person reads a configured interval. */
function span(ms: number): string {
  return ms % 60_000 === 0 ? `${ms / 60_000}m` : `${ms / 1000}s`;
}

function n(value: number): string {
  return (Math.round(value * 100) / 100).toLocaleString("en-US");
}

/** The interval `service`'s job runs at, from the configured one, its floor and the scheduler. */
export function probeInterval(
  service: ProbeService,
  configuredMs: number,
  floor: { seconds: number; binds: string | null },
  scheduler: SchedulerKind,
): ProbeInterval {
  const configured = Math.max(1, Math.ceil(configuredMs / 60_000));
  const floorMinutes = Math.max(1, Math.ceil(floor.seconds / 60));
  const whole = Math.max(configured, floorMinutes);
  const minutes = scheduler === "cron" ? cronMinutes(whole) : whole;
  const why: string[] = [];
  if (configuredMs % 60_000 !== 0)
    why.push(
      `an interval is whole minutes, so ${span(configuredMs)} is ${configured}m`,
    );
  if (floorMinutes > configured)
    why.push(
      `its floor is ${Math.ceil(floor.seconds)}s${floor.binds === null ? "" : ` (${floor.binds})`}, ${floorMinutes}m in whole minutes`,
    );
  if (minutes > whole)
    why.push(
      `a crontab line cannot run every ${whole} minutes, so ${minutes}m`,
    );
  if (minutes < configured)
    why.push(
      `no crontab line runs every ${whole} minutes, so it runs more often than configured, at the longest one a crontab line expresses, ${minutes}m`,
    );
  else if (minutes < whole)
    why.push(
      `no crontab line runs every ${whole} minutes, so it runs at the longest one, ${minutes}m, under its floor, and the probe share refuses what passes it`,
    );
  return {
    service,
    configuredMs,
    floorSeconds: floor.seconds,
    binds: floor.binds,
    minutes,
    raised: minutes > configured,
    why,
    needed: false,
  };
}

/** The GraphQL points one run of the forge's combined search costs, measured on a host (design/outbound-calls.md, What one run costs). */
export const FORGE_SEARCH_POINTS = 2;
/** GitHub's hourly allowance for a user, of GraphQL points. */
const GITHUB_HOURLY_ALLOWANCE = 5_000;

/** What the forge's last applied run spent on one quota owner's allowance, from its kept state. */
export interface ObservedForgeSpend {
  points: number;
  requests: number;
  /** Whose allowance, for a person; absent from older state. */
  account?: string;
}

/** What the forge's last applied run spent, by quota owner key; absent before any. */
export type ObservedForgeSpends = Record<string, ObservedForgeSpend>;

/**
 * The probe spends GraphQL points: one spending for each quota owner its
 * last applied run read with, each at least the estimate; the estimate on
 * one owner before any run. Older probe states also record REST listing
 * costs.
 */
export function forgeSpends(
  observed?: ObservedForgeSpends | null,
): ProbeSpend[] {
  const owners = Object.entries(observed ?? {});
  if (owners.length === 0)
    return [
      {
        service: "forge",
        owner: "github",
        unit: "GraphQL points",
        perRun: FORGE_SEARCH_POINTS,
        allowance: GITHUB_HOURLY_ALLOWANCE,
      },
    ];
  return owners.map(([owner, spent]) => ({
    service: "forge",
    owner,
    ...(spent.account === undefined ? {} : { account: spent.account }),
    unit: "GraphQL points",
    perRun: Math.max(FORGE_SEARCH_POINTS, spent.points),
    allowance: GITHUB_HOURLY_ALLOWANCE,
  }));
}

/** Each owner's own floor, where `spends` holds more than one owner's; `undefined` with one. */
function ownerFloors(
  spends: readonly ProbeSpend[],
  share: number,
): OwnerFloor[] | undefined {
  if (spends.length < 2) return undefined;
  return spends.map((spend) => {
    const floor = floorSeconds([spend], spend.service, share);
    return {
      account: spend.account ?? spend.owner,
      floorSeconds: floor.seconds,
      binds: floor.binds,
    };
  });
}

/** Linear's requests and complexity points for one scope's request (design/outbound-calls.md, What one run costs: derived, not yet measured). */
const LINEAR_SCOPE_REQUESTS = 1;
const LINEAR_SCOPE_POINTS = 5;

/**
 * What the Linear probe spends each run: one request a scope, at least one
 * scope. Every scope is counted on one allowance, as Linear keeps one for a
 * user's keys, which bounds a host whose scopes share a user.
 */
export function linearSpends(scopes: number): ProbeSpend[] {
  const n = Math.max(1, scopes);
  return [
    {
      service: "linear",
      owner: "linear",
      unit: "requests",
      perRun: n * LINEAR_SCOPE_REQUESTS,
      allowance: LINEAR_HOURLY_REQUESTS,
    },
    {
      service: "linear",
      owner: "linear",
      unit: "complexity points",
      perRun: n * LINEAR_SCOPE_POINTS,
      allowance: LINEAR_HOURLY_POINTS,
    },
  ];
}

/**
 * Each running probe's interval on this host: the forge's while it is on,
 * and Linear's while it is on and `linearScopes` is not `null`, the scopes
 * it asks (`probe-intervals.ts` says when it runs).
 */
export function probeIntervals(
  machine: MachineConfig,
  scheduler: SchedulerKind,
  observed?: ObservedForgeSpends | null,
  linearScopes: number | null = null,
): ProbeInterval[] {
  const share = machine.probeShare ?? DEFAULT_PROBE_SHARE;
  const explicit = machine.probeExplicit ?? [];
  const intervals: ProbeInterval[] = [];
  const forge = forgeProbeMs(machine);
  if (forge !== null) {
    const spends = forgeSpends(observed);
    const floor = floorSeconds(spends, "forge", share);
    const estimate = floorSeconds(forgeSpends(), "forge", share);
    const owners = ownerFloors(spends, share);
    intervals.push({
      ...probeInterval("forge", forge, floor, scheduler),
      needed: explicit.includes("forge") && estimate.seconds * 1000 > forge,
      ...(owners === undefined ? {} : { owners }),
    });
  }
  const linear = linearProbeMs(machine);
  if (linear !== null && linearScopes !== null) {
    const floor = floorSeconds(linearSpends(linearScopes), "linear", share);
    intervals.push({
      ...probeInterval("linear", linear, floor, scheduler),
      needed: explicit.includes("linear") && floor.seconds * 1000 > linear,
    });
  }
  return intervals;
}
