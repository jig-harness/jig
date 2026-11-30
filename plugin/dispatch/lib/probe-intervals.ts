/**
 * Each change probe's interval on this host, as install writes it and the
 * tick reports it: the configured interval raised to its floor
 * (`probe-floor.ts`) for this host's scheduler, from the forge's last
 * applied run's cost (`change-probe.ts`).
 */
import { detectScheduler } from "../../runtime/scheduler.ts";
import { observedForgeSpends } from "./change-probe.ts";
import type { MachineConfig } from "./machine-config.ts";
import { type ProbeInterval, probeIntervals } from "./probe-floor.ts";

/**
 * Each running probe's interval here, and why the forge's last run's cost
 * did not read (`null` when it did, or when there was none): the floor is
 * then the estimate's. A platform with no scheduler Jig writes for reads as
 * systemd's whole minutes.
 */
export function hostProbeIntervals(
  machine: MachineConfig,
  dir?: string,
): { intervals: ProbeInterval[]; unread: string | null } {
  const scheduler = detectScheduler();
  const observed = observedForgeSpends(dir);
  return {
    intervals: probeIntervals(
      machine,
      scheduler.ok ? scheduler.value : "systemd",
      observed.ok ? observed.value : null,
    ),
    unread: observed.ok ? null : observed.failure.reason,
  };
}

/**
 * The probes whose interval the floor raised, or that a person should look
 * at, for the tick's report and the dashboard; `undefined` when the last
 * run's cost did not read, so the needs the tick before raised are kept.
 */
export function raisedProbes(
  machine: MachineConfig,
  dir?: string,
): ProbeInterval[] | undefined {
  const host = hostProbeIntervals(machine, dir);
  if (host.unread !== null) return undefined;
  return host.intervals.filter((p) => p.raised || p.needed);
}
