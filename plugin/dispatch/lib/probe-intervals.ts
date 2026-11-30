/**
 * Each change probe's interval on this host, as install writes it and the
 * tick reports it: the configured interval raised to its floor
 * (`probe-floor.ts`) for this host's scheduler, from the forge's last
 * applied run's cost (`change-probe.ts`).
 */
import { detectScheduler } from "../../runtime/scheduler.ts";
import { observedForgeSpend } from "./change-probe.ts";
import type { MachineConfig } from "./machine-config.ts";
import { type ProbeInterval, probeIntervals } from "./probe-floor.ts";

/** Each running probe's interval here; a platform with no scheduler Jig writes for reads as systemd's whole minutes. */
export function hostProbeIntervals(
  machine: MachineConfig,
  dir?: string,
): ProbeInterval[] {
  const scheduler = detectScheduler();
  return probeIntervals(
    machine,
    scheduler.ok ? scheduler.value : "systemd",
    observedForgeSpend(dir),
  );
}

/** The probes whose interval the floor raised, for the tick's report and the dashboard; none when every one runs as configured. */
export function raisedProbes(
  machine: MachineConfig,
  dir?: string,
): ProbeInterval[] {
  return hostProbeIntervals(machine, dir).filter((p) => p.raised);
}
