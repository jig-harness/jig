/**
 * `jig dispatch probe [--apply] [--json]`: one change probe
 * (`lib/change-probe.ts`) over the repositories the machine file
 * dispatches. Without `--apply` it reads the forge and says which
 * repositories it would wake, and writes nothing. With it, it wakes each
 * changed repository's tick and keeps what it saw for the next probe: the
 * probe's own timer runs it once a minute (`install.ts`).
 *
 * Under that timer the probe is the woken tick's waiter itself
 * (`wakeTickHere`): the scheduler ends whatever a job leaves running, so it
 * waits for the ticks it wakes, the repositories' waiters running
 * together, before it exits. A probe whose forge read fails wakes nothing,
 * prints why on standard error and exits 1; the sweep runs on its own timer
 * either way.
 *
 * Its requests keep to the dispatcher's share of each window, as the tick's
 * do (`outbound_share`), and to the probes' own share (`probe_share`). A
 * request refused for a rate limit, by the budget or by the forge, is the
 * budget working as meant, not a failure: the probe wakes nothing, prints
 * why and when it clears, and exits 0, as does a run that starts too soon
 * after the last for the floor under its interval.
 */
import { ExitError } from "../shared/cli.ts";
import { USAGE_EXIT } from "../shared/command-line.ts";
import { failed, ok, type Outcome } from "../shared/outcome.ts";
import {
  DEFAULT_DISPATCHER_SHARE,
  setDispatcherShare,
} from "../shared/outbound/budget.ts";
import { setProbeShare } from "../shared/outbound/probe-share.ts";
import { probe, type ProbeDeps, type ProbeReport } from "./lib/change-probe.ts";
import { githubProbeForge } from "./lib/change-probe-github.ts";
import {
  type JiraProbeReport,
  liveJiraProbe,
  probeJira,
} from "./lib/change-probe-jira.ts";
import { hasJiraProbeScope } from "./lib/jira-probe-scopes.ts";
import { type MachineConfig, machineConfigPath } from "./lib/machine-config.ts";
import { jiraProbeMs } from "./lib/probe-config.ts";
import { wakeTickHere } from "./lib/wake-tick.ts";

/** The name the forge probe's wakes carry, which each tick it wakes records as what started it. */
const PROBE_REQUESTER = "probe:forge";

/** Exit when the forge did not read and nothing was woken. */
const PROBE_UNREAD_EXIT = 1;
/** Exit when an applied probe's wake did not record or its state was not written: the report is printed, the job fails. */
const PROBE_UNKEPT_EXIT = 3;

export interface ProbeOptions {
  apply: boolean;
  json: boolean;
  jira?: boolean;
}

/**
 * Wake the tick of the checkout at `path` and wait for it, saying how the
 * waiter ended; the ticks it runs name `by` as their starter. A failure is
 * a wake that did not record.
 */
export async function wakeHere(
  path: string,
  reason: string,
  by: string = PROBE_REQUESTER,
): Promise<Outcome<string, "failed">> {
  const woke = await wakeTickHere(path, reason, by);
  if (!woke.ok) return woke;
  switch (woke.value) {
    case "elsewhere":
      return ok("taken by the waiter already holding the wake");
    case "failed":
      return failed(
        "failed",
        "the woken tick did not start; the wake's last-run.log says why",
      );
    case "bounded":
      return ok("woken; requests are left for the next wake");
    case "idle":
      return ok("woken");
  }
}

/** The line of a probe that read nothing, said by its status; `null` for one that probed. */
function unprobed(report: ProbeReport): string | null {
  switch (report.status) {
    case "busy":
      return "another probe is running, so this one did nothing";
    case "off":
      return `the change probe is off: change_probe turns the forge's off in ${machineConfigPath()}`;
    case "waiting":
      return `the floor under the probe's interval is ${report.waiting?.floorSeconds}s, from the last run's cost, so this one asked nothing; the next may start at ${report.waiting?.next}`;
    case "refused":
      return `probe: a request was refused, so nothing is woken and the sweep finds what changed: ${report.refused?.reason}${report.refused?.until == null ? "" : `; it clears at ${report.refused.until}`}`;
    case "probed":
      return null;
  }
}

/** The report in lines, for a person and the scheduler's log. */
function formatProbe(report: ProbeReport): string {
  const said = unprobed(report);
  if (said !== null) return said;
  const lines = [
    `probe: ${report.probed.length} repositor${report.probed.length === 1 ? "y" : "ies"}${report.since === null ? "" : ` since ${report.since}`}, ${report.calls} call(s) costing ${report.cost} point(s)${report.remaining === null ? "" : `, ${report.remaining} left`}`,
  ];
  if (report.changes.length === 0) lines.push("  no change: nothing woken");
  for (const change of report.changes) {
    lines.push(`  ${change.slug}: ${change.what.join(", ")}`);
    for (const path of change.paths)
      lines.push(
        `    ${path}: ${change.woke?.[path] ?? "would be woken (no --apply)"}`,
      );
  }
  for (const slug of report.unseen)
    lines.push(
      `  ${slug}: not visible to the signed-in account, so its changes wait for the sweep`,
    );
  for (const { path, reason } of report.unresolved)
    lines.push(
      `  ${path}: its forge repository did not read (${reason}), so its changes wait for the sweep`,
    );
  if (report.restarted !== undefined)
    lines.push(`  the kept state was started over: ${report.restarted}`);
  if (report.unkept !== undefined)
    lines.push(`  what this probe saw was not kept: ${report.unkept}`);
  return lines.join("\n");
}

function formatJira(report: JiraProbeReport): string {
  if (report.status !== "probed")
    return `Jira probe: ${report.status}${report.reason === undefined ? "" : ` (${report.reason})`}${report.next === undefined ? "" : `, floor ${report.floorSeconds}s, next at ${report.next}`}`;
  const lines = report.scopes.flatMap((scope) => [
    `  ${scope.project}: ${scope.status}, ${scope.calls} answered search(es), estimated ${scope.estimatedPoints} Jira points, hourly quota ${scope.hourlyAllowance ?? "unobserved"}${scope.remaining == null ? "" : `, ${scope.remaining} remaining`}${scope.quotaResetsAt == null ? "" : `, resets at ${scope.quotaResetsAt}`}${scope.until === undefined ? "" : `, retry after ${scope.until}`}${scope.reason === undefined ? "" : ` (${scope.reason})`}`,
    ...(scope.status === "changed"
      ? scope.paths.map(
          (path) =>
            `    ${path}: ${scope.wakes?.[path] ?? "would be woken (no --apply)"}`,
        )
      : []),
  ]);
  if (report.reason !== undefined) lines.unshift(`  ${report.reason}`);
  if (report.unkept !== undefined) lines.push(`  ${report.unkept}`);
  return [`Jira probe: ${report.scopes.length} scope(s)`, ...lines].join("\n");
}

async function jiraDryRun(
  machine: MachineConfig,
  run: () => Promise<JiraProbeReport>,
): Promise<JiraProbeReport | null> {
  if (jiraProbeMs(machine) === null) return null;
  const found = hasJiraProbeScope(machine);
  if (!found.ok)
    return {
      service: "jira",
      status: "unreadable",
      scopes: [],
      reason: found.failure.reason,
    };
  return found.value ? run() : null;
}

function jiraProbeExit(report: JiraProbeReport): number {
  if (report.unkept !== undefined) return PROBE_UNKEPT_EXIT;
  if (
    report.status === "unreadable" ||
    report.scopes.some((scope) => scope.status === "unreadable")
  )
    return PROBE_UNREAD_EXIT;
  return 0;
}

function printProbe(
  forge: ProbeReport | null,
  jira: JiraProbeReport | null,
  json: boolean,
): void {
  if (forge === null && jira === null) return;
  if (json) {
    console.log(
      JSON.stringify(jira === null ? forge : { ...forge, jira }, null, 2),
    );
    return;
  }
  if (forge !== null) console.log(formatProbe(forge));
  if (jira !== null) console.log(formatJira(jira));
}

/** One probe over `machine`'s repositories, printed; `deps` replaces the forge, the wake or the state directory. */
export async function probeMain(
  options: ProbeOptions,
  machine: MachineConfig | null,
  deps: Partial<ProbeDeps> = {},
): Promise<number> {
  if (machine === null)
    throw new ExitError(
      USAGE_EXIT,
      `jig dispatch probe needs the machine file ${machineConfigPath()}: the repositories it reads are the ones that file dispatches`,
    );
  // The probe's requests are the dispatcher's, as the tick's are, and the probes'.
  setDispatcherShare(machine.outboundShare ?? DEFAULT_DISPATCHER_SHARE);
  setProbeShare(machine.probeShare ?? null);
  const jira = () =>
    probeJira(machine, options.apply, {
      ...liveJiraProbe,
      wake: (path, reason) => wakeHere(path, reason, "probe:jira"),
    });
  if (options.jira === true) {
    const report = await jira();
    console.log(
      options.json ? JSON.stringify(report, null, 2) : formatJira(report),
    );
    return jiraProbeExit(report);
  }
  const tracker = options.apply ? null : await jiraDryRun(machine, jira);
  const result = await probe(machine, options.apply, {
    forge: githubProbeForge,
    wake: wakeHere,
    ...deps,
  });
  if (!result.ok) {
    printProbe(null, tracker, options.json);
    console.error(
      `jig dispatch probe: the forge did not read, so nothing is woken: ${result.failure.reason}`,
    );
    return PROBE_UNREAD_EXIT;
  }
  printProbe(result.value, tracker, options.json);
  if (result.value.unkept !== undefined) return PROBE_UNKEPT_EXIT;
  return tracker === null ? 0 : jiraProbeExit(tracker);
}
