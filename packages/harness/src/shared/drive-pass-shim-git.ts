/**
 * Git invocation parsing, probing, and push-destination resolution for the
 * process-boundary command shims (`drive-pass-shim.ts`).
 *
 * A shim that sees a guarded `git push` must establish the destination the
 * invocation writes to before it may exempt a scratch push: option spellings
 * git recognizes, an attached `--name=value`, a configured alias, and a
 * `url.*.insteadOf` rewrite all shape that destination. These helpers are
 * pure string and probe work — they read the real `git` binary through
 * `runGitProbe` and never execute a push — so the shim can decide whether
 * the destination is a positively identified scratch repository.
 */

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { swallow } from "../../../../plugin/shared/errors.ts";
import { windowsCommand } from "../../../../plugin/shared/windows-command.ts";

const GIT_PREFIX_OPTIONS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--attr-source",
  "--shallow-file",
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

export function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function normalizePathEntry(entry: string): string {
  return safeRealpath(entry.replace(/[\\/]+$/, "") || entry);
}

/**
 * Prepare a resolved binary invocation for direct `spawnSync`: native images
 * run directly, while Windows `.cmd`/`.bat` launchers are wrapped through
 * `windowsCommand` so `cmd.exe` executes them with verbatim escaping.
 */
export function prepareChildLaunch(
  program: string,
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
} {
  return platform === "win32"
    ? windowsCommand([program, ...args], { cwd, env })
    : { command: program, args };
}

export function runGitProbe(
  realGit: string,
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
): { ok: boolean; code: number | null; stdout: string } {
  let launch: ReturnType<typeof prepareChildLaunch>;
  try {
    launch = prepareChildLaunch(realGit, args, cwd, env);
  } catch (error) {
    swallow(error, "the git probe command could not be prepared for execution");
    return { ok: false, code: null, stdout: "" };
  }
  const result = spawnSync(launch.command, launch.args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 5000,
    killSignal: "SIGKILL",
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
  });
  return {
    ok: !result.error && result.status === 0,
    code: result.error ? null : result.status,
    stdout: result.stdout ?? "",
  };
}

export function nonEmptyLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

export function parseGitCommand(args: string[]): {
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

export function isSameOrNested(pathA: string, pathB: string): boolean {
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
    /^--no-/.test(name)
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
    /^--no-/.test(arg)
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

export function resolvePushUrls(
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
