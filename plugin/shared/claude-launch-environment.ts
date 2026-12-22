/**
 * The environment a Claude Code launch runs with, as far as Jig can see it:
 * the launching process's environment with the `env` block of each settings
 * layer Claude Code loads applied over it, lowest first: the user's
 * `settings.json` (under `CLAUDE_CONFIG_DIR`, else `~/.claude`), the
 * project's `.claude/settings.json`, the `.claude/settings.local.json` of its
 * main checkout (of the worktree itself on Windows), and the machine's
 * managed settings, `managed-settings.json` then the drop-ins of
 * `managed-settings.d`. A provider switch or a family's model override set in
 * any of them reaches the launched program, so the model Jig names for an
 * alias has to read them too.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { isMapping } from "./config-layers.ts";
import { attempt } from "./outcome.ts";

/** The environment a launched runtime inherits. */
export type ModelEnvironment = Readonly<Record<string, string | undefined>>;

/** Larger than any settings file Claude Code writes; a bigger one is not read. */
const SETTINGS_LIMIT = 1024 * 1024;

/** Where an organization's managed settings live, per platform. */
export function managedSettingsDir(
  platform: string = process.platform,
): string {
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode";
  if (platform === "win32") return "C:\\Program Files\\ClaudeCode";
  return "/etc/claude-code";
}

/**
 * The managed settings files under `dir`, in the order Claude Code applies
 * them: `managed-settings.json`, then the `.json` files of
 * `managed-settings.d` in alphabetical order, hidden ones left out. `null`
 * when that directory exists but cannot be listed.
 */
export function managedSettingsFiles(dir: string): string[] | null {
  const dropInDir = join(dir, "managed-settings.d");
  const listed = attempt("managed-dropins-unlisted", dropInDir, () =>
    readdirSync(dropInDir),
  );
  if (!listed.ok && !missing(listed.failure.cause)) return null;
  const dropIns = (listed.ok ? listed.value : [])
    .filter((f) => !f.startsWith(".") && f.endsWith(".json"))
    .sort((a, b) => a.localeCompare(b))
    .map((f) => join(dropInDir, f));
  return [join(dir, "managed-settings.json"), ...dropIns];
}

const missing = (cause: unknown): boolean =>
  ["ENOENT", "ENOTDIR"].includes(
    (cause as NodeJS.ErrnoException | undefined)?.code ?? "",
  );

/**
 * The main checkout of the repository holding `root`, where Claude Code keeps
 * `settings.local.json` for each of its linked worktrees; `root` itself when
 * it is no linked worktree or the link cannot be read.
 */
export function mainCheckout(root: string): string {
  const dotGit = join(root, ".git");
  const link = attempt("no-worktree-link", dotGit, () =>
    readFileSync(dotGit, "utf8"),
  );
  if (!link.ok) return root;
  const line = link.value.split(/\r?\n/).find((l) => l.startsWith("gitdir:"));
  const gitdir = line?.slice("gitdir:".length).trim();
  if (!gitdir) return root;
  // A linked worktree's gitdir is `<main>/.git/worktrees/<name>`: take the
  // pair from the end, since `<name>` may itself be `worktrees`.
  const parts = resolve(root, gitdir).split(sep);
  if (parts.at(-2) !== "worktrees" || parts.at(-3) !== ".git") return root;
  return parts.slice(0, -3).join(sep) || root;
}

/** Where `settings.local.json` lives for `root`: its main checkout, except on Windows, which keeps it in the worktree. */
export const localSettingsRoot = (
  root: string,
  platform: string = process.platform,
): string => (platform === "win32" ? root : mainCheckout(root));

/**
 * The settings files a launch from `dir` loads, lowest precedence first, or
 * `null` when the managed drop-in directory cannot be listed.
 */
export function claudeSettingsFiles(
  dir: string,
  env: ModelEnvironment,
  platform: string = process.platform,
  managedDir: string = managedSettingsDir(platform),
): string[] | null {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
  const managed = managedSettingsFiles(managedDir);
  if (managed === null) return null;
  return [
    join(configDir, "settings.json"),
    join(dir, ".claude", "settings.json"),
    join(localSettingsRoot(dir, platform), ".claude", "settings.local.json"),
    ...managed,
  ];
}

/**
 * What the settings files' contents are now, as far as their size and
 * modification time show: equal for two reads with no file written between.
 */
export function settingsState(files: readonly string[]): string {
  return files
    .map((file) => {
      const st = attempt("settings-unstatable", file, () =>
        statSync(file, { throwIfNoEntry: false }),
      );
      if (!st.ok) return "?";
      return st.value === undefined
        ? "-"
        : `${st.value.ino}:${st.value.size}:${st.value.mtimeMs}`;
    })
    .join("|");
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
  files: readonly string[] | null = claudeSettingsFiles(dir, env),
): ModelEnvironment | null {
  if (files === null) return null;
  const merged: Record<string, string | undefined> = { ...env };
  for (const file of files) {
    const layer = settingsEnvironment(file);
    if (layer === null) return null;
    Object.assign(merged, layer);
  }
  return merged;
}
