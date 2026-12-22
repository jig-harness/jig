// Scope: what Fleet Health may claim from the viewer's health evidence. A
// missing field stays unknown here, so no view can show it as zero or healthy.
import type {
  HostCapacityEntry,
  ViewerHealthSummary,
  ViewerRowUpdate,
} from "@jig/protocol/contract";

const second = 1_000;
const minute = 60 * second;
const hour = 60 * minute;
const day = 24 * hour;

const count = new Intl.NumberFormat();

/** A reported number. An omitted one reads as not reported, never as zero. */
export function reported(value: number | null | undefined): string {
  return value == null ? "Not reported" : count.format(value);
}

/** A measured duration in its two largest units. */
export function duration(ms: number): string {
  const seconds = Math.round(ms / second);
  if (seconds < 1) return `${Math.round(ms)}ms`;
  if (seconds < 60) return `${seconds}s`;
  const units = [
    [day / second, "d", hour / second, "h"],
    [hour / second, "h", minute / second, "m"],
    [minute / second, "m", 1, "s"],
  ] as const;
  for (const [size, name, part, partName] of units) {
    if (seconds < size) continue;
    const rest = Math.floor((seconds % size) / part);
    const whole = `${Math.floor(seconds / size)}${name}`;
    return rest ? `${whole} ${rest}${partName}` : whole;
  }
  return `${seconds}s`;
}

/** An age or a wait in its largest unit, rounded by the caller's direction. */
function span(ms: number, round: (value: number) => number): string {
  if (ms < minute) return "<1m";
  if (round(ms / minute) < 60) return `${round(ms / minute)}m`;
  if (round(ms / hour) < 24) return `${round(ms / hour)}h`;
  return `${round(ms / day)}d`;
}

/** Say "ago" only where no label or column header names the time. */
export function age(sinceMs: number, now: number): string {
  return span(Math.max(0, now - sinceMs), Math.floor);
}

export function wait(untilMs: number, now: number): string {
  return span(Math.max(0, untilMs - now), Math.ceil);
}

type Holds = NonNullable<ViewerHealthSummary["hubCircuitBreakers"]>;
export type Hold = Holds["holds"][number];
export type HoldTiming = { text: string; stale: boolean };

/** When the Hub next acts on a hold. Elapsed time never implies recovery. */
export function holdTiming(hold: Hold, now: number, live: boolean): HoldTiming {
  const { recovery } = hold;
  if (recovery.state === "operator")
    return { text: "Waiting for an operator", stale: !live };
  const probing = recovery.state === "half-open";
  const due = probing ? recovery.probeExpiresAtMs : recovery.nextProbeAtMs;
  if (now >= due) {
    return {
      text: probing
        ? "Probe window ended. Result unknown."
        : "Probe was due. Result unknown.",
      stale: true,
    };
  }
  return {
    text: probing
      ? `Probe running. Its window ends in ${wait(due, now)}.`
      : `Next probe in ${wait(due, now)}`,
    stale: !live,
  };
}

/** The next moment a hold's displayed timing stops being current. */
export function nextHoldDeadline(
  health: ViewerHealthSummary | undefined,
  now: number,
): number | undefined {
  let next: number | undefined;
  for (const { recovery } of health?.hubCircuitBreakers?.holds ?? []) {
    if (recovery.state === "operator") continue;
    const due =
      recovery.state === "half-open"
        ? recovery.probeExpiresAtMs
        : recovery.nextProbeAtMs;
    if (due > now && (next === undefined || due < next)) next = due;
  }
  return next;
}

/** Whether a hold's probe deadline passed without a newer health report. */
export function holdRefreshDue(
  health: ViewerHealthSummary | undefined,
  now: number,
): boolean {
  for (const { recovery } of health?.hubCircuitBreakers?.holds ?? []) {
    if (recovery.state === "operator") continue;
    const due =
      recovery.state === "half-open"
        ? recovery.probeExpiresAtMs
        : recovery.nextProbeAtMs;
    if (now >= due) return true;
  }
  return false;
}

/** What the hold evidence establishes when it lists no holds. */
export function emptyHolds(holds: Holds | undefined, live: boolean): string {
  if (!holds) return "Hold state unknown.";
  if (!holds.complete) return "No holds listed, but the list is incomplete.";
  return live ? "No active holds." : "No active holds at the last report.";
}

/** Whether the host's current load is known, beyond its last report. */
export function loadKnown(host: HostCapacityEntry): boolean {
  return host.status !== "offline" && host.status !== "revoked";
}

/** Whether a host's slots count toward what can be used now. */
export function takesWork(host: HostCapacityEntry): boolean {
  return (
    host.totalSlots !== null && loadKnown(host) && host.status !== "quarantined"
  );
}

/** A sum with how many hosts reported it. Zero reporters means unknown. */
export type Tally = { sum: number; hosts: number };
export interface FleetTotals {
  readonly hosts: number;
  readonly excluded: number;
  readonly usedSlots: number;
  readonly totalSlots: number;
  readonly tokens: Readonly<Record<TokenField, Tally>>;
}

export const tokenFields = [
  ["inputTokens", "Input tokens"],
  ["outputTokens", "Output tokens"],
  ["cacheReadTokens", "Cache reads"],
  ["cacheWriteTokens", "Cache writes"],
] as const;
export type TokenField = (typeof tokenFields)[number][0];

/** Totals over full host entries. Only a viewer of the whole fleet gets them. */
export function fleetTotals(hosts: readonly HostCapacityEntry[]): FleetTotals {
  const counted = hosts.filter(takesWork);
  const tally = (field: TokenField): Tally => {
    const values = hosts.flatMap(
      (host) => host.metrics24h?.tokenSummary?.[field] ?? [],
    );
    return {
      sum: values.reduce((total, value) => total + value, 0),
      hosts: values.length,
    };
  };
  return {
    hosts: hosts.length,
    excluded: hosts.length - counted.length,
    usedSlots: counted.reduce(
      (total, host) => total + (host.usedSlots ?? 0),
      0,
    ),
    totalSlots: counted.reduce(
      (total, host) => total + (host.totalSlots ?? 0),
      0,
    ),
    tokens: {
      inputTokens: tally("inputTokens"),
      outputTokens: tally("outputTokens"),
      cacheReadTokens: tally("cacheReadTokens"),
      cacheWriteTokens: tally("cacheWriteTokens"),
    },
  };
}

export function tallyText(tally: Tally, hosts: number): string {
  if (tally.hosts === 0) return "Not reported";
  const sum = count.format(tally.sum);
  return tally.hosts === hosts
    ? sum
    : `${sum} from ${tally.hosts} of ${hosts} machines`;
}

/** A host that reported and then stopped calling. A paused host still calls,
 * and a removed one says so, so neither is silent. */
export const isSilent = (host: HostCapacityEntry): boolean =>
  host.status === "offline" && host.lastSeenAtMs > 0;

/** The results waiting for approval that only this host can publish. */
export function heldResults(
  rows: Iterable<ViewerRowUpdate>,
  hostId: string,
): ViewerRowUpdate[] {
  return [...rows].filter(
    (row) => row.hostId === hostId && row.approvalAskedAtMs !== undefined,
  );
}
