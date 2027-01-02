// Scope: the doctor's checks of one recorded agent tool: its program, its
// plugin copy it loads, and the release's own parts. A marketplace update
// installs the new version of the plugin beside the old folder, so the tool
// then loads another one than the release was tested with.
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isMapping } from "../../../plugin/shared/config-layers.ts";
import {
  HarnessError,
  json,
  PLUGIN_ID,
} from "./plugin-tools/harness-command.ts";
import {
  type Installed,
  programDigest,
  testedProblem,
  toolDrift,
} from "./installed.ts";
import { MOST_OPERATIONS, type ReleaseManifest } from "./manifest.ts";
import { insideCheckout } from "./outside-checkout.ts";
import type { InstalledTool } from "./record.ts";
import {
  errorName,
  incompatible,
  ok,
  type Outcome,
  REINSTALL,
} from "./refusal.ts";
import { listOf, open, parseJson, text } from "./shape.ts";
import { folderProblem } from "./switch/stage.ts";
import type { Caller } from "./trusted-file.ts";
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
export function loadedCopy(
  tool: Pick<InstalledTool, "id" | "program">,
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
  const untested = testedProblem(installed.manifest, tool);
  if (untested !== undefined)
    return check(id, "fail", untested.reason, REINSTALL_FIX);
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
  if (loaded === "unasked") {
    const recorded = copyCheck(id, tool, installed.manifest, tool.pluginRoot);
    return recorded.status === "fail"
      ? recorded
      : check(
          id,
          "skip",
          `${recorded.detail}; ${tool.id} cannot list the copy it loads, so its loaded copy is unverified`,
        );
  }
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
  return copyCheck(id, tool, installed.manifest, loaded.directory);
}

/** What a copy of the plugin needs of `jig`, in its own words (`runtime/operations.json`). */
const NEEDS = open({
  requires: listOf(text(/^.{1,256}$/), 0, MOST_OPERATIONS),
});

/** What the copy in `directory` needs and the installed release does not offer, or why that cannot be told. */
function missingFor(
  directory: string,
  { operations }: ReleaseManifest,
): Outcome<readonly string[]> {
  const path = join(directory, "runtime", "operations.json");
  let body: string;
  try {
    body = readFileSync(path, "utf8");
  } catch (error) {
    return incompatible(`${path} cannot be read (${errorName(error)})`);
  }
  const needs = parseJson(body, NEEDS, "operations");
  return needs.ok
    ? ok(needs.value.requires.filter((name) => !operations.includes(name)))
    : incompatible(`${path} is not valid at ${needs.at}`);
}

/** The folder itself behind a tool's path to it; one that is gone is told by whoever reads it. */
function folderAt(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * The copy of the plugin that the tool loads. A marketplace updates it by
 * itself, so another one than the tested is no failure as long as the
 * installed release offers what it needs. Work from a hub never uses it.
 */
function copyCheck(
  id: string,
  tool: InstalledTool,
  manifest: ReleaseManifest,
  directory: string,
): DoctorCheck {
  const drift = toolDrift(manifest, {
    ...tool,
    pluginRoot: folderAt(directory),
  });
  if (drift === undefined)
    return check(id, "pass", `${directory}, the copy ${tool.id} loads`);
  const missing = missingFor(directory, manifest);
  if (!missing.ok)
    return check(
      id,
      "fail",
      `${tool.id} loads ${directory} as the plugin, which ${missing.reason}`,
      REINSTALL_FIX,
    );
  return missing.value.length === 0
    ? check(
        id,
        "pass",
        `${directory}, the copy ${tool.id} loads: not the one this release was tested with, and it needs nothing the release lacks`,
      )
    : check(
        id,
        "fail",
        `${tool.id} loads ${directory}, whose skills need ${missing.value.join(", ")}, which the installed release does not offer`,
        "jig upgrade --release <release folder>",
      );
}

/** The parts of the release that work from a hub starts: each as the install wrote it. */
export const partChecks = (
  { record }: Installed,
  caller: Caller,
): DoctorCheck[] =>
  (["plugin", "dispatcher"] as const).map((part) => {
    const problem = folderProblem(record, part, caller);
    return problem === undefined
      ? check(`release:${part}`, "pass", record[part].path)
      : check(`release:${part}`, "fail", problem.reason, REINSTALL_FIX);
  });
