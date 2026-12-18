/**
 * The machine file's change-probe settings: `change_probe`, which services'
 * probes run and how often, and `probe_share`, the part of each limit's
 * hourly allowance the probes together may spend.
 *
 * ```yaml
 * change_probe: true            # every service at its default; false: none
 * change_probe:                 # or each service, a duration or false;
 *   forge: 2m                   # a service left out runs at its default
 *   linear: false
 * probe_share: 0.1
 * ```
 *
 * The services are `PROBE_SERVICES`; a name outside them is refused, naming
 * it. The forge's probe (`change-probe.ts`), Linear's
 * (`change-probe-linear.ts`) and Jira's (`change-probe-jira.ts`) run, each
 * on a timer of its own. A configured interval is what a person
 * asks for: install raises one under its floor (`probe-floor.ts`), never
 * refuses it.
 */
import { isMapping } from "../../shared/config-layers.ts";
import { ok } from "../../shared/outcome.ts";
import { DEFAULT_PROBE_SHARE } from "../../shared/outbound/probe-share.ts";
import { duration } from "../../shared/machine-file/duration.ts";
import { type Checked, invalid } from "../../shared/machine-file/values.ts";

/** The services a change probe asks, each with a probe of its own. */
const PROBE_SERVICES = ["forge", "linear", "jira"] as const;
export type ProbeService = (typeof PROBE_SERVICES)[number];

/** Each service's interval when the machine file does not set one. */
export const JIRA_DEFAULT_PROBE_MS = 5 * 60_000;

const PROBE_DEFAULT_MS: Readonly<Record<ProbeService, number>> = {
  forge: 60_000,
  linear: 60_000,
  jira: JIRA_DEFAULT_PROBE_MS,
};

/** Each service's configured interval in milliseconds, or `null` where its probe is off. */
export type ProbeIntervals = Record<ProbeService, number | null>;

/** Every service at its default, or none. */
function everyService(on: boolean): ProbeIntervals {
  return {
    forge: on ? PROBE_DEFAULT_MS.forge : null,
    linear: on ? PROBE_DEFAULT_MS.linear : null,
    jira: on ? PROBE_DEFAULT_MS.jira : null,
  };
}

/** `change_probe`: a boolean, or a map of service to a duration or `false`. */
function probeIntervals(value: unknown): Checked<ProbeIntervals> {
  if (value === undefined || value === null) return ok(everyService(true));
  if (typeof value === "boolean") return ok(everyService(value));
  if (!isMapping(value))
    return invalid(
      `change_probe must be true, false or a map of service to interval (${PROBE_SERVICES.join(", ")})`,
    );
  const intervals = everyService(true);
  for (const [name, setting] of Object.entries(value)) {
    const read = serviceInterval(name, setting);
    if (!read.ok) return read;
    intervals[name as ProbeService] = read.value;
  }
  return ok(intervals);
}

/** One entry of the `change_probe` map: a known service's duration, `true` for its default or `false` for none. */
function serviceInterval(
  name: string,
  setting: unknown,
): Checked<number | null> {
  if (!(PROBE_SERVICES as readonly string[]).includes(name))
    return invalid(
      `change_probe names an unknown service: ${name} (known: ${PROBE_SERVICES.join(", ")})`,
    );
  const service = name as ProbeService;
  if (typeof setting === "boolean")
    return ok(setting ? PROBE_DEFAULT_MS[service] : null);
  const ms = duration(setting, `change_probe.${service}`);
  return ms.ok ? ms : invalid(`${ms.failure.reason}, or true or false`);
}

/** `probe_share`: above 0 and at most 1; `DEFAULT_PROBE_SHARE` when absent. */
function probeShare(value: unknown): Checked<number> {
  if (value === undefined || value === null) return ok(DEFAULT_PROBE_SHARE);
  if (typeof value !== "number" || !(value > 0 && value <= 1))
    return invalid("probe_share must be a number above 0 and at most 1");
  return ok(value);
}

/** The change-probe settings of the machine file's top level. */
export function probeSettings(top: Record<string, unknown>): Checked<{
  changeProbe: boolean;
  probeIntervals: ProbeIntervals;
  probeExplicit: ProbeService[];
  probeShare: number;
}> {
  const intervals = probeIntervals(top.change_probe);
  if (!intervals.ok) return intervals;
  const share = probeShare(top.probe_share);
  if (!share.ok) return share;
  const map = isMapping(top.change_probe) ? top.change_probe : {};
  return ok({
    changeProbe: intervals.value.forge !== null,
    probeIntervals: intervals.value,
    // The services whose interval the file names as a duration.
    probeExplicit: PROBE_SERVICES.filter(
      (service) => typeof map[service] === "string",
    ),
    probeShare: share.value,
  });
}

/** The forge probe's configured interval, from a machine configuration that may predate the map: `null` when it is off. */
export function forgeProbeMs(machine: {
  changeProbe: boolean;
  probeIntervals?: ProbeIntervals;
}): number | null {
  if (!machine.changeProbe) return null;
  return machine.probeIntervals?.forge ?? PROBE_DEFAULT_MS.forge;
}

/** The Jira interval, including the configured off switch. */
export function jiraProbeMs(machine: {
  changeProbe: boolean;
  probeIntervals?: ProbeIntervals;
}): number | null {
  if (machine.probeIntervals !== undefined) return machine.probeIntervals.jira;
  return machine.changeProbe ? JIRA_DEFAULT_PROBE_MS : null;
}

/** The Linear probe's configured interval, from a machine configuration that may predate the map: `null` when it is off. */
export function linearProbeMs(machine: {
  changeProbe: boolean;
  probeIntervals?: ProbeIntervals;
}): number | null {
  if (machine.probeIntervals === undefined)
    return machine.changeProbe ? PROBE_DEFAULT_MS.linear : null;
  return machine.probeIntervals.linear;
}
