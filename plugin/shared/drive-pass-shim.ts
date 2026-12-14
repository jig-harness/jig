#!/usr/bin/env bun
/**
 * Process-boundary command shims for unattended drive passes on POSIX hosts.
 *
 * Prepending a temporary shim directory to the pass's `PATH` closes the gap
 * left by runtimes that do not run the plugin's pre-tool hook (OpenCode,
 * custom pass commands, Codex without hook trust) and by commands launched
 * outside the hook (such as script files executed by a shell).
 *
 * Each shim forwards non-guarded invocations directly on a shell fast path
 * and invokes this module only when argv carries a guarded git or forge
 * subcommand, reusing `refusalForArgv` from `drive-pass-guard.ts`.
 * `guarded-push.ts` and `start-merge.ts` make their own authorized `git`
 * calls by invoking the real binary `realBinaryForAuthorizedCall` resolves —
 * absolutely, so that one call bypasses the shims while its hooks and
 * helpers still resolve `git` through them; a `base-sync.ts` base merge
 * reaches that same merge through `prepared-merge.ts`, which calls
 * `start-merge.ts`. A person's own session never receives a shim directory.
 *
 * Installing the shims is load-bearing: `installPassGuardShims` refuses
 * rather than degrades, and `runRoundPass` does not spawn the pass without
 * them.
 *
 * Native Windows installs no wrapper scripts: batch `.cmd` wrappers cannot
 * forward multiline arguments safely and `windows-command.ts` refuses them.
 * The recorded identity is written on every platform all the same, so the
 * exempt entries bind to it there too.
 */

import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PASS_GUARD_ENV, refusalForArgv } from "./drive-pass-guard.ts";
import { swallow } from "./errors.ts";
import { gitAliasCapableConfigEnv, gitIdentityEnv } from "./git-env.ts";
import { isRecord } from "./guards.ts";

/** Environment variable naming the active pass's shim directory. */
export const PASS_GUARD_SHIM_DIR_ENV = "JIG_DRIVE_PASS_SHIM_DIR";

const GUARDED_TOOLS = [
  {
    name: "git",
    trigger: gitAliasTrigger(),
    /** Whether an environment-carried git configuration can expand its
     * subcommand into an alias (`git`, and `hub` forwarding to git). */
    envConfigExpandsSubcommand: true,
  },
  { name: "gh", trigger: "merge|api", envConfigExpandsSubcommand: false },
  { name: "glab", trigger: "merge", envConfigExpandsSubcommand: false },
  {
    name: "hub",
    trigger: gitAliasTrigger(),
    envConfigExpandsSubcommand: true,
  },
] as const;

/**
 * The shell `case` pattern a POSIX shell matches case-sensitively, while git
 * folds the case of `alias.*` configuration keys (`Alias.p=push` is a valid
 * inline alias): every letter of the section name becomes a bracket class so
 * the fast path forwards any casing of an alias key into the module instead
 * of running it as a real command.
 */
function caseFoldedGlob(word: string): string {
  return [...word]
    .map((ch) => `[${ch.toLowerCase()}${ch.toUpperCase()}]`)
    .join("");
}

function gitAliasTrigger(): string {
  const alias = caseFoldedGlob("alias");
  return `push|merge|pull|${alias}.*|-c${alias}.*|--config-env=${alias}.*`;
}

type GuardedTool = (typeof GUARDED_TOOLS)[number]["name"];

export interface ShimConfig {
  shimDir: string;
  drivenCommonDir: string | null;
  drivenWorktree: string | null;
  /**
   * The pull request the driver drives, as the driver's own environment
   * names it at install time (`$DRIVE_PR_TARGET`): recorded identity for
   * the exempt entries to bind to, so the pass's rewritable environment
   * cannot substitute another. A pass that rewrites the record's own file
   * is the same operating-system user, which no check here can refuse
   * (an accepted same-user bypass). Null when the install-time
   * environment named none.
   */
  drivenPr: string | null;
  drivenRemotes: string[];
  /**
   * The OS temporary directory as the install-time process resolves it: the
   * only root a positively identified scratch repository may live in.
   */
  tempRoot: string | null;
}

/**
 * The pass-guard identity directory the caller may spawn a pass with, or why
 * none can be: a guarded POSIX pass that cannot install the `PATH` shims is
 * never spawned with the boundary silently disabled — `runRoundPass` fails
 * the round with the reason instead (`ok: false`). The non-guarded no-op
 * result (`shimDir: null`) is unchanged: there the guard never arms. On
 * native Windows no shims can be installed, so the directory holds the
 * recorded identity without wrapper scripts (`shimDir` names it there too):
 * the exempt entries bind to the same record on every platform.
 */
export type InstalledPassGuardShims =
  | {
      ok: true;
      env: Record<string, string | undefined>;
      shimDir: string | null;
      cleanup: () => void;
    }
  | { ok: false; reason: string };

const GIT_PREFIX_OPTIONS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);

/** Push options whose value git requires as a separate token, so the token
 * after them is never a refspec or a destination (`--repo` is handled
 * separately as the destination it names). */
const GIT_PUSH_OPTIONS_WITH_VALUE = new Set([
  "-o",
  "--push-option",
  "--receive-pack",
  "--exec",
]);

/** Push options that take an optional value, only attached with `=`: written
 * detached (`--force-with-lease <ref>`) the next argument is a refspec or a
 * destination, never the option's value, so consuming it as one would let a
 * push destination past `parsePushTargets` by mistaking it for an option
 * value. */
const GIT_PUSH_OPTIONS_WITH_OPTIONAL_VALUE = new Set([
  "--force-with-lease",
  "--signed",
  "--recurse-submodules",
  "--negotiation-tip",
]);

/** Push options that take no value at all: refspecs and the destination may
 * follow them freely. */
const GIT_PUSH_FLAGS = new Set([
  "--all",
  "--branches",
  "--mirror",
  "--tags",
  "--follow-tags",
  "--atomic",
  "--delete",
  "-d",
  "--dry-run",
  "-n",
  "--porcelain",
  "--progress",
  "--verbose",
  "-v",
  "--quiet",
  "-q",
  "--force",
  "-f",
  "--force-if-includes",
  "--set-upstream",
  "-u",
  "--thin",
  "--verify",
  "--ipv4",
  "-4",
  "--ipv6",
  "-6",
  "--prune",
]);

function pathEnvKey(env: Record<string, string | undefined>): string {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "PATH") return key;
  }
  return "PATH";
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function normalizePathEntry(entry: string): string {
  return safeRealpath(entry.replace(/[\\/]+$/, "") || entry);
}

function sameDir(left: string, right: string): boolean {
  const a = normalizePathEntry(left);
  const b = normalizePathEntry(right);
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

function stripDirFromPath(pathValue: string, dirToRemove: string): string {
  return pathValue
    .split(delimiter)
    .filter((entry) => entry !== "" && !sameDir(entry, dirToRemove))
    .join(delimiter);
}

/**
 * The absolute path of the real `name` binary for an authorized pass-side
 * git call (`guarded-push.ts`'s push, `start-merge.ts`'s base merge).
 * Invoking the real binary by absolute path exempts exactly ONE invocation
 * from the `PATH` shims — the shim directory stays on the child's `PATH`, so
 * everything the authorized git itself launches (a pre-push or merge hook, a
 * credential helper, anything they spawn) still resolves `git` through the
 * shims and stays refused. Null when no shim directory is active or no real
 * binary is on `PATH`; the caller falls back to plain `name` there, exactly
 * as a person's session does (it carries no shim directory).
 */
export function realBinaryForAuthorizedCall(
  name: string,
  env: Record<string, string | undefined>,
): string | null {
  const shimDir = env[PASS_GUARD_SHIM_DIR_ENV];
  if (typeof shimDir !== "string" || shimDir === "") return null;
  return findRealBinary(name, env, shimDir);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function isExecutableFile(path: string): boolean {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile()) return false;
  return process.platform === "win32" || (stat.mode & 0o111) !== 0;
}

function findRealBinary(
  tool: string,
  env: Record<string, string | undefined>,
  skipDir: string | null,
): string | null {
  const pathValue = env[pathEnvKey(env)] ?? "";
  for (const rawEntry of pathValue.split(delimiter)) {
    const dir = rawEntry === "" ? "." : rawEntry;
    if (skipDir !== null && sameDir(dir, skipDir)) continue;
    const candidate = join(dir, tool);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function noop(): void {
  // No shim directory was installed, so nothing needs cleanup.
}

function runGitProbe(
  realGit: string,
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
): { ok: boolean; code: number | null; stdout: string } {
  const result = Bun.spawnSync([realGit, ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 5000,
  });
  return {
    ok: result.exitCode === 0,
    code: result.exitCode,
    stdout: result.stdout.toString("utf8"),
  };
}

function localPathFromUrl(url: string, cwd: string): string | null {
  const trimmed = url.trim();
  if (trimmed === "") return null;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return safeRealpath(fileURLToPath(trimmed));
    } catch (error) {
      swallow(
        error,
        "a file:// remote URL could not be resolved to a local path",
      );
      return null;
    }
  }
  // Reject URL schemes (`https://`, `ssh://`, `git://`, ...) and SCP syntax (`host:path`).
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) return null;
  if (/^[^/\\]+:/.test(trimmed)) return null;
  return safeRealpath(resolve(cwd, trimmed));
}

function readDrivenRepoInfo(
  realGit: string | null,
  worktree: string,
  env: Record<string, string | undefined>,
): Pick<
  ShimConfig,
  "drivenCommonDir" | "drivenWorktree" | "drivenPr" | "drivenRemotes"
> {
  const drivenPr = env.DRIVE_PR_TARGET ?? "";
  if (realGit === null) {
    return {
      drivenCommonDir: null,
      drivenWorktree: null,
      drivenPr: drivenPr === "" ? null : drivenPr,
      drivenRemotes: [],
    };
  }
  const clean = gitIdentityEnv(env);
  const common = runGitProbe(
    realGit,
    ["rev-parse", "--git-common-dir"],
    worktree,
    clean,
  );
  if (!common.ok) {
    return {
      drivenCommonDir: null,
      drivenWorktree: null,
      drivenPr: drivenPr === "" ? null : drivenPr,
      drivenRemotes: [],
    };
  }
  const rawCommon = common.stdout.trim();
  if (rawCommon === "") {
    return {
      drivenCommonDir: null,
      drivenWorktree: null,
      drivenPr: drivenPr === "" ? null : drivenPr,
      drivenRemotes: [],
    };
  }
  const drivenCommonDir = safeRealpath(resolve(worktree, rawCommon));
  const drivenWorktree = safeRealpath(worktree);
  const drivenRemotes = collectRemoteTargets(realGit, [], worktree, clean);
  return {
    drivenCommonDir,
    drivenWorktree,
    drivenPr: drivenPr === "" ? null : drivenPr,
    drivenRemotes,
  };
}

function nonEmptyLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

function collectRemoteTargets(
  realGit: string,
  prefixArgs: string[],
  cwd: string,
  env: Record<string, string | undefined>,
): string[] {
  const list = runGitProbe(realGit, [...prefixArgs, "remote"], cwd, env);
  if (!list.ok) return [];
  const targets = new Set<string>();
  for (const remote of nonEmptyLines(list.stdout)) {
    const urls = runGitProbe(
      realGit,
      [...prefixArgs, "remote", "get-url", "--push", "--all", remote],
      cwd,
      env,
    );
    if (!urls.ok) continue;
    for (const trimmed of nonEmptyLines(urls.stdout)) {
      targets.add(localPathFromUrl(trimmed, cwd) ?? trimmed);
    }
  }
  return [...targets];
}

function posixShimScript(
  tool: GuardedTool,
  trigger: string,
  envConfigExpandsSubcommand: boolean,
  bunPath: string,
  bunfigPath: string,
  shimScript: string,
  configPath: string,
  shimDir: string,
): string {
  const qBun = shellQuote(bunPath);
  const qConfig = shellQuote(`--config=${bunfigPath}`);
  const qShim = shellQuote(shimScript);
  const qCfgFile = shellQuote(configPath);
  const qDir = shellQuote(shimDir);
  return [
    "#!/bin/sh",
    `# Jig drive-pass process-boundary guard shim for ${tool}.`,
    "guard=0",
    'for arg in "$@"; do',
    '  case "$arg" in',
    `    ${trigger}) guard=1; break ;;`,
    "  esac",
    "done",
    ...(envConfigExpandsSubcommand
      ? [
          "# A configuration source or content the environment itself supplies",
          "# can expand an ordinary-looking subcommand into a git alias, so the",
          "# module must inspect the invocation; argv alone cannot tell.",
          'case "${GIT_CONFIG_COUNT:-}${GIT_CONFIG_PARAMETERS:-}${GIT_CONFIG:-}${GIT_CONFIG_GLOBAL:-}${GIT_CONFIG_SYSTEM:-}" in',
          '  "") ;;',
          "  *) guard=1 ;;",
          "esac",
        ]
      : []),
    'if [ "$guard" = "1" ]; then',
    `  exec ${qBun} --no-env-file ${qConfig} ${qShim} ${qCfgFile} ${tool} "$@"`,
    "fi",
    `shim_dir=${qDir}`,
    "set -f",
    "old_ifs=$IFS",
    "IFS=:",
    "for dir in $PATH; do",
    '  [ -z "$dir" ] && dir="."',
    `  [ "\${dir%/}" = "$shim_dir" ] && continue`,
    `  if [ -f "$dir/${tool}" ] && [ -x "$dir/${tool}" ]; then`,
    "    IFS=$old_ifs",
    "    set +f",
    `    exec "$dir/${tool}" "$@"`,
    "  fi",
    "done",
    "IFS=$old_ifs",
    "set +f",
    `printf '%s: command not found\\n' '${tool}' >&2`,
    "exit 127",
    "",
  ].join("\n");
}

/**
 * Create the per-pass shim directory and write its config and wrapper
 * scripts; throws on any filesystem failure after removing the partial
 * directory it created.
 */
function writeShimDirectory(
  baseEnv: Record<string, string | undefined>,
  cwd: string,
  existingShimDir: string | null,
  bunPath: string | null,
  shimEntrypoint: string | null,
): string {
  const shimDir = safeRealpath(mkdtempSync(join(tmpdir(), "jig-pass-guard-")));
  try {
    chmodSync(shimDir, 0o700);
    const bunfigPath = join(shimDir, "bunfig.toml");
    const configPath = join(shimDir, "config.json");

    const realGit = findRealBinary("git", baseEnv, existingShimDir);
    const worktree = baseEnv.DRIVE_PR_WORKTREE || cwd;
    const repoInfo = readDrivenRepoInfo(realGit, worktree, baseEnv);
    // The temp root is resolved from the INSTALL-TIME environment — which
    // the pass cannot rewrite without also rewriting the shim's own config.
    const envTempDir = baseEnv.TMPDIR ?? "";
    const config: ShimConfig = {
      shimDir,
      tempRoot: safeRealpath(envTempDir === "" ? tmpdir() : envTempDir),
      ...repoInfo,
    };
    writeFileSync(configPath, `${JSON.stringify(config)}\n`, "utf8");

    // No wrapper scripts where none can be installed (native Windows):
    // the directory still holds the recorded identity, so the exempt
    // entries bind to it there as they do everywhere else.
    if (bunPath === null || shimEntrypoint === null) return shimDir;
    writeFileSync(bunfigPath, "", "utf8");
    for (const { name, trigger, envConfigExpandsSubcommand } of GUARDED_TOOLS) {
      if (findRealBinary(name, baseEnv, existingShimDir) === null) continue;
      const target = join(shimDir, name);
      writeFileSync(
        target,
        posixShimScript(
          name,
          trigger,
          envConfigExpandsSubcommand,
          bunPath,
          bunfigPath,
          shimEntrypoint,
          configPath,
          shimDir,
        ),
        "utf8",
      );
      chmodSync(target, 0o755);
    }
    return shimDir;
  } catch (error) {
    try {
      rmSync(shimDir, { recursive: true, force: true });
    } catch {
      // Best-effort removal of a partially installed shim directory.
    }
    throw error;
  }
}

/**
 * Create the per-pass pass-guard directory for any pass spawned with
 * `JIG_DRIVE_PASS_GUARD=1`: on POSIX hosts a `PATH` shim directory
 * guarding `git`, `gh`, `glab`, and `hub`, and on every platform the
 * recorded identity the exempt entries bind to.
 *
 * Returns the no-op result outside guarded drive passes. When the shims
 * cannot be installed — a runtime path the shim script cannot embed, or a
 * filesystem failure — the result is a refusal (`ok: false` with the
 * reason) and `runRoundPass` refuses to spawn the pass rather than start it
 * with the guard disarmed: no signal says whether the pass's runtime armed
 * a pre-tool hook, so a silent disarm cannot fall back to one. Native
 * Windows installs no shims (`windows-command.ts` refuses batch wrappers),
 * and there the directory holds the recorded identity alone: the exempt
 * merge keeps its binding on every platform, rather than refusing every
 * guarded base merge because POSIX shims cannot exist.
 */
export function installPassGuardShims(
  baseEnv: Record<string, string | undefined>,
  cwd: string,
): InstalledPassGuardShims {
  if (baseEnv[PASS_GUARD_ENV] !== "1") {
    return { ok: true, env: baseEnv, shimDir: null, cleanup: noop };
  }
  const refuse = (detail: string): InstalledPassGuardShims => ({
    ok: false,
    reason: `${detail}; a pass cannot run with the process-boundary guard disarmed`,
  });
  // Only a POSIX host installs wrapper scripts; every platform records
  // the identity.
  const wraps = process.platform !== "win32";
  const bunPath = wraps ? process.execPath : null;
  const shimEntrypoint = wraps ? resolve(import.meta.filename) : null;
  if (
    bunPath !== null &&
    (/[\r\n\0]/.test(bunPath) || /[\r\n\0]/.test(shimEntrypoint ?? ""))
  ) {
    return refuse(
      "the runtime path cannot be embedded in a shim script (it contains a newline or NUL byte)",
    );
  }
  const existingShimDir = baseEnv[PASS_GUARD_SHIM_DIR_ENV] ?? null;
  let shimDir: string | null = null;
  try {
    shimDir = writeShimDirectory(
      baseEnv,
      cwd,
      existingShimDir,
      bunPath,
      shimEntrypoint,
    );
  } catch (error) {
    // writeShimDirectory removed its own partial directory, so nothing leaks:
    // refuse to arm the pass, with the reason told.
    swallow(error, "installing the pass-guard shims failed");
    const message = error instanceof Error ? error.message : String(error);
    return refuse(`installing the PATH shims failed (${message})`);
  }

  // Every installation failure returned refuse(), so the directory exists
  // from here on; a const so the cleanup closure sees a string.
  const installedDir: string = shimDir;

  const key = pathEnvKey(baseEnv);
  const existingPath = baseEnv[key] ?? "";
  const cleanedPath =
    existingShimDir === null
      ? existingPath
      : stripDirFromPath(existingPath, existingShimDir);
  const nextPath =
    cleanedPath === ""
      ? installedDir
      : `${installedDir}${delimiter}${cleanedPath}`;

  let removed = false;
  const cleanup = () => {
    if (removed) return;
    removed = true;
    try {
      rmSync(installedDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of a temporary directory.
    }
  };

  return {
    ok: true,
    env: {
      ...baseEnv,
      // A host with no wrapper scripts keeps its own `PATH`: the
      // directory is the recorded identity alone, and putting it in front
      // of the real binaries would shadow nothing but answer nothing.
      ...(wraps ? { [key]: nextPath } : {}),
      [PASS_GUARD_SHIM_DIR_ENV]: installedDir,
    },
    shimDir: installedDir,
    cleanup,
  };
}

function parseGitCommand(args: string[]): {
  prefixArgs: string[];
  subcommand: string;
  subArgs: string[];
  effectiveCwd: string;
} {
  let index = 0;
  let effectiveCwd = process.cwd();
  while (index < args.length && (args[index] ?? "").startsWith("-")) {
    const arg = args[index] ?? "";
    if (arg === "-C" && index + 1 < args.length) {
      effectiveCwd = resolve(effectiveCwd, args[index + 1] ?? "");
      index += 2;
      continue;
    }
    if (arg.startsWith("-C") && arg.length > 2) {
      effectiveCwd = resolve(effectiveCwd, arg.slice(2));
      index += 1;
      continue;
    }
    index += GIT_PREFIX_OPTIONS_WITH_VALUE.has(arg) ? 2 : 1;
  }
  return {
    prefixArgs: args.slice(0, index),
    subcommand: args[index] ?? "",
    subArgs: args.slice(index + 1),
    effectiveCwd,
  };
}

function isSameOrNested(pathA: string, pathB: string): boolean {
  const a = normalizePathEntry(pathA);
  const b = normalizePathEntry(pathB);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** Whether a `--name` this parser recognizes precedes an attached `=value`,
 * or the `--no-` negation of a flag: neither names a destination. */
function knownAttachedName(name: string): boolean {
  return (
    GIT_PUSH_OPTIONS_WITH_VALUE.has(name) ||
    GIT_PUSH_OPTIONS_WITH_OPTIONAL_VALUE.has(name) ||
    GIT_PUSH_FLAGS.has(name) ||
    name.startsWith("--no-")
  );
}

/** How many arguments the push option `arg` consumes, or null when its
 * spelling is one this parser does not recognize — git accepts unambiguous
 * abbreviations of its long options, so an unclassified token may name a
 * destination (`--rep=` for `--repo=`) and the caller must refuse the push
 * rather than validate a destination the invocation may override. */
function pushOptionStep(arg: string): number | null {
  if (GIT_PUSH_OPTIONS_WITH_VALUE.has(arg)) return 2;
  if (
    GIT_PUSH_OPTIONS_WITH_OPTIONAL_VALUE.has(arg) ||
    GIT_PUSH_FLAGS.has(arg) ||
    arg.startsWith("--no-")
  )
    return 1;
  // An attached `--name=value`: classify by the name before `=`, so
  // `--push-option=x` or `--force-with-lease=<ref>` is one argument.
  const equals = arg.indexOf("=");
  if (equals > 1 && knownAttachedName(arg.slice(0, equals))) return 1;
  return null;
}

/**
 * How far `arg` moves the scan and whether it names a destination, for the
 * exact spellings this parser recognizes: `--repo` is collected as the
 * destination it names, everything recognized steps as git steps it, and
 * any spelling this parser cannot classify leaves the destination
 * UNREADABLE — the caller then refuses the push instead of validating a
 * destination the invocation may not name.
 */
function stepPushOption(
  subArgs: string[],
  index: number,
  explicit: string[],
): number | null {
  const arg = subArgs[index] ?? "";
  if (arg === "--repo" || arg.startsWith("--repo=")) {
    explicit.push(
      arg === "--repo"
        ? (subArgs[index + 1] ?? "")
        : arg.slice("--repo=".length),
    );
    return arg === "--repo" ? index + 2 : index + 1;
  }
  const step = pushOptionStep(arg);
  return step === null ? null : index + step;
}

/** The destinations `git push` names: `--all` and `--mirror` select refs,
 * never remotes, so the first positional is the destination even beside
 * them; without one, git pushes to the default remote. `unreadable` names
 * an option token no rule classified, so the destination cannot be
 * established — the caller refuses rather than approve a remote the
 * invocation may override. */
function parsePushTargets(subArgs: string[]): {
  explicit: string[];
  unreadable: string | null;
} {
  const explicit: string[] = [];
  let sawFirstPositional = false;
  let afterDoubleDash = false;
  for (let i = 0; i < subArgs.length; ) {
    const arg = subArgs[i] ?? "";
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      i++;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-")) {
      const step = stepPushOption(subArgs, i, explicit);
      if (step === null) return { explicit, unreadable: arg };
      i = step;
      continue;
    }
    if (!sawFirstPositional) {
      sawFirstPositional = true;
      explicit.push(arg);
    }
    i++;
  }
  return { explicit, unreadable: null };
}

function remotePushUrls(
  realGit: string,
  prefixArgs: string[],
  remote: string,
): string[] | null {
  const result = runGitProbe(
    realGit,
    [...prefixArgs, "remote", "get-url", "--push", "--all", remote],
    process.cwd(),
    process.env,
  );
  return result.ok ? nonEmptyLines(result.stdout) : null;
}

/** Every push URL of every configured remote — without a positional, git
 * pushes to the default remote, so every remote's push URLs are checked: a
 * conservative superset of a name git could resolve another way. */
function allRemotePushUrls(
  realGit: string,
  prefixArgs: string[],
): string[] | null {
  const list = runGitProbe(
    realGit,
    [...prefixArgs, "remote"],
    process.cwd(),
    process.env,
  );
  if (!list.ok) return null;
  const remotes = nonEmptyLines(list.stdout);
  if (remotes.length === 0) return null;
  const urls: string[] = [];
  for (const remote of remotes) {
    const remoteUrls = remotePushUrls(realGit, prefixArgs, remote);
    if (remoteUrls === null) return null;
    urls.push(...remoteUrls);
  }
  return urls.length > 0 ? urls : null;
}

/** One `url.<base>.insteadOf` (or pushInsteadOf) rewrite, as git config lists it. */
interface UrlRewrite {
  /** The `<base>` git substitutes for a matched prefix. */
  replacement: string;
  /** The prefix the candidate destination must start with. */
  prefix: string;
  /** True for `pushInsteadOf`, which outranks `insteadOf` while pushing. */
  push: boolean;
}

function urlRewrites(realGit: string, prefixArgs: string[]): UrlRewrite[] {
  const result = runGitProbe(
    realGit,
    [
      ...prefixArgs,
      "config",
      "--null",
      // POSIX ERE, and git downcases the variable name: match either case.
      "--get-regexp",
      "^url\\..*\\.([pP]ush)?[iI]nstead[oO]f$",
    ],
    process.cwd(),
    process.env,
  );
  if (!result.ok) return [];
  const rewrites: UrlRewrite[] = [];
  // `git config --null` writes one `key\nvalue\0` record per match; a key's
  // value may repeat, and each value is its own rewrite. The section and
  // the variable name are case-folded by git; the subsection — the `<base>`
  // URL — keeps its case.
  for (const record of result.stdout.split("\0")) {
    if (record === "") continue;
    const newline = record.indexOf("\n");
    if (newline < 0) continue;
    const key = record.slice(0, newline);
    const folded = key.toLowerCase();
    const pushSuffix = ".pushinsteadof";
    const suffix = folded.endsWith(pushSuffix)
      ? ".pushinsteadof"
      : folded.endsWith(".insteadof")
        ? ".insteadof"
        : null;
    if (suffix === null || !folded.startsWith("url.")) continue;
    rewrites.push({
      replacement: key.slice("url.".length, key.length - suffix.length),
      prefix: record.slice(newline + 1),
      push: suffix === ".pushinsteadof",
    });
  }
  return rewrites;
}

/**
 * The destination git actually writes to for an explicit URL or path: the
 * longest matching `url.*.pushInsteadOf` prefix — or, when none matches, the
 * longest `insteadOf` one — replaced by its base, exactly as `git
 * remote get-url` expands a named remote. A local-looking spelling that a
 * rewrite turns into a network URL is therefore checked as what it is.
 */
function applyUrlRewrites(rewrites: UrlRewrite[], target: string): string {
  let winner: UrlRewrite | null = null;
  for (const rewrite of rewrites) {
    if (!target.startsWith(rewrite.prefix)) continue;
    if (
      winner === null ||
      (rewrite.push && !winner.push) ||
      (rewrite.push === winner.push &&
        rewrite.prefix.length > winner.prefix.length)
    ) {
      winner = rewrite;
    }
  }
  return winner === null
    ? target
    : winner.replacement + target.slice(winner.prefix.length);
}

function resolvePushUrls(
  realGit: string,
  prefixArgs: string[],
  subArgs: string[],
): string[] | null {
  const { explicit, unreadable } = parsePushTargets(subArgs);
  // An option spelling this parser cannot classify (git accepts unambiguous
  // abbreviations of its long options) may name a destination it never saw:
  // refuse the push rather than validate a remote the invocation may
  // override, exactly as an unreadable remote listing already does.
  if (unreadable !== null) return null;
  if (explicit.length === 0) return allRemotePushUrls(realGit, prefixArgs);
  const rewrites = urlRewrites(realGit, prefixArgs);
  const urls = explicit.flatMap((target) => {
    const resolved = remotePushUrls(realGit, prefixArgs, target);
    if (resolved?.length) return resolved;
    // Not a named remote: the target is an explicit URL or path, whose
    // spelling git itself rewrites before sending — approve the rewritten
    // destination, never its unreadable local spelling.
    return [applyUrlRewrites(rewrites, target)];
  });
  return urls.length > 0 ? urls : null;
}

/** A positively identified scratch location: rooted inside the temp
 * directory the install-time process resolved, where a pass's own test
 * fixtures live and a person's real checkouts do not. Anything else —
 * another real checkout, a bare repo elsewhere — is not scratch, whatever
 * it is called. */
function isWithinTempRoot(path: string, config: ShimConfig): boolean {
  if (config.tempRoot === null) return false;
  const resolved = normalizePathEntry(path);
  const root = normalizePathEntry(config.tempRoot);
  return resolved === root || resolved.startsWith(`${root}/`);
}

function isSafeScratchDestination(
  url: string,
  effectiveCwd: string,
  config: ShimConfig,
): boolean {
  const localPath = localPathFromUrl(url, effectiveCwd);
  if (localPath === null || config.drivenCommonDir === null) return false;
  // Only a positively identified scratch destination may be written: a
  // local-looking path outside the temp root is some other repository.
  if (!isWithinTempRoot(localPath, config)) return false;
  if (isSameOrNested(localPath, config.drivenCommonDir)) return false;
  if (
    config.drivenWorktree !== null &&
    isSameOrNested(localPath, config.drivenWorktree)
  ) {
    return false;
  }
  return !config.drivenRemotes.some((remote) => sameDir(localPath, remote));
}

function resolveTargetCommonDir(
  realGit: string,
  prefixArgs: string[],
  effectiveCwd: string,
): string | null {
  const common = runGitProbe(
    realGit,
    [...prefixArgs, "rev-parse", "--git-common-dir"],
    process.cwd(),
    process.env,
  );
  const rawCommon = common.ok ? common.stdout.trim() : "";
  return rawCommon === ""
    ? null
    : safeRealpath(resolve(effectiveCwd, rawCommon));
}

/**
 * The working tree the invocation would write into, resolved under the
 * invocation's own prefix arguments, working directory and environment —
 * `--work-tree`, `GIT_WORK_TREE` and `core.worktree` all shape the answer,
 * so only git's own resolution establishes where the merge lands. Null when
 * git cannot name one (a bare repository, or an unreadable probe).
 */
function resolveTargetWorktree(
  realGit: string,
  prefixArgs: string[],
): string | null {
  const toplevel = runGitProbe(
    realGit,
    [...prefixArgs, "rev-parse", "--show-toplevel"],
    process.cwd(),
    process.env,
  );
  if (!toplevel.ok) return null;
  return safeRealpath(toplevel.stdout.trim());
}

/**
 * Permit `git merge` and local-only `git push` inside a positively
 * identified scratch repository (such as a unit test's temporary repo,
 * rooted inside the OS temp directory) that is neither the driven
 * repository nor pushing to a network or driven-repository remote.
 */
function isIsolatedScratchGitOp(
  realGit: string,
  args: string[],
  config: ShimConfig,
): boolean {
  if (config.drivenCommonDir === null) return false;
  const { prefixArgs, subcommand, subArgs, effectiveCwd } =
    parseGitCommand(args);
  const targetCommonDir = resolveTargetCommonDir(
    realGit,
    prefixArgs,
    effectiveCwd,
  );
  if (
    targetCommonDir === null ||
    sameDir(targetCommonDir, config.drivenCommonDir)
  ) {
    return false;
  }
  // Not every other repository is scratch: only one rooted inside the OS
  // temp directory is, so a pass cannot merge into or pull from some other
  // real checkout by pointing git at it.
  if (!isWithinTempRoot(targetCommonDir, config)) return false;
  if (subcommand === "merge" || subcommand === "pull") {
    // The common directory is not where a merge writes: the invocation's
    // effective working tree is. A scratch common directory with a
    // `--work-tree` outside the temp root — or a bare repository, whose
    // worktree probe cannot resolve — gets no exception, whatever the
    // common directory says.
    const targetWorktree = resolveTargetWorktree(realGit, prefixArgs);
    return (
      targetWorktree !== null &&
      isWithinTempRoot(targetWorktree, config) &&
      (config.drivenWorktree === null ||
        !isSameOrNested(targetWorktree, config.drivenWorktree))
    );
  }
  if (subcommand !== "push") return false;
  const urls = resolvePushUrls(realGit, prefixArgs, subArgs);
  return (
    urls?.every((url) => isSafeScratchDestination(url, effectiveCwd, config)) ??
    false
  );
}

function readConfig(path: string): ShimConfig | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (
      !isRecord(parsed) ||
      typeof parsed.shimDir !== "string" ||
      (parsed.drivenCommonDir !== null &&
        typeof parsed.drivenCommonDir !== "string") ||
      (parsed.drivenWorktree !== null &&
        typeof parsed.drivenWorktree !== "string") ||
      (parsed.drivenPr !== null && typeof parsed.drivenPr !== "string") ||
      !Array.isArray(parsed.drivenRemotes) ||
      !parsed.drivenRemotes.every((item) => typeof item === "string") ||
      (parsed.tempRoot !== null && typeof parsed.tempRoot !== "string")
    ) {
      return null;
    }
    return {
      shimDir: parsed.shimDir,
      drivenCommonDir: parsed.drivenCommonDir,
      drivenWorktree: parsed.drivenWorktree,
      drivenPr: parsed.drivenPr,
      drivenRemotes: parsed.drivenRemotes,
      tempRoot: parsed.tempRoot,
    };
  } catch (error) {
    swallow(error, "the pass-guard shim configuration could not be parsed");
    return null;
  }
}

/**
 * The configuration a pass-guard shim installation recorded: what the
 * install-time — driver-side — process resolved about the repository it
 * drives (worktree, common dir, remotes), the pull request the driver's own
 * environment named, and the temp root then in effect. The exempt entries a
 * pass may invoke (`start-merge.ts`) re-read this recorded identity instead
 * of trusting the pass's rewritable environment, so the pass's `$DRIVE_PR_*`
 * variables cannot substitute another. The record is a file the same
 * operating-system user can rewrite, so it is an accepted same-user
 * bypass rather than a boundary this check enforces; an unreadable
 * configuration is a refusal all the same, never a weaker check. Null when
 * the directory's configuration cannot be read.
 */
export function readPassGuardShimConfig(shimDir: string): ShimConfig | null {
  return readConfig(join(shimDir, "config.json"));
}

/**
 * The shell-convention exit status for a signal name, so a caller can tell a
 * killed child from an ordinary failure; an unmapped signal still reads as
 * "killed by a signal" (128) rather than as success or failure.
 */
const SIGNAL_NUMBERS: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGILL: 4,
  SIGTRAP: 5,
  SIGABRT: 6,
  SIGBUS: 7,
  SIGFPE: 8,
  SIGKILL: 9,
  SIGUSR1: 10,
  SIGSEGV: 11,
  SIGUSR2: 12,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGTERM: 15,
};

function forwardToReal(realBinary: string, args: string[]): number {
  const result = Bun.spawnSync([realBinary, ...args], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: process.env,
  });
  if (result.exitCode !== null) return result.exitCode;
  const signal = result.signalCode;
  if (signal != null) return 128 + (SIGNAL_NUMBERS[signal] ?? 0);
  return 1;
}

/**
 * Why a git-like invocation whose environment supplies configuration is
 * refused: its subcommand may be an alias that very configuration defines
 * — `GIT_CONFIG_COUNT` with an `alias.*` pair is enough to expand an
 * ordinary-looking word into a push — so the guard resolves the word under
 * the invocation's own configuration and refuses any answer at all, the
 * same rule an inline `-c alias.*` spelling already gets. Git never expands
 * an alias over one of its own built-in commands, so a probe that resolves
 * to nothing proves the invocation safe, and a probe that cannot run at all
 * proves nothing.
 */
function envDefinedAliasRefusal(
  realGit: string,
  args: string[],
): string | null {
  if (!gitAliasCapableConfigEnv(process.env)) return null;
  const { prefixArgs, subcommand } = parseGitCommand(args);
  if (subcommand === "" || subcommand.startsWith("-")) return null;
  const probe = runGitProbe(
    realGit,
    [...prefixArgs, "config", "--get", `alias.${subcommand}`],
    process.cwd(),
    process.env,
  );
  if (probe.code === 1) return null; // no such alias: a builtin git never expands over
  if (probe.code !== 0) {
    return "drive pass guard: refusing a git command whose configuration the environment overrides and the guard could not inspect; run the literal subcommand with the default configuration files";
  }
  return `drive pass guard: refusing a git alias the invocation's own environment defines (alias.${subcommand}); run the literal subcommand instead`;
}

function runShimMain(argv: string[]): number {
  const [configPath = "", tool = "", ...args] = argv;
  const config = configPath === "" ? null : readConfig(configPath);
  if (config === null || tool === "") {
    process.stderr.write(
      "drive pass guard: refusing a guarded command because its shim configuration could not be read\n",
    );
    return 2;
  }
  const realBinary = findRealBinary(tool, process.env, config.shimDir);
  if (realBinary === null) {
    process.stderr.write(`${tool}: command not found\n`);
    return 127;
  }
  const refusal = refusalForArgv([tool, ...args], { [PASS_GUARD_ENV]: "1" });
  if (refusal !== null) {
    if (tool === "git" && isIsolatedScratchGitOp(realBinary, args, config)) {
      return forwardToReal(realBinary, args);
    }
    process.stderr.write(`${refusal}\n`);
    return 2;
  }
  if (tool === "git" || tool === "hub") {
    const aliasRefusal = envDefinedAliasRefusal(realBinary, args);
    if (aliasRefusal !== null) {
      process.stderr.write(`${aliasRefusal}\n`);
      return 2;
    }
  }
  return forwardToReal(realBinary, args);
}

if (import.meta.main) {
  process.exitCode = runShimMain(process.argv.slice(2));
}
