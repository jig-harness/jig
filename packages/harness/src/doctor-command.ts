// Scope: the doctor's checks of what is installed beside the record: the
// project- and local-scope installs of the plugin in Claude Code, the `jig`
// command on PATH with its Bun and launcher copy, and the Codex hook.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  claudeUserInstall,
  directoryState,
  scopedInstalls,
} from "../../../plugin/runtime/harness.ts";
import { PLUGIN_ID, json } from "../../../plugin/runtime/harness-command.ts";
import type { DoctorCheck } from "./gc/last-run.ts";
import { codexHookState } from "./codex-hook.ts";
import { check, message } from "./doctor-tool.ts";
import { launcherDirectory, staleLauncherFiles } from "./launcher-copy.ts";
import {
  belongsTo,
  type CommandState,
  commandPath,
  isDefaultHome,
  readCommand,
} from "./path-command.ts";
import type { InstallationRecord } from "./record.ts";

/** The Bun Jig tests with: `mise.toml`'s, kept equal by `bun run pins`. */
export const TESTED_BUN = "1.5.0";

/** -1, 0 or 1 as dotted version `a` is older than, equal to or newer than `b`. */
export function compareVersions(a: string, b: string): number {
  const parts = (version: string) =>
    version.split(/[.+-]/).map((part) => Number.parseInt(part, 10) || 0);
  const [left, right] = [parts(a), parts(b)];
  for (let index = 0; index < 3; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/**
 * Claude Code's project- and local-scope installs, each named with its
 * directory and version. Claude Code loads the user-scope copy where both
 * exist, but `claude plugin update` without `--scope` picks the most specific
 * one, so a stale copy fails, as does one whose directory is gone.
 */
export function scopesCheck(record: InstallationRecord): DoctorCheck {
  const id = "plugin:claude:scopes";
  const claude = record.tools.find((tool) => tool.id === "claude-code");
  if (claude === undefined)
    return check(id, "skip", "claude-code is not among the recorded tools");
  try {
    const scoped = scopedInstalls(claude.program);
    if (scoped.length === 0)
      return check(id, "pass", "no project- or local-scope install");
    const user = claudeUserInstall(
      json(claude.program, ["plugin", "list", "--json"]),
    );
    const named = scoped.map((install) => {
      const where = directoryState(install.project);
      const problem =
        where === "gone"
          ? "its directory no longer exists"
          : where !== "present"
            ? where
            : user !== null &&
                compareVersions(install.version, user.version) < 0
              ? `older than the user-scope ${user.version}`
              : null;
      return {
        line: `${install.project} (${install.scope} scope) ${install.version}${problem === null ? "" : `: ${problem}`}`,
        problem,
        install,
        gone: where === "gone",
      };
    });
    const stale = named.filter((entry) => entry.problem !== null);
    if (stale.length === 0)
      return check(
        id,
        "pass",
        `${scoped.length} ${PLUGIN_ID} install${scoped.length === 1 ? "" : "s"} beside the user scope: ${named.map((entry) => entry.line).join("; ")}`,
      );
    return check(
      id,
      "fail",
      `${stale.length} of ${scoped.length} project- or local-scope ${PLUGIN_ID} installs need attention: ${named.map((entry) => entry.line).join("; ")}`,
      stale
        .map(
          // Claude Code removes a scoped install only from its own directory.
          ({ install, gone }) =>
            `${gone ? `make ${install.project} again, then in it` : `in ${install.project}`}: ${claude.program} plugin uninstall ${PLUGIN_ID} --scope ${install.scope}`,
        )
        .join("; "),
    );
  } catch (error) {
    return check(
      id,
      "fail",
      message(error),
      `run ${claude.program} plugin list --json to see why it fails`,
    );
  }
}

/** The fix for a machine file that is not as this harness writes it: the installed release again, which changes nothing else. */
const repairFix = (record: InstallationRecord, bun?: string): string =>
  `${record.harness.path} upgrade --release <the folder of release ${record.sequence}>${bun === undefined ? "" : ` --bun ${bun}`}`;

/** The Bun the command runs: it exists and is at least the tested version. */
function bunCheck(bun: string | null, fix: string): DoctorCheck {
  const id = "bun";
  if (bun === null)
    return check(id, "fail", "cannot read the Bun the jig script runs", fix);
  const asked = spawnSync(bun, ["--version"], {
    encoding: "utf8",
    timeout: 30_000,
  });
  if (asked.error !== undefined || asked.status !== 0)
    return check(
      id,
      "fail",
      `${bun} does not run: ${asked.error?.message ?? (asked.stderr.trim().slice(-300) || `exit ${asked.status ?? asked.signal}`)}`,
      fix,
    );
  const version = asked.stdout.trim();
  return compareVersions(version, TESTED_BUN) >= 0
    ? check(id, "pass", `Bun ${version} at ${bun}`)
    : check(
        id,
        "fail",
        `Bun ${version} at ${bun} is older than ${TESTED_BUN}, the version Jig tests`,
        fix,
      );
}

/** The `jig` command: its script is Jig's, runs this harness's launcher copy, and that copy is current. */
export function commandChecks(
  home: string,
  record: InstallationRecord,
): DoctorCheck[] {
  const path = commandPath();
  const directory = launcherDirectory(home);
  let state: CommandState;
  try {
    state = readCommand(path, directory);
  } catch (error) {
    return [
      check("bun", "skip", `${path} cannot be read`),
      check(
        "command",
        "fail",
        `${path} cannot be read: ${message(error)}`,
        `make ${path} readable to this user, or remove it`,
      ),
    ];
  }
  if (state.kind === "absent")
    return [
      check("bun", "skip", "the jig command is not installed"),
      check("command", "skip", "the jig command is not installed"),
    ];
  if (state.kind === "foreign")
    return [
      check("bun", "skip", `${path} was not written by Jig`),
      check(
        "command",
        "fail",
        `${path} was not written by Jig, so it does not start this harness`,
        "move it aside, then install with --bun",
      ),
    ];
  if (!belongsTo(state, home))
    return [
      check("bun", "skip", "the jig command belongs to another Jig home"),
      check("command", "skip", `${path} belongs to another Jig home`),
    ];
  const otherBun = `<the absolute path of Bun ${TESTED_BUN} or newer>`;
  // The Bun the script names is the one that failed, so its own fix asks for another.
  const bun = bunCheck(state.bun, repairFix(record, otherBun));
  const fix = repairFix(
    record,
    bun.status === "fail" ? otherBun : (state.bun ?? otherBun),
  );
  if (!state.current)
    return [
      bun,
      check(
        "command",
        "fail",
        `${path} does not run the launcher copy in ${directory} in this form`,
        fix,
      ),
    ];
  const stale = staleLauncherFiles(directory);
  return [
    bun,
    stale.length === 0
      ? check("command", "pass", `${path} runs ${directory}, which is current`)
      : check(
          "command",
          "fail",
          `${stale.join(" and ")} in ${directory} differ from this harness's launcher`,
          fix,
        ),
  ];
}

/** The Codex turn-budget hook: its entry, shim and pointer are as this harness writes them for the recorded plugin. */
export function hookCheck(
  home: string,
  record: InstallationRecord,
): DoctorCheck {
  const id = "codex-hook";
  const codex = record.tools.find((tool) => tool.id === "codex");
  if (codex === undefined)
    return check(id, "skip", "codex is not among the recorded tools");
  if (!isDefaultHome(home))
    return check(id, "skip", "another Jig home's installs leave it alone");
  const state = codexHookState({
    pluginHooks: join(codex.pluginRoot, "hooks"),
  });
  if ("kind" in state) return check(id, "skip", "there is no Codex home");
  if (!state.ok)
    return check(
      id,
      "fail",
      state.failure.reason,
      `correct that file or move it aside, then run ${repairFix(record)}`,
    );
  return state.value.length === 0
    ? check(id, "pass", "the entry, its shim and its pointer are current")
    : check(
        id,
        "fail",
        `${state.value.join(" and ")} ${state.value.length === 1 ? "differs" : "differ"} from what this harness writes`,
        repairFix(record),
      );
}
