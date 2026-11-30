/**
 * Each change probe's interval on this host, as install writes it and the
 * tick reports it: the configured interval raised to its floor
 * (`probe-floor.ts`) for this host's scheduler, from the forge's last
 * applied run's cost (`change-probe.ts`) and the Linear scopes the tick
 * recorded (`linear-scopes.ts`).
 */
import { detectScheduler } from "../../runtime/scheduler.ts";
import { currentMs } from "../../shared/time.ts";
import { observedForgeSpend } from "./change-probe.ts";
import {
  linearProbeRoot,
  probeScopes,
  readLinearScopes,
} from "./linear-scopes.ts";
import type { MachineConfig } from "./machine-config.ts";
import { linearProbeMs } from "./probe-config.ts";
import { type ProbeInterval, probeIntervals } from "./probe-floor.ts";

/**
 * How many Linear scopes the Linear probe asks on this host, or `null` when
 * it does not run here: it runs while its interval is on and the machine
 * file serves a person with a Linear identity or the tick recorded a Linear
 * scope for a repository it dispatches. A register that does not read
 * counts no scope.
 */
export function linearScopeCount(
  machine: MachineConfig,
  dir: string = linearProbeRoot(),
  now: number = currentMs(),
): number | null {
  if (linearProbeMs(machine) === null) return null;
  const register = readLinearScopes(dir);
  const dispatched = machine.repositories
    .filter((r) => r.stages.length > 0)
    .map((r) => r.path);
  const scopes = register.ok
    ? probeScopes(register.value, dispatched, now).length
    : 0;
  const serves = (machine.serve ?? []).some(
    (person) => person.tracker.linear !== undefined,
  );
  return scopes > 0 || serves ? scopes : null;
}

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
  const observed = observedForgeSpend(dir);
  return {
    intervals: probeIntervals(
      machine,
      scheduler.ok ? scheduler.value : "systemd",
      observed.ok ? observed.value : null,
      linearScopeCount(
        machine,
        dir === undefined ? undefined : linearProbeRoot(dir),
      ),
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
