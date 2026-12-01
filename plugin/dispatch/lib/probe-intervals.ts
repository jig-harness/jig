/**
 * Each change probe's interval on this host, as install writes it and the
 * tick reports it: the configured interval raised to its floor
 * (`probe-floor.ts`) for this host's scheduler, from the forge's last
 * applied run's cost (`change-probe.ts`) and the Linear scopes the tick
 * recorded (`linear-scopes.ts`).
 */
import { detectScheduler } from "../../runtime/scheduler.ts";
import { currentMs } from "../../shared/time.ts";
import { observedForgeSpends } from "./change-probe.ts";
import { jiraProbeFloors } from "./change-probe-jira.ts";
import { hasJiraProbeScope } from "./jira-probe-scopes.ts";
import {
  linearProbeRoot,
  probeScopes,
  readLinearScopes,
} from "./linear-scopes.ts";
import type { MachineConfig } from "./machine-config.ts";
import {
  JIRA_DEFAULT_PROBE_MS,
  jiraProbeMs,
  linearProbeMs,
} from "./probe-config.ts";
import {
  type ProbeInterval,
  probeInterval,
  probeIntervals,
} from "./probe-floor.ts";
import { answerText } from "./tracker-probe.ts";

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
  includeUndiscoveredJira = false,
): { intervals: ProbeInterval[]; unread: string | null } {
  const scheduler = detectScheduler();
  const observed = observedForgeSpends(dir);
  const kind = scheduler.ok ? scheduler.value : "systemd";
  const intervals = probeIntervals(
    machine,
    kind,
    observed.ok ? observed.value : null,
    linearScopeCount(
      machine,
      dir === undefined ? undefined : linearProbeRoot(dir),
    ),
  );
  let unread = observed.ok ? null : observed.failure.reason;
  const jira = jiraProbeMs(machine);
  try {
    const discovered = jira === null ? null : hasJiraProbeScope(machine);
    if (discovered?.ok === false) unread ??= discovered.failure.reason;
    if (
      jira !== null &&
      (includeUndiscoveredJira || (discovered?.ok === true && discovered.value))
    ) {
      const {
        observed: floor,
        estimate,
        unread: jiraUnread,
      } = jiraProbeFloors(machine);
      unread ??= jiraUnread;
      intervals.push({
        ...probeInterval("jira", jira, floor, kind),
        needed:
          machine.probeExplicit?.includes("jira") === true &&
          estimate.seconds * 1000 > jira,
      });
    }
  } catch (error) {
    unread ??= answerText(error);
    if (jira !== null && includeUndiscoveredJira)
      intervals.push(
        probeInterval(
          "jira",
          jira,
          {
            seconds: JIRA_DEFAULT_PROBE_MS / 1000,
            binds: "a Jira hourly quota has yet to be observed",
          },
          kind,
        ),
      );
  }
  return {
    intervals,
    unread,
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
