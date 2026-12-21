/**
 * The environment a Claude Code launch runs with, as far as Jig can see it:
 * the launching process's environment with the `env` block of each settings
 * layer Claude Code loads applied over it, lowest first: the user's
 * `settings.json` (under `CLAUDE_CONFIG_DIR`, else `~/.claude`), the
 * project's `.claude/settings.json`, its `.claude/settings.local.json`, and
 * the machine's managed settings. A provider switch or a family's model
 * override set in any of them reaches the launched program, so the model
 * Jig names for an alias has to read them too.
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isMapping } from "./config-layers.ts";
import { attempt } from "./outcome.ts";

/** The environment a launched runtime inherits. */
export type ModelEnvironment = Readonly<Record<string, string | undefined>>;

/** Larger than any settings file Claude Code writes; a bigger one is not read. */
const SETTINGS_LIMIT = 1024 * 1024;

const MANAGED_SETTINGS: Readonly<Record<string, string>> = {
  darwin: "/Library/Application Support/ClaudeCode/managed-settings.json",
  linux: "/etc/claude-code/managed-settings.json",
  win32: "C:\\Program Files\\ClaudeCode\\managed-settings.json",
};

/** The settings files a launch from `dir` loads, lowest precedence first. */
export function claudeSettingsFiles(
  dir: string,
  env: ModelEnvironment,
  platform: string = process.platform,
): string[] {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
  const managed = MANAGED_SETTINGS[platform];
  return [
    join(configDir, "settings.json"),
    join(dir, ".claude", "settings.json"),
    join(dir, ".claude", "settings.local.json"),
    ...(managed === undefined ? [] : [managed]),
  ];
}

/** A settings file's text: `""` when it does not exist, `null` when it cannot be read. */
function settingsText(file: string): string | null {
  const read = attempt("settings-unreadable", file, () =>
    statSync(file).size > SETTINGS_LIMIT ? null : readFileSync(file, "utf8"),
  );
  if (read.ok) return read.value;
  return (read.failure.cause as NodeJS.ErrnoException).code === "ENOENT"
    ? ""
    : null;
}

/** An `env` block as names and string values, `null` when it is not one. */
function envBlock(block: unknown): Record<string, string> | null {
  if (block === undefined) return {};
  if (!isMapping(block)) return null;
  const values = Object.entries(block);
  return values.every(([, value]) => typeof value === "string")
    ? Object.fromEntries(values as [string, string][])
    : null;
}

/**
 * One settings file's `env` block: `{}` when the file does not exist,
 * `null` when it exists but cannot be read as settings (too large,
 * unreadable, not JSON, or an `env` that is not an object of strings).
 */
function settingsEnvironment(file: string): Record<string, string> | null {
  const text = settingsText(file);
  if (text === null) return null;
  if (text === "") return {};
  const parsed = attempt("settings-not-json", file, () => JSON.parse(text));
  return parsed.ok && isMapping(parsed.value)
    ? envBlock(parsed.value.env)
    : null;
}

/**
 * The environment a Claude Code launch from `dir` runs with: `env` with each
 * settings layer's `env` block applied over it, or `null` when a layer
 * exists but cannot be read, so its effect on the launch is unknown.
 */
export function claudeLaunchEnvironment(
  dir: string = process.cwd(),
  env: ModelEnvironment = process.env,
  files: readonly string[] = claudeSettingsFiles(dir, env),
): ModelEnvironment | null {
  const merged: Record<string, string | undefined> = { ...env };
  for (const file of files) {
    const layer = settingsEnvironment(file);
    if (layer === null) return null;
    Object.assign(merged, layer);
  }
  return merged;
}
