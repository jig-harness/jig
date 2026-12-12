/**
 * Fast local lookup for resident plugin-copy watchers (`jig hub serve` and
 * `jig dispatch dashboard`), reading the local plugin registry file directly
 * so 60-second watch ticks do not spawn an agent CLI unless the local record
 * is absent or unusable.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { errnoCode, swallow } from "../shared/errors.ts";
import { isRecord } from "../shared/guards.ts";
import { outsideCheckout } from "./launcher.ts";

const PLUGIN_ID = "jig@jig";
const RECORD_VERSION = 2;
const MAX_RECORD_BYTES = 4 * 1024 * 1024;
const CACHE_MAX = 16;

interface CachedRecord {
  rawText: string;
  installPath: string | null;
}

const recordCache = new Map<string, CachedRecord>();

function installRecordPath(env: NodeJS.ProcessEnv): string {
  const dir =
    env.CLAUDE_CODE_PLUGIN_CACHE_DIR ||
    join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "plugins");
  return join(dir, "installed_plugins.json");
}

/** The user-scope install directory, chosen as `launcher.ts`'s `claudeInstall` chooses it: an in-place install's `readFromFolder` over its cache `installPath`. */
function parseUserInstallPath(rawText: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    swallow(error, "local plugin install record could not be parsed");
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== RECORD_VERSION) return null;
  const plugins = parsed.plugins;
  if (!isRecord(plugins)) return null;
  const entries = plugins[PLUGIN_ID];
  if (!Array.isArray(entries)) return null;
  const entry = entries.find(
    (candidate: unknown) => isRecord(candidate) && candidate.scope === "user",
  );
  if (!isRecord(entry)) return null;
  const inPlace =
    typeof entry.readFromFolder === "string" && entry.readFromFolder !== "";
  const directory = inPlace ? entry.readFromFolder : entry.installPath;
  return typeof directory === "string" && directory !== "" ? directory : null;
}

function readRecordText(recordPath: string): string | null {
  try {
    const st = statSync(recordPath);
    if (!st.isFile() || st.size > MAX_RECORD_BYTES) return null;
    return readFileSync(recordPath, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      recordCache.delete(recordPath);
      return null;
    }
    swallow(error, "local plugin install record could not be read");
    return null;
  }
}

function cachedInstallPath(recordPath: string, rawText: string): string | null {
  const hit = recordCache.get(recordPath);
  if (hit !== undefined && hit.rawText === rawText) return hit.installPath;
  const cached: CachedRecord = {
    rawText,
    installPath: parseUserInstallPath(rawText),
  };
  recordCache.delete(recordPath);
  if (recordCache.size >= CACHE_MAX) {
    const oldest = recordCache.keys().next().value;
    if (oldest !== undefined) recordCache.delete(oldest);
  }
  recordCache.set(recordPath, cached);
  return cached.installPath;
}

/**
 * The agent tools a watcher's process was installed with, as `installedCopy`
 * receives them: only the programs it recorded are consulted, Claude Code
 * first, then Codex.
 */
export interface WatchPrograms {
  claude?: string;
  codex?: string;
}

/**
 * The real path of the installed `jig.ts` read from the local user-scope
 * plugin registry, or `null` when the launcher's own selection cannot be
 * established from that record so the caller falls back to the CLI listing:
 * the file is absent, unreadable, invalid, or points inside a checkout, or
 * Claude Code is not one of the recorded programs (its registry is the only
 * one read here, so a Codex-only host has no fast path).
 */
export function localInstalledEntry(
  programs: WatchPrograms,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (programs.claude === undefined) return null;
  const recordPath = installRecordPath(env);
  const rawText = readRecordText(recordPath);
  if (rawText === null) return null;
  const installPath = cachedInstallPath(recordPath, rawText);
  if (installPath === null) return null;
  const entry = join(installPath, "jig.ts");
  if (!existsSync(entry) || !outsideCheckout(entry)) return null;
  try {
    return realpathSync(entry);
  } catch (error) {
    swallow(error, "local plugin entry could not be resolved");
    return null;
  }
}
