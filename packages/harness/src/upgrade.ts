// Scope: `jig upgrade`: switches to the signed successor of the installed
// release. The installed set must verify first, or nothing is changed and the
// answer is exit 4 with the reinstall instructions. The key, git, gh, forges
// and tools come from the record; the successor goes through the same
// verified, atomic path an install does (switch/change.ts). Then each agent
// tool is asked to update its own copy of the plugin. It asks no question and
// reads nothing from standard input.
import { driftedPrograms, type Place, readInstalled } from "./installed.ts";
import { install, type InstallPlace } from "./install.ts";
import { bunProblem, checkCommandPath } from "./path-command.ts";
import { refuse } from "./refusal.ts";
import { type Report, reported } from "./switch/report.ts";
import { upgradeRequest, type UpgradeArguments } from "./upgrade-args.ts";

/** Runs `jig upgrade`: 0 on success, 1 when the set is in force and a machine file or a tool's own plugin could not be refreshed, 4 when the installed set or the release is not the tested one. */
export async function upgradeMain(
  args: UpgradeArguments,
  at: Place,
  place: InstallPlace,
): Promise<number> {
  const report: Report = { action: "upgrade", json: args.json };
  const installed = readInstalled(at);
  if (!installed.ok) return reported(report, installed);
  const before = installed.value.record;
  const known = { ...report, before };
  // The release's own folders are the install's to judge, which can make them whole.
  const [drift] = driftedPrograms(installed.value);
  if (drift !== undefined) return reported(known, drift);
  if (args.bun !== undefined) {
    const problem = bunProblem(args.bun);
    if (problem !== undefined)
      return reported(known, refuse("invalid-request", problem));
    const free = checkCommandPath(place.home);
    if (!free.ok) return reported(known, free);
  }
  process.stderr.write(
    `jig: upgrading harness ${before.harness.version}, release ${before.sequence}\n`,
  );
  const changed = await install(
    {
      ...upgradeRequest(before, args),
      bun: args.bun,
      updatesTools: !args.keepToolPlugins,
    },
    place,
  );
  return reported(known, changed);
}
