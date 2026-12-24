/**
 * Where a provider account's credential command runs, and which program it
 * runs: the one policy every resolution of a credential reference follows.
 *
 * The command is run in the home directory, never in the directory the
 * resolving process started in. Its first
 * word is a bare name, looked up on `PATH`, or an absolute path; a relative
 * path (`./op`, `bin/op`) would resolve against that working directory, so
 * the machine file refuses it at load and a resolution refuses it again. The
 * command's `PATH` keeps only its absolute entries: an empty or relative
 * entry would search a working directory as well. A bare name is resolved
 * to its absolute path on that `PATH` before the command starts, so no
 * platform's own search order (the current directory first, on Windows)
 * decides what runs. Repository callers supply their checkout boundaries.
 * Host calls without a checkout use the same search from any directory.
 */
import { homedir } from "node:os";
import { realpathSync } from "node:fs";
import { delimiter, isAbsolute, relative, resolve, sep } from "node:path";
import { swallow } from "../../../../../plugin/shared/errors.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";

/**
 * Whether `path` is absolute and names its root in full: on Windows with its
 * drive or as a network path, since a path from the root of the current
 * drive (`\tools`) depends on the working directory's drive.
 */
function isFullPath(path: string): boolean {
  if (process.platform === "win32")
    return /^[A-Za-z]:[\\/]/.test(path) || /^[\\/]{2}/.test(path);
  return isAbsolute(path);
}

/** Whether `word` names a program by a path relative to a working directory. */
export function isRelativeCommandPath(word: string): boolean {
  if (isFullPath(word)) return false;
  const separators = process.platform === "win32" ? /[/\\:]/ : /\//;
  return separators.test(word);
}

/** The reason a relative command path is refused, at load and at a resolution alike. */
export const RELATIVE_COMMAND =
  "credential_command[0] must be a bare program name looked up on PATH or an absolute path; a relative path would resolve against whatever directory the command runs in";

/** Whether `path` is `directory` itself or a path below it. */
function isInDirectory(path: string, directory: string): boolean {
  const fromDirectory = relative(resolve(directory), resolve(path));
  return (
    fromDirectory === "" ||
    (!fromDirectory.startsWith(`..${sep}`) &&
      fromDirectory !== ".." &&
      !isAbsolute(fromDirectory))
  );
}

/** The canonical target of a filesystem path, or `null` when it cannot be read. */
function canonicalPath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch (error) {
    swallow(error, "the credential command path target could not be read");
    return null;
  }
}

type UntrustedDirectories = string | readonly string[];

/** Resolve every boundary before trusting any executable location. */
function checkoutBoundaries(directories: UntrustedDirectories): {
  written: readonly string[];
  canonical: string[];
} {
  const written = typeof directories === "string" ? [directories] : directories;
  const canonical: string[] = [];
  for (const directory of written) {
    const path = isFullPath(directory) ? canonicalPath(directory) : null;
    if (path === null) return { written, canonical: [] };
    canonical.push(path);
  }
  return { written, canonical };
}

function outsideCheckouts(
  path: string,
  directories: readonly string[],
): boolean {
  return directories.every((directory) => !isInDirectory(path, directory));
}

/** `value`, a search path with only absolute entries outside the checkouts. */
export function trustedSearchPath(
  value: string,
  untrustedDirectories: UntrustedDirectories = [],
): string {
  const boundaries = checkoutBoundaries(untrustedDirectories);
  if (boundaries.canonical.length !== boundaries.written.length) return "";
  return value
    .split(delimiter)
    .flatMap((entry) => {
      if (!isFullPath(entry) || !outsideCheckouts(entry, boundaries.written))
        return [];
      const canonical = canonicalPath(entry);
      return canonical === null ||
        !outsideCheckouts(canonical, boundaries.canonical)
        ? []
        : [canonical];
    })
    .join(delimiter);
}

/** `env` with every `PATH` variable, whatever its letter case, kept to trusted entries. */
export function trustedCommandEnv(
  env: Record<string, string | undefined>,
  untrustedDirectories: UntrustedDirectories = [],
): Record<string, string | undefined> {
  const out = { ...env };
  for (const [name, value] of Object.entries(env))
    if (name.toUpperCase() === "PATH" && value !== undefined)
      out[name] = trustedSearchPath(value, untrustedDirectories);
  return out;
}

/** The `PATH` of `env`, whatever its letter case; empty when it has none. */
function searchPathOf(env: Record<string, string | undefined>): string {
  for (const [name, value] of Object.entries(env))
    if (name.toUpperCase() === "PATH" && value !== undefined) return value;
  return "";
}

/** The working directory, verified executable and invocation of a credential command. */
export interface CredentialLaunch {
  cwd: string;
  program: string;
  /**
   * The selected path, when it differs from `program`, as the child's
   * `argv[0]`. A native executable sees it; an interpreter script started by
   * its `#!` line sees the canonical `program` as its script path instead.
   */
  argv0?: string;
  env: Record<string, string | undefined>;
}

/**
 * How `program`, the command's first word, runs under `env`: in the home
 * directory, with a `PATH` outside the supplied checkouts, as an absolute
 * path; or why it cannot.
 */
export function credentialLaunch(
  program: string,
  env: Record<string, string | undefined>,
  home: string = homedir(),
  untrustedDirectories: UntrustedDirectories = [],
): Outcome<CredentialLaunch, "credential-command"> {
  if (isRelativeCommandPath(program))
    return failed("credential-command", RELATIVE_COMMAND);
  if (!isFullPath(home))
    return failed(
      "credential-command",
      "the credential command has no home directory to run in",
    );
  const boundaries = checkoutBoundaries(untrustedDirectories);
  if (boundaries.canonical.length !== boundaries.written.length)
    return failed(
      "credential-command",
      "the credential command could not verify a checkout boundary",
    );
  const trusted = trustedCommandEnv(env, untrustedDirectories);
  const launch = (path: string): CredentialLaunch | null => {
    const canonical = canonicalPath(path);
    if (
      canonical === null ||
      !outsideCheckouts(canonical, boundaries.canonical)
    )
      return null;
    return {
      cwd: home,
      program: canonical,
      ...(path === canonical ? {} : { argv0: path }),
      env: trusted,
    };
  };
  if (isFullPath(program)) {
    const absolute = launch(program);
    return absolute === null
      ? failed(
          "credential-command",
          `the credential command ${program} is not a readable target outside the launch checkout`,
        )
      : ok(absolute);
  }
  for (const directory of searchPathOf(trusted).split(delimiter)) {
    if (directory === "") continue;
    const found = Bun.which(program, { PATH: directory, cwd: directory });
    if (found === null || !isInDirectory(found, directory)) continue;
    const candidate = launch(found);
    if (candidate !== null) return ok(candidate);
  }
  return failed(
    "credential-command",
    `the credential command ${program} is not found on the absolute entries of its PATH`,
  );
}
