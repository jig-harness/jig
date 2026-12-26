// Scope: the doctor's checks of one recorded agent tool: its program, its
// plugin tree, and the plugin copy the tool itself loads. A marketplace update
// installs the new version beside the old folder, so the tool then loads a
// folder other than the one the record pins; this is how that shows.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isMapping } from "../../../plugin/shared/config-layers.ts";
import {
  HarnessError,
  json,
  PLUGIN_ID,
} from "./plugin-tools/harness-command.ts";
import { toolDrift, programDigest, type Installed } from "./installed.ts";
import { insideCheckout } from "./outside-checkout.ts";
import type { InstalledTool } from "./record.ts";
import { REINSTALL } from "./refusal.ts";
import type { DoctorCheck } from "./gc/last-run.ts";

/** The fix every failure of the installed set names. */
export const REINSTALL_FIX = REINSTALL.replace(/^jig: /, "");

export const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** What the tool lists for the plugin: the folder it loads, and whether it is enabled. */
export interface LoadedCopy {
  readonly directory: string;
  readonly enabled: boolean;
}

/** The refusal of a listing whose shape is not the tool's known one: it says nothing of the plugin. */
const unknownShape = (tool: string, what: string): HarnessError =>
  new HarnessError(`${tool} plugin list --json ${what}`);

/** The user-scope entry of `claude plugin list --json`; null when it lists none. */
export function claudeLoaded(list: unknown): LoadedCopy | null {
  if (!Array.isArray(list))
    throw unknownShape("claude", "did not print a list of plugins");
  const entry: unknown = list.find(
    (plugin) => plugin?.id === PLUGIN_ID && plugin?.scope === "user",
  );
  if (entry === undefined) return null;
  const { readFromFolder, installPath, enabled } = entry as Record<
    string,
    unknown
  >;
  const directory =
    typeof readFromFolder === "string" && readFromFolder !== ""
      ? readFromFolder
      : installPath;
  if (typeof directory !== "string" || directory === "")
    throw unknownShape("claude", `lists ${PLUGIN_ID} without its folder`);
  return { directory, enabled: enabled === true };
}

/** The entry of `codex plugin list --json`: Codex keeps each version in its own cache folder. */
export function codexLoaded(
  list: unknown,
  codexHome = process.env.CODEX_HOME || join(homedir(), ".codex"),
): LoadedCopy | null {
  const installed = isMapping(list) ? list.installed : undefined;
  if (!Array.isArray(installed))
    throw unknownShape("codex", "did not print its installed plugins");
  const entry: unknown = installed.find(
    (plugin) => plugin?.pluginId === PLUGIN_ID,
  );
  if (entry === undefined) return null;
  const { version, enabled } = entry as Record<string, unknown>;
  if (typeof version !== "string" || version === "")
    throw unknownShape("codex", `lists ${PLUGIN_ID} without its version`);
  return {
    directory: join(codexHome, "plugins", "cache", "jig", "jig", version),
    enabled: enabled === true,
  };
}

/** One doctor check, with its fix only when it has one. */
export const check = (
  id: string,
  status: DoctorCheck["status"],
  detail: string,
  fix?: string,
): DoctorCheck => ({
  id,
  status,
  detail,
  ...(fix === undefined ? {} : { fix }),
});

/** The recorded program: still there, the pinned bytes, and outside every checkout. */
export function programCheck(tool: InstalledTool): DoctorCheck {
  const id = `program:${tool.id}`;
  const digest = programDigest(tool.program, tool.id);
  if (!digest.ok) return check(id, "fail", digest.reason, REINSTALL_FIX);
  if (digest.value !== tool.programDigest)
    return check(
      id,
      "fail",
      `the ${tool.id} program at ${tool.program} changed after the install`,
      REINSTALL_FIX,
    );
  if (insideCheckout(tool.program))
    return check(
      id,
      "fail",
      `${tool.program} is inside a git checkout, where a branch change could replace it`,
      REINSTALL_FIX,
    );
  return check(id, "pass", tool.program);
}

/** What asks Claude Code to open no connection of its own while it lists its plugins, or undefined when it may. */
export const claudeAsked = (
  offline: boolean,
): Readonly<Record<string, string>> | undefined =>
  offline ? { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } : undefined;

/** The copy the tool loads, asked of the recorded program itself. */
function loadedCopy(
  tool: InstalledTool,
  offline: boolean,
): LoadedCopy | null | "unasked" {
  if (tool.id === "antigravity" || tool.id === "opencode") return "unasked";
  const args = ["plugin", "list", "--json"];
  return tool.id === "claude-code"
    ? claudeLoaded(json(tool.program, args, claudeAsked(offline)))
    : codexLoaded(json(tool.program, args));
}

/** The recorded plugin: the manifest's tree, and the copy the tool loads and has enabled. */
export function pluginCheck(
  tool: InstalledTool,
  installed: Installed,
  offline: boolean,
): DoctorCheck {
  const id = `plugin:${tool.id}`;
  const drift = toolDrift(installed.manifest, tool);
  if (drift !== undefined)
    return check(id, "fail", drift.reason, REINSTALL_FIX);
  let loaded: ReturnType<typeof loadedCopy>;
  try {
    loaded = loadedCopy(tool, offline);
  } catch (error) {
    return check(
      id,
      "fail",
      `${tool.program} plugin list failed: ${message(error)}`,
      REINSTALL_FIX,
    );
  }
  if (loaded === "unasked")
    return check(
      id,
      "skip",
      `${tool.pluginRoot} (tested tree); ${tool.id} cannot list the copy it loads, so its loaded copy is unverified`,
    );
  if (loaded === null)
    return check(
      id,
      "fail",
      `${tool.id} does not list ${PLUGIN_ID} for this user`,
      `install the plugin in ${tool.id} at the version this release was tested with, then ${REINSTALL_FIX}`,
    );
  if (!loaded.enabled)
    return check(
      id,
      "fail",
      `${tool.id} lists ${PLUGIN_ID} but it is disabled`,
      tool.id === "claude-code"
        ? `${tool.program} plugin enable ${PLUGIN_ID}`
        : `set enabled = true under [plugins."${PLUGIN_ID}"] in Codex's config.toml`,
    );
  return loadedCheck(id, tool, loaded.directory);
}

/** Whether the folder the tool loads is the recorded one, whichever links name them. */
function loadedCheck(
  id: string,
  tool: InstalledTool,
  directory: string,
): DoctorCheck {
  let same: boolean;
  try {
    same = realpathSync(directory) === realpathSync(tool.pluginRoot);
  } catch (error) {
    return check(
      id,
      "fail",
      `${tool.id} names ${directory} as the plugin's folder, which cannot be read: ${message(error)}`,
      REINSTALL_FIX,
    );
  }
  return same
    ? check(id, "pass", `${tool.pluginRoot}, the copy ${tool.id} loads`)
    : check(
        id,
        "fail",
        `${tool.id} loads ${directory}, not the recorded ${tool.pluginRoot}; a marketplace update installed another version`,
        `put the plugin back to the version this release was tested with, or upgrade to the release tested with the loaded one: jig upgrade --release <its folder> --tool ${tool.id}=${directory},${tool.program} (and one --tool for each other tool whose plugin changed)`,
      );
}
