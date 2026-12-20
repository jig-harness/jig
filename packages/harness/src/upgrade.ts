// Scope: `jig upgrade`: installs the signed successor of the installed
// release. The installed set must verify first, or nothing is changed and the
// answer is exit 4 with the reinstall instructions. The key, git, gh, forges
// and tools come from the record; the successor goes through the same
// verified, atomic path an install does, and has its own program refresh the
// machine files once the record is in force.
import type { InstallationRecord } from "./record.ts";
import { driftedTools, type Place, readInstalled } from "./installed.ts";
import type { InstallPlace } from "./install.ts";
import {
  printResults,
  publishInstallation,
  refreshThroughInstalled,
} from "./machine-files.ts";
import {
  bunProblem,
  checkCommandPath,
  type MachineResult,
} from "./path-command.ts";
import { EXIT, exitCodeOf, guidance, refuse, type Refusal } from "./refusal.ts";
import { upgradeRequest, type UpgradeArguments } from "./upgrade-args.ts";

/** What `jig upgrade --json` prints. */
interface UpgradeReport {
  readonly harness: {
    readonly before: { readonly version: string; readonly sequence: number };
    readonly after: { readonly version: string; readonly sequence: number };
  };
  readonly tools: readonly {
    readonly id: string;
    readonly pluginRoot: string;
    readonly program: string;
  }[];
  readonly jobs: readonly MachineResult[];
}

function refused(refusal: Refusal): number {
  process.stderr.write(guidance(refusal));
  return exitCodeOf(refusal.code);
}

/** The report of one upgrade: the harness before and after, the tools and the refreshed machine files. */
function reportOf(
  was: InstallationRecord,
  now: InstallationRecord,
  jobs: readonly MachineResult[],
): UpgradeReport {
  return {
    harness: {
      before: { version: was.harness.version, sequence: was.sequence },
      after: { version: now.harness.version, sequence: now.sequence },
    },
    tools: now.tools.map(({ id, pluginRoot, program }) => ({
      id,
      pluginRoot,
      program,
    })),
    jobs,
  };
}

/** Prints the report as JSON or as one line per fact. */
function printReport(report: UpgradeReport, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const { before: from, after: to } = report.harness;
  console.log(
    `harness: ${from.version}, release ${from.sequence} -> ${to.version}, release ${to.sequence}`,
  );
  for (const tool of report.tools)
    console.log(`${tool.id}: ${tool.pluginRoot} (${tool.program})`);
  printResults(report.jobs);
}

/** Runs `jig upgrade`: 0 on success, 1 when a machine file could not be refreshed, 4 when the installed set or the plugin is not the tested one. */
export async function upgradeMain(
  args: UpgradeArguments,
  at: Place,
  place: InstallPlace,
): Promise<number> {
  const before = readInstalled(at);
  if (!before.ok) return refused(before);
  const drifted = driftedTools(before.value);
  if (drifted.length > 0) return refused(drifted[0]);
  if (args.bun !== undefined) {
    const problem = bunProblem(args.bun);
    if (problem !== undefined)
      return refused(refuse("invalid-request", problem));
    const free = checkCommandPath(place.home);
    if (!free.ok) return refused(free);
  }
  const was = before.value.record;
  process.stderr.write(
    `jig: upgrading harness ${was.harness.version}, release ${was.sequence}\n`,
  );
  const record = await publishInstallation(upgradeRequest(was, args), place);
  if (!record.ok) return refused(record);
  const now = record.value;
  const jobs = await refreshThroughInstalled(now, args.bun);
  printReport(reportOf(was, now, jobs), args.json);
  return jobs.some((job) => job.outcome === "failed") ? 1 : EXIT.done;
}
