// Scope: `jig upgrade`: switches to the signed successor of the installed
// release. The installed set must verify first, or nothing is changed and the
// answer is exit 4 with the reinstall instructions. The key, git, gh, forges
// and tools come from the record; the successor goes through the same
// verified, atomic path an install does (switch/change.ts). Then each agent
// tool is asked to update its own copy of the plugin. It asks no question and
// reads nothing from standard input.
import {
  driftedPrograms,
  type Installed,
  type Place,
  readInstalled,
} from "./installed.ts";
import { install, type InstallPlace } from "./install.ts";
import { bunProblem, checkCommandPath } from "./path-command.ts";
import type { InstallationRecord } from "./record.ts";
import { ok, type Outcome, type Refusal, refuse } from "./refusal.ts";
import type { Changed } from "./switch/change.ts";
import { type Report, reported, unchanged } from "./switch/report.ts";
import type { Upgraded } from "./trust/channel-upgrade.ts";
import { upgradeRequest, type UpgradeArguments } from "./upgrade-args.ts";

/**
 * Why the installed set may not be upgraded. On a machine that follows a
 * channel an agent tool that updated itself is no reason: a person has it that
 * way, and the upgrade records the program as it is now. The release's own
 * folders are the install's to judge, which can make them whole.
 */
function driftProblem(installed: Installed): Refusal | undefined {
  const drifted = driftedPrograms(installed);
  if (installed.record.keyChanges === undefined) return drifted[0];
  for (const { reason } of drifted.filter((each) => each.toolUnavailable))
    process.stderr.write(`jig: ${reason}; the upgrade records it as it is\n`);
  return drifted.find((each) => each.toolUnavailable !== true);
}

/** Switches to the release in the folder that is named, or to one that is downloaded. */
async function upgrade(
  { release, sequence, channel }: UpgradeArguments,
  before: InstallationRecord,
  place: InstallPlace,
  from: (folder: string) => Promise<Outcome<Changed>>,
): Promise<Outcome<Upgraded>> {
  if (release === undefined) {
    const { upgradeFromChannel } = await import("./trust/channel-upgrade.ts");
    return upgradeFromChannel({ sequence, channel }, before, place, from);
  }
  if (sequence !== undefined || channel !== undefined)
    return refuse(
      "invalid-request",
      "--release names a folder, so it goes with neither a release number nor --channel",
    );
  const changed = await from(release);
  return changed.ok ? ok({ did: "switched", changed: changed.value }) : changed;
}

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
  const drift = driftProblem(installed.value);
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
  const from = (release: string) =>
    install(
      {
        ...upgradeRequest(before, { ...args, release }),
        bun: args.bun,
        updatesTools: !args.keepToolPlugins,
      },
      place,
    );
  const upgraded = await upgrade(args, before, place, from);
  if (!upgraded.ok) return reported(known, upgraded);
  const { changed, did } = upgraded.value;
  return did === "stayed"
    ? unchanged(known, upgraded.value.why, changed)
    : reported(known, ok(changed));
}
