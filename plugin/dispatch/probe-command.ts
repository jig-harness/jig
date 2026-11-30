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
 * budget working as meant, not a failure: that credential's run is skipped,
 * and the probe prints why and when it clears and exits 0; with every
 * credential's run refused it wakes nothing, as with a run that starts too
 * soon after the last for the floor under its interval.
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
  type CredentialReport,
  SIGNED_IN_ACCOUNT,
} from "./lib/change-probe-credentials.ts";
import { type MachineConfig, machineConfigPath } from "./lib/machine-config.ts";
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
  if (report.restarted !== undefined)
    lines.push(`  the kept state was started over: ${report.restarted}`);
  if (report.unkept !== undefined)
    lines.push(`  what this probe saw was not kept: ${report.unkept}`);
  return lines.join("\n");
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
  const result = await probe(machine, options.apply, {
    forge: githubProbeForge,
    wake: wakeHere,
    ...deps,
  });
  if (!result.ok) {
    console.error(
      `jig dispatch probe: the forge did not read, so nothing is woken: ${result.failure.reason}`,
    );
    return PROBE_UNREAD_EXIT;
  }
  console.log(
    options.json
      ? JSON.stringify(result.value, null, 2)
      : formatProbe(result.value),
  );
  return result.value.unkept === undefined ? 0 : PROBE_UNKEPT_EXIT;
}
