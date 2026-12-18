/**
 * `jig dispatch probe [--service forge|linear] [--apply] [--json]`: one
 * change probe over the repositories the machine file dispatches, the
 * forge's (`lib/change-probe.ts`) by default, or Linear's
 * (`lib/change-probe-linear.ts`), which asks each Linear scope the tick
 * recorded once and wakes every repository of a scope that changed, each
 * on its own timer. An enrolled host reads its hub's change feed first.
 * Its scheduled probes share that answer and fall back to their own
 * service when the feed fails. The feed carries forge and Linear changes,
 * so a Jira probe always runs its own, with the host's divided share.
 * Without `--apply` the command says which
 * repositories it would wake and writes nothing; when no `--service` is
 * named it also previews Jira's changes on hosts with Jira scopes, while
 * `--service forge` runs only the forge probe. With it, it wakes each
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
 * budget working as meant, not a failure: that credential's run is skipped,
 * and the probe prints why and when it clears and exits 0; with every
 * credential's run refused it wakes nothing, as with a run that starts too
 * soon after the last for the floor under its interval.
 */
import { formatJson } from "../shared/json-out.ts";
import { ExitError } from "../shared/cli.ts";
import { USAGE_EXIT } from "../shared/command-line.ts";
import { failed, ok, type Outcome } from "../shared/outcome.ts";
import {
  DEFAULT_DISPATCHER_SHARE,
  setDispatcherShare,
} from "../shared/outbound/budget.ts";
import { setProbeShare } from "../shared/outbound/probe-share.ts";
import type { WaitEnd } from "../shared/wake.ts";
import { probe, type ProbeDeps, type ProbeReport } from "./lib/change-probe.ts";
import { githubProbeForge } from "./lib/change-probe-github.ts";
import { useFallbackCountsFor } from "./lib/hub-budget-counts.ts";
import {
  type JiraProbeDeps,
  type JiraProbeReport,
  liveJiraProbe,
  probeJira,
} from "./lib/change-probe-jira.ts";
import {
  type LinearProbeDeps,
  type LinearProbeReport,
  linearProbe,
  type OpenedScope,
} from "./lib/change-probe-linear.ts";
import { hasJiraProbeScope } from "./lib/jira-probe-scopes.ts";
import type { ScopeEntry } from "./lib/linear-scopes.ts";
import {
  type CredentialReport,
  SIGNED_IN_ACCOUNT,
} from "./lib/change-probe-credentials.ts";
import { type MachineConfig, machineConfigPath } from "./lib/machine-config.ts";
import {
  forgeProbeMs,
  jiraProbeMs,
  linearProbeMs,
} from "./lib/probe-config.ts";
import {
  type HubProbeDeps,
  type HubProbeReport,
  type HubProbeService,
  liveHubProbe,
  probeHub,
} from "./lib/hub-probe.ts";
import { failureText } from "../shared/failure-text.ts";
import { requestTickHere, wakeTickHere } from "./lib/wake-tick.ts";
import { trackerConfigOf } from "../skills/do-item/scripts/lib/dispatch-section.ts";
import { openTracker } from "../skills/do-item/scripts/lib/tracker/index.ts";
import type { PROBE_COMMAND_SERVICES } from "./lib/command-constants.ts";

/** The name the forge probe's wakes carry, which each tick it wakes records as what started it. */
const PROBE_REQUESTER = "probe:forge";
/** The name the Linear probe's wakes carry. */
const LINEAR_REQUESTER = "probe:linear";

/** Exit when the forge did not read and nothing was woken. */
const PROBE_UNREAD_EXIT = 1;
/** Exit when an applied probe's wake did not record or its state was not written: the report is printed, the job fails. */
const PROBE_UNKEPT_EXIT = 3;

export interface ProbeOptions {
  apply: boolean;
  json: boolean;
  jira?: boolean;
  /** The service whose probe runs; the forge's when absent. */
  service?: (typeof PROBE_COMMAND_SERVICES)[number];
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
  return describeWake(await wakeTickHere(path, reason, by));
}

function requestProbeWake(
  path: string,
  reason: string,
  by: string,
): Outcome<() => Promise<Outcome<string, "failed">>, "failed"> {
  const request = requestTickHere(path, reason, by);
  if (!request.ok) return request;
  return ok(async () => describeWake(await request.value()));
}

function describeWake(
  woke: Outcome<WaitEnd, "failed">,
): Outcome<string, "failed"> {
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

/** `count` repositories, as a person reads it. */
function repositories(count: number): string {
  return `${count} repositor${count === 1 ? "y" : "ies"}`;
}

/** What `calls`, `cost` and `remaining` came to, as a person reads it. */
function spent(r: {
  calls: number;
  cost: number;
  remaining: number | null;
}): string {
  return `${r.calls} call(s) costing ${r.cost} point(s)${r.remaining === null ? "" : `, ${r.remaining} left`}`;
}

/** A line for each credential's run, where the probe read with more than one. */
function credentialLines(credentials: readonly CredentialReport[]): string[] {
  if (credentials.length < 2) return [];
  return credentials.map((c) =>
    c.refused === undefined
      ? `  ${c.account}: ${repositories(c.probed.length)}, ${spent(c)}`
      : `  ${c.account}: ${repositories(c.probed.length)} skipped, a request was refused, so the sweep finds what changed there: ${c.refused.reason}${c.refused.until === null ? "" : `; it clears at ${c.refused.until}`}`,
  );
}

/** Each repository not visible to the account its run read with, and whose it was; and each read as the signed-in account because its owner lookup failed, and why. */
function unseenLines(report: ProbeReport): string[] {
  const credentials: Pick<
    CredentialReport,
    "account" | "unseen" | "lookupFailed"
  >[] = report.credentials ?? [
    { account: SIGNED_IN_ACCOUNT, unseen: report.unseen },
  ];
  return credentials.flatMap((c) => {
    const failed = new Map(
      (c.lookupFailed ?? []).map((f) => [f.slug, f.reason]),
    );
    const unseen = c.unseen.map((slug) =>
      failed.has(slug)
        ? `  ${slug}: ${lookupClause(failed.get(slug))}, which cannot see it; its changes wait for the sweep`
        : `  ${slug}: not visible to ${c.account}, so its changes wait for the sweep`,
    );
    const seen = [...failed]
      .filter(([slug]) => !c.unseen.includes(slug))
      .map(([slug, reason]) => `  ${slug}: ${lookupClause(reason)}`);
    return [...unseen, ...seen];
  });
}

/** Why a repository was read as the signed-in account. */
function lookupClause(reason: string | undefined): string {
  return `its account's owner lookup failed (${reason}), so it was read as ${SIGNED_IN_ACCOUNT}`;
}

/** Each change and how each of its checkouts' wakes went, or that nothing changed. */
function changeLines(report: ProbeReport): string[] {
  if (report.changes.length === 0) return ["  no change: nothing woken"];
  return report.changes.flatMap((change) => [
    `  ${change.slug}: ${change.what.join(", ")}`,
    ...change.paths.map(
      (path) =>
        `    ${path}: ${change.woke?.[path] ?? "would be woken (no --apply)"}`,
    ),
  ]);
}

/** What a report says of its kept state: started over, or not kept. */
function keptLines(report: { restarted?: string; unkept?: string }): string[] {
  return [
    ...(report.restarted === undefined
      ? []
      : [`  the kept state was started over: ${report.restarted}`]),
    ...(report.unkept === undefined
      ? []
      : [`  what this probe saw was not kept: ${report.unkept}`]),
  ];
}

/** The report in lines, for a person and the scheduler's log. */
function formatProbe(report: ProbeReport): string {
  const said = unprobed(report);
  const credentials = credentialLines(report.credentials ?? []);
  if (said !== null)
    return [
      said,
      ...credentials,
      ...unseenLines(report),
      ...report.unresolved.map(
        ({ path, reason }) =>
          `  ${path}: its forge repository did not read (${reason}), so its changes wait for the sweep`,
      ),
    ].join("\n");
  const lines = [
    `probe: ${repositories(report.probed.length)}${report.since === null ? "" : ` since ${report.since}`}, ${spent(report)}`,
    ...credentials,
    ...changeLines(report),
    ...unseenLines(report),
  ];
  for (const { path, reason } of report.unresolved)
    lines.push(
      `  ${path}: its forge repository did not read (${reason}), so its changes wait for the sweep`,
    );
  return [...lines, ...keptLines(report)].join("\n");
}

/**
 * Open a Linear scope's tracker from the entry the tick wrote, with this
 * process's credential, and say which credential identity it opened with.
 */
async function openLinearScope(
  entry: ScopeEntry & { path: string },
): Promise<Outcome<OpenedScope, "unreadable">> {
  try {
    const tracker = openTracker(
      trackerConfigOf({ issue_tracker: entry.issueTracker }, entry.slug),
      entry.path,
    );
    const source = tracker.dispatchSource;
    if (tracker.adapter !== "linear" || source === undefined)
      return failed(
        "unreadable",
        `${entry.path} no longer reads a Linear tracker the probe can ask`,
      );
    if (source.persistent === false)
      return failed(
        "unreadable",
        "this process's Linear credential is the linear client's, which no other process can identify: set LINEAR_API_KEY in the probe's environment",
      );
    return ok({ credential: await source.credential(), tracker });
  } catch (error) {
    return failed(
      "unreadable",
      `its tracker did not open: ${failureText(error)}`,
      error,
    );
  }
}

/** The Linear probe's line of a run that asked nothing; `null` for one that probed. */
function linearUnprobed(report: LinearProbeReport): string | null {
  switch (report.status) {
    case "busy":
      return "another Linear probe is running, so this one did nothing";
    case "off":
      return `the Linear change probe is off: change_probe.linear turns it off in ${machineConfigPath()}`;
    case "waiting":
      return `the floor under the Linear probe's interval is ${report.waiting?.floorSeconds}s, so this one asked nothing; the next may start at ${report.waiting?.next}`;
    case "probed":
      return null;
  }
}

/** One scope's lines. */
function scopeLines(scope: LinearProbeReport["scopes"][number]): string[] {
  const head = `  linear ${scope.team} (${scope.paths.length} repositor${scope.paths.length === 1 ? "y" : "ies"})`;
  switch (scope.status) {
    case "unchanged":
      return [`${head}: no change since ${scope.since?.issues}: nothing woken`];
    case "changed":
      return [
        `${head}: ${(scope.what ?? []).join(", ")}`,
        ...scope.paths.map(
          (path) =>
            `    ${path}: ${scope.woke?.[path] ?? "would be woken (no --apply)"}`,
        ),
      ];
    case "refused":
    case "held":
      return [
        `${head}: ${scope.status === "held" ? "held, so nothing was asked" : "a request was refused, so nothing is woken"}: ${scope.reason}; it clears at ${scope.until}`,
      ];
    case "unread":
      return [
        `${head}: no answer, so nothing is woken and the sweep finds what changed: ${scope.reason}`,
      ];
    case "unresolved":
      return [
        `${head}: not asked, so its changes wait for the sweep: ${scope.reason}`,
      ];
  }
}

/** The Linear report in lines. */
function formatLinear(report: LinearProbeReport): string {
  const said = linearUnprobed(report);
  if (said !== null) return said;
  const lines = [
    `probe linear: ${report.scopes.length} scope(s), ${report.calls} request(s)`,
  ];
  if (report.unregistered !== undefined)
    lines.push(
      `  the tick's record of the Linear scopes did not read, so none is asked: ${report.unregistered}`,
    );
  else if (report.scopes.length === 0)
    lines.push(
      "  no Linear scope recorded: an applying tick records the scopes its repositories read",
    );
  for (const scope of report.scopes) lines.push(...scopeLines(scope));
  for (const file of report.dropped ?? [])
    lines.push(
      `  the recorded scope ${file} did not read, so its repository waits for the sweep until a tick records it again`,
    );
  return [...lines, ...keptLines(report)].join("\n");
}

/** One Linear probe, printed: exit 1 when a scope got no answer or did not open, 3 when an applied probe's wake or state did not record. */
async function linearProbeMain(
  options: ProbeOptions,
  machine: MachineConfig,
  deps: Partial<LinearProbeDeps>,
): Promise<number> {
  const report = await linearProbe(machine, options.apply, {
    open: openLinearScope,
    wake: (path, reason) => wakeHere(path, reason, LINEAR_REQUESTER),
    ...deps,
  });
  console.log(options.json ? formatJson(report) : formatLinear(report));
  if (report.unkept !== undefined) return PROBE_UNKEPT_EXIT;
  const unanswered = report.scopes.some(
    (s) => s.status === "unread" || s.status === "unresolved",
  );
  return unanswered || report.unregistered !== undefined
    ? PROBE_UNREAD_EXIT
    : 0;
}

function formatJiraScope(scope: JiraProbeReport["scopes"][number]): string[] {
  const remaining =
    scope.remaining == null ? "" : `, ${scope.remaining} remaining`;
  const reset =
    scope.quotaResetsAt == null ? "" : `, resets at ${scope.quotaResetsAt}`;
  const until = scope.until === undefined ? "" : `, retry after ${scope.until}`;
  const reason = scope.reason === undefined ? "" : ` (${scope.reason})`;
  const wakes =
    scope.status === "changed"
      ? scope.paths.map(
          (path) =>
            `    ${path}: ${scope.wakes?.[path] ?? "would be woken (no --apply)"}`,
        )
      : [];
  return [
    `  ${scope.project}: ${scope.status}, ${scope.calls} answered search(es), estimated ${scope.estimatedPoints} Jira points, hourly quota ${scope.hourlyAllowance ?? "unobserved"}${remaining}${reset}${until}${reason}`,
    ...wakes,
  ];
}

function jiraDroppedLines(
  dropped: readonly string[] | undefined,
  reasons: Readonly<Record<string, string>> | undefined,
): string[] {
  return (dropped ?? []).map((path) => {
    const reason = reasons?.[path];
    return reason === undefined
      ? `  the saved Jira scope for ${path} is invalid, so its repository waits for the sweep until a tick records it again`
      : `  the saved Jira scope for ${path} did not read (${reason}), so its repository waits for the sweep until a tick records it again`;
  });
}

function formatJiraStatus(
  status: JiraProbeReport["status"],
  reason?: string,
  next?: string,
  floorSeconds?: number,
): string {
  const detail = reason === undefined ? "" : ` (${reason})`;
  const floor =
    next === undefined ? "" : `, floor ${floorSeconds}s, next at ${next}`;
  return `Jira probe: ${status}${detail}${floor}`;
}

function formatJira(report: JiraProbeReport): string {
  const dropped = jiraDroppedLines(report.dropped, report.droppedReasons);
  if (report.status !== "probed")
    return [
      formatJiraStatus(
        report.status,
        report.reason,
        report.next,
        report.floorSeconds,
      ),
      ...dropped,
    ].join("\n");
  const lines = report.scopes.flatMap(formatJiraScope);
  if (report.reason !== undefined) lines.unshift(`  ${report.reason}`);
  lines.push(...dropped);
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
    console.log(formatJson(jira === null ? forge : { ...forge, jira }));
    return;
  }
  if (forge !== null) console.log(formatProbe(forge));
  if (jira !== null) console.log(formatJira(jira));
}

function formatHubProbe(
  report: Exclude<
    Awaited<ReturnType<typeof probeHub>>,
    { status: "unavailable" } | null
  >,
): string {
  if (report.status !== "probed")
    return "probe hub: another probe is reading the feed or already received this cycle's answer";
  return [
    `probe hub: ${repositories(report.paths.length)} named by the change feed`,
    ...report.paths.map(
      (path) =>
        `  ${path}: ${report.wakes?.[path] ?? "would be woken (no --apply)"}`,
    ),
    ...keptLines(report),
  ].join("\n");
}

/**
 * Whether the feed can answer this job. It carries forge and Linear
 * changes and no Jira partition, so a Jira probe never reads it and keeps
 * its own service instead.
 */
function hubProbeEnabled(
  options: ProbeOptions,
  machine: MachineConfig,
): boolean {
  if (options.jira === true) return false;
  if (options.service === "linear") return linearProbeMs(machine) !== null;
  if (forgeProbeMs(machine) !== null) return true;
  return !options.apply && jiraProbeMs(machine) !== null;
}

function hubProbeService(options: ProbeOptions): HubProbeService {
  if (options.service === "linear") return "linear";
  return "forge";
}

/**
 * Whether this job may read Jira, the one service the feed never carries.
 * Its answer is always the host's own, so it spends the divided share of
 * the hosts' budget whether or not the hub answers — a dry run's preview
 * reads it beside the forge's when no `--service` is named, and `--jira`
 * reads it as its whole job.
 */
function readsJira(options: ProbeOptions, machine: MachineConfig): boolean {
  return options.jira === true || jiraProbeMs(machine) !== null;
}

function logOwnerRenewal(report: { ownerRenewal?: string }): void {
  if (report.ownerRenewal !== undefined)
    console.error(
      `jig dispatch probe: owner lease renewal failed: ${report.ownerRenewal}`,
    );
}

function hubProbeUnavailable(
  machine: MachineConfig,
  report: Extract<HubProbeReport, { status: "unavailable" }>,
): null {
  useFallbackCountsFor(machine, true);
  console.error(
    `jig dispatch probe: the hub did not answer (${report.reason}), so this probe uses its own service`,
  );
  for (const line of keptLines(report))
    console.error(`jig dispatch probe: ${line.trim()}`);
  return null;
}

async function hubJiraPreview(
  options: ProbeOptions,
  machine: MachineConfig,
  jira: () => Promise<JiraProbeReport>,
): Promise<JiraProbeReport | null> {
  if (options.apply || options.service !== undefined) return null;
  return jiraDryRun(machine, jira);
}

function printHubProbe(
  options: ProbeOptions,
  report: Exclude<HubProbeReport, { status: "unavailable" }>,
  tracker: JiraProbeReport | null,
): void {
  if (options.json) {
    console.log(
      formatJson(tracker === null ? report : { ...report, jira: tracker }),
    );
    return;
  }
  console.log(formatHubProbe(report));
  if (tracker !== null) console.log(formatJira(tracker));
}

function hubProbeResult(
  report: HubProbeReport,
  tracker: JiraProbeReport | null,
): number {
  if (report.status === "probed" && report.unkept !== undefined)
    return PROBE_UNKEPT_EXIT;
  return tracker === null ? 0 : jiraProbeExit(tracker);
}

/** Print the feed's result. A missing result leaves this job to its own service. */
async function hubProbeMain(
  options: ProbeOptions,
  machine: MachineConfig,
  deps: Partial<HubProbeDeps>,
  jira: () => Promise<JiraProbeReport>,
): Promise<number | null> {
  if (!hubProbeEnabled(options, machine)) return null;
  const report = await probeHub(
    machine,
    options.apply,
    {
      ...liveHubProbe,
      requestWake: requestProbeWake,
      ...deps,
    },
    hubProbeService(options),
  );
  if (report === null) return null;
  logOwnerRenewal(report);
  if (report.status === "unavailable")
    return hubProbeUnavailable(machine, report);
  const tracker = await hubJiraPreview(options, machine, jira);
  printHubProbe(options, report, tracker);
  return hubProbeResult(report, tracker);
}

/** Print the forge probe and any Jira preview requested alongside it. */
async function forgeProbeMain(
  options: ProbeOptions,
  machine: MachineConfig,
  deps: Partial<ProbeDeps>,
  jira: () => Promise<JiraProbeReport>,
): Promise<number> {
  const tracker =
    options.apply || options.service !== undefined
      ? null
      : await jiraDryRun(machine, jira);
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

/** One probe over `machine`'s repositories, printed; `deps` replaces the forge, the wake or the state directory. */
export async function probeMain(
  options: ProbeOptions,
  machine: MachineConfig | null,
  deps: Partial<ProbeDeps> = {},
  linearDeps: Partial<LinearProbeDeps> = {},
  hubDeps: Partial<HubProbeDeps> = {},
  jiraDeps: Partial<JiraProbeDeps> = {},
): Promise<number> {
  if (machine === null)
    throw new ExitError(
      USAGE_EXIT,
      `jig dispatch probe needs the machine file ${machineConfigPath()}: the repositories it reads are the ones that file dispatches`,
    );
  // The probe's requests are the dispatcher's, as the tick's are, and the probes'.
  setDispatcherShare(machine.outboundShare ?? DEFAULT_DISPATCHER_SHARE);
  setProbeShare(machine.probeShare ?? null);
  // A Jira read is never the feed's, so it is always the host's own; the rest
  // of the job falls back only while the hub does not answer.
  const ownService = readsJira(options, machine);
  useFallbackCountsFor(machine, ownService ? true : undefined);
  const jira = () =>
    probeJira(machine, options.apply, {
      ...liveJiraProbe,
      wake: (path, reason) => wakeHere(path, reason, "probe:jira"),
      ...jiraDeps,
    });
  const hubExit = await hubProbeMain(options, machine, hubDeps, jira);
  if (hubExit !== null) return hubExit;
  if (options.jira === true) {
    const report = await jira();
    console.log(options.json ? formatJson(report) : formatJira(report));
    return jiraProbeExit(report);
  }
  if (options.service === "linear")
    return linearProbeMain(options, machine, linearDeps);
  return forgeProbeMain(options, machine, deps, jira);
}
