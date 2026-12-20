// Scope: the doctor's checks of one recorded agent tool: its program, its
// plugin tree, and the plugin copy the tool itself loads. A marketplace update
// installs the new version beside the old folder, so the tool then loads a
// folder other than the one the record pins; this is how that shows.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isMapping } from "../../../plugin/shared/config-layers.ts";
import { json, PLUGIN_ID } from "../../../plugin/runtime/harness-command.ts";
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

/** The user-scope entry of `claude plugin list --json`. */
export function claudeLoaded(list: unknown): LoadedCopy | null {
  const entry = Array.isArray(list)
    ? list.find(
        (plugin) => plugin?.id === PLUGIN_ID && plugin?.scope === "user",
      )
    : undefined;
  if (!isMapping(entry)) return null;
  const folder = entry.readFromFolder;
  const directory =
    typeof folder === "string" && folder !== "" ? folder : entry.installPath;
  return typeof directory === "string" && directory !== ""
    ? { directory, enabled: entry.enabled === true }
    : null;
}

/** The entry of `codex plugin list --json`: Codex keeps each version in its own cache folder. */
export function codexLoaded(
  list: unknown,
  codexHome = process.env.CODEX_HOME || join(homedir(), ".codex"),
): LoadedCopy | null {
  const installed = isMapping(list) ? list.installed : undefined;
  const entry = Array.isArray(installed)
    ? installed.find((plugin) => plugin?.pluginId === PLUGIN_ID)
    : undefined;
  return isMapping(entry) &&
    typeof entry.version === "string" &&
    entry.version !== ""
    ? {
        directory: join(
          codexHome,
          "plugins",
          "cache",
          "jig",
          "jig",
          entry.version,
        ),
        enabled: entry.enabled === true,
      }
    : null;
}

const same = (a: string, b: string): boolean => {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
};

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

/** The copy the tool loads, asked of the recorded program itself. */
function loadedCopy(tool: InstalledTool): LoadedCopy | null | "unasked" {
  if (tool.id === "antigravity") return "unasked";
  const list = json(tool.program, ["plugin", "list", "--json"]);
  return tool.id === "claude-code" ? claudeLoaded(list) : codexLoaded(list);
}

/** The recorded plugin: the manifest's tree, and the copy the tool loads and has enabled. */
export function pluginCheck(
  tool: InstalledTool,
  installed: Installed,
): DoctorCheck {
  const id = `plugin:${tool.id}`;
  const drift = toolDrift(installed.manifest, tool);
  if (drift !== undefined)
    return check(id, "fail", drift.reason, REINSTALL_FIX);
  let loaded: ReturnType<typeof loadedCopy>;
  try {
    loaded = loadedCopy(tool);
  } catch (error) {
    return check(
      id,
      "fail",
      `${tool.program} plugin list failed: ${message(error)}`,
      REINSTALL_FIX,
    );
  }
  if (loaded === "unasked")
    return check(id, "pass", `${tool.pluginRoot} (tested tree)`);
  if (loaded === null)
    return check(
      id,
      "fail",
      `${tool.id} does not list ${PLUGIN_ID} for this user`,
      REINSTALL_FIX,
    );
  if (!loaded.enabled)
    return check(
      id,
      "fail",
      `${tool.id} lists ${PLUGIN_ID} but it is disabled`,
      REINSTALL_FIX,
    );
  return same(loaded.directory, tool.pluginRoot)
    ? check(id, "pass", `${tool.pluginRoot}, the copy ${tool.id} loads`)
    : check(
        id,
        "fail",
        `${tool.id} loads ${loaded.directory}, not the recorded ${tool.pluginRoot}; a marketplace update installed another version`,
        REINSTALL_FIX,
      );
}
