/**
 * Where a provider account's credential command runs, and which program it
 * runs: the one policy every resolution of a credential reference follows.
 *
 * The command is run in the home directory, never in the directory the
 * resolving process started in, which can be a launch's checkout. Its first
 * word is a bare name, looked up on `PATH`, or an absolute path; a relative
 * path (`./op`, `bin/op`) would resolve against that working directory, so
 * the machine file refuses it at load and a resolution refuses it again. The
 * command's `PATH` keeps only its absolute entries: an empty or relative
 * entry would search a working directory as well. A bare name is resolved
 * to its absolute path on that `PATH` before the command starts, so no
 * platform's own search order (the current directory first, on Windows)
 * decides what runs.
 */
import { homedir } from "node:os";
import { delimiter, isAbsolute } from "node:path";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";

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

/** `value`, a search path, with only its absolute entries, in their order. */
export function trustedSearchPath(value: string): string {
  return value
    .split(delimiter)
    .filter((entry) => entry !== "" && isFullPath(entry))
    .join(delimiter);
}

/** `env` with every `PATH` variable, whatever its letter case, kept to its absolute entries. */
export function trustedCommandEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const out = { ...env };
  for (const [name, value] of Object.entries(env))
    if (name.toUpperCase() === "PATH" && value !== undefined)
      out[name] = trustedSearchPath(value);
  return out;
}

/** The `PATH` of `env`, whatever its letter case; empty when it has none. */
function searchPathOf(env: Record<string, string | undefined>): string {
  for (const [name, value] of Object.entries(env))
    if (name.toUpperCase() === "PATH" && value !== undefined) return value;
  return "";
}

/** The working directory and the program a credential command runs. */
export interface CredentialLaunch {
  cwd: string;
  program: string;
  env: Record<string, string | undefined>;
}

/**
 * How `program`, the command's first word, runs under `env`: in the home
 * directory, with a `PATH` of absolute entries, as an absolute path; or why
 * it cannot.
 */
export function credentialLaunch(
  program: string,
  env: Record<string, string | undefined>,
  home: string = homedir(),
): Outcome<CredentialLaunch, "unauthorized"> {
  if (isRelativeCommandPath(program))
    return failed("unauthorized", RELATIVE_COMMAND);
  if (!isFullPath(home))
    return failed(
      "unauthorized",
      "the credential command has no home directory to run in",
    );
  const trusted = trustedCommandEnv(env);
  if (isFullPath(program)) return ok({ cwd: home, program, env: trusted });
  const found = Bun.which(program, {
    PATH: searchPathOf(trusted),
    cwd: home,
  });
  if (found === null || !isFullPath(found))
    return failed(
      "unauthorized",
      `the credential command ${program} is not found on the absolute entries of its PATH`,
    );
  return ok({ cwd: home, program: found, env: trusted });
}
