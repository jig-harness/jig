// Scope: the `jig` command on PATH: `~/.local/bin/jig` (`jig.cmd` on Windows),
// a small script an install writes and `jig uninstall --machine` removes. It
// starts the minimal launcher from its own copy under the Jig home
// (`launcher-copy.ts`) with one Bun, by absolute path, in the caller's own
// environment. The launcher checks the installed set on every start.
//
// The script carries a marker line, so a file at that path that Jig did not
// write is never replaced or removed.
import { lstatSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { errnoCode } from "../../../plugin/shared/errors.ts";
import { jigStatePath } from "../../../plugin/shared/jig-home.ts";
import { shellWords } from "./shared/shell-words.ts";
import {
  LAUNCHER_CONFIG,
  LAUNCHER_ENTRY,
  launcherDirectory,
  launcherRoot,
  removeUnfinishedLauncherCopies,
  staleLauncherFiles,
  writeLauncherCopy,
} from "./launcher-copy.ts";
import { writeMachineFile } from "./atomic-machine-file.ts";
import { insideCheckout } from "./outside-checkout.ts";
import { errorName, type Outcome, ok, refuse } from "./refusal.ts";

/** The Bun Jig tests with: `mise.toml`'s, kept equal by `bun run pins`. */
export const TESTED_BUN = "1.5.0";

/** The line that marks the script as one an install wrote. */
export const MARKER = "jig: written by jig install";

/** What each refresh or removal says of one machine file. */
export interface MachineResult {
  /** `jig command`, `jig-gc job`, `codex turn-budget hook`. */
  readonly target: string;
  readonly outcome: "refreshed" | "unchanged" | "skipped" | "failed";
  readonly detail: string;
}

/** Whether `home` is the user's own `~/.jig`, which the command and the Codex hook belong to. */
export const isDefaultHome = (home: string): boolean =>
  resolve(home) === join(homedir(), ".jig");

/** Where the command is written: `~/.local/bin/jig`, or `jig.cmd` on Windows. */
export function commandPath(
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
): string {
  return join(home, ".local", "bin", platform === "win32" ? "jig.cmd" : "jig");
}

/** The launcher copy an earlier release's command ran, which a removal deletes too. */
const earlierLauncherDirectory = (home?: string): string =>
  home === undefined
    ? jigStatePath("launcher")
    : join(home, ".local", "state", "jig", "launcher");

const shellQuote = (value: string): string =>
  `'${value.replace(/'/g, "'\\''")}'`;

/** The words the script runs: Bun, its flags, the launcher, and the separators. */
function words(bun: string, directory: string): string[] {
  return [
    bun,
    "--no-env-file",
    `--config=${join(directory, LAUNCHER_CONFIG)}`,
    join(directory, LAUNCHER_ENTRY),
    "--",
    "--",
  ];
}

/**
 * The script: a POSIX shell script that `exec`s the launcher, or a Windows
 * batch file. The first `--` is Bun's own and is swallowed; the second is the
 * launcher's separator, so every argument after it reaches the harness.
 */
export function commandText(
  bun: string,
  directory: string,
  platform: NodeJS.Platform = process.platform,
): Outcome<string> {
  const command = words(bun, directory);
  if (command.some((value) => /[\r\n\0]/.test(value)))
    return refuse(
      "invalid-request",
      "the jig command cannot name a path with a line break or NUL",
    );
  const purpose = "starts the installed jig harness through its launcher";
  if (platform === "win32") {
    if (command.some((value) => value.includes('"')))
      return refuse(
        "invalid-request",
        "the jig command cannot name a path with a double quote",
      );
    const quoted = command.map((value) => `"${value.replace(/%/g, "%%")}"`);
    return ok(
      `@echo off\r\nrem ${MARKER}; ${purpose}.\r\nsetlocal\r\n${quoted.join(" ")} %*\r\n`,
    );
  }
  return ok(
    `#!/bin/sh\n# ${MARKER}; ${purpose}.\nexec ${command.map(shellQuote).join(" ")} "$@"\n`,
  );
}

/** What stands at the command's path. */
export type CommandState =
  | { readonly kind: "absent" }
  | { readonly kind: "foreign" }
  | {
      readonly kind: "ours";
      readonly text: string;
      /** The Bun the script names; null when the script cannot be read. */
      readonly bun: string | null;
      /** The launcher the script runs; null when the script cannot be read. */
      readonly launcher: string | null;
      /** Whether the script runs the launcher copy in this form. */
      readonly current: boolean;
    };

/** The words of the `exec` line (or the batch line) of a script of ours; null when it has none. */
function scriptWords(text: string): string[] | null {
  if (text.startsWith("@echo off")) {
    const line = text.split(/\r?\n/).find((entry) => entry.endsWith(" %*"));
    return line === undefined
      ? null
      : [...line.matchAll(/"([^"]*)"/g)].map((match) =>
          (match[1] as string).replace(/%%/g, "%"),
        );
  }
  const line = /^exec (.*) "\$@"$/m.exec(text)?.[1];
  return line === undefined ? null : shellWords(line);
}

/** Reads what stands at `path`: a symbolic link, a directory or text without the marker is not ours. */
export function readCommand(
  path: string,
  directory: string,
  platform: NodeJS.Platform = process.platform,
): CommandState {
  let text: string;
  try {
    if (!lstatSync(path).isFile()) return { kind: "foreign" };
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { kind: "absent" };
    throw error;
  }
  if (!text.includes(MARKER)) return { kind: "foreign" };
  const found = scriptWords(text);
  const bun = found?.[0] ?? null;
  const expected = bun === null ? null : commandText(bun, directory, platform);
  return {
    kind: "ours",
    text,
    bun,
    launcher: found?.[3] ?? null,
    current: expected?.ok === true && expected.value === text,
  };
}

/** Whether `home` may rewrite or remove the command: the user's own home takes over any Jig wrote, another home only its own. */
export function belongsTo(
  state: Extract<CommandState, { kind: "ours" }>,
  home: string,
): boolean {
  return (
    isDefaultHome(home) ||
    state.launcher?.startsWith(`${launcherRoot(home)}${sep}`) === true
  );
}

const anotherHome = (path: string): string =>
  `${path} belongs to another Jig home`;

/** Why `bun` may not be the Bun the command runs, or `undefined`. */
export function bunProblem(bun: string): string | undefined {
  if (!isAbsolute(bun)) return `--bun ${bun} is not an absolute path`;
  try {
    const stat = statSync(bun);
    if (!stat.isFile() || (stat.mode & 0o111) === 0)
      return `--bun ${bun} is not a program`;
  } catch (error) {
    return errnoCode(error) === "ENOENT"
      ? `--bun ${bun} does not exist`
      : `--bun ${bun} cannot be read (${errorName(error)})`;
  }
  return insideCheckout(bun)
    ? `--bun ${bun} is inside a git checkout, where a branch change could replace it`
    : undefined;
}

/** Refuses a file at the command's path that this home may not replace, before anything is installed. */
export function checkCommandPath(
  home: string,
  platform: NodeJS.Platform = process.platform,
): Outcome<void> {
  const path = commandPath(platform);
  let state: CommandState;
  try {
    state = readCommand(path, launcherDirectory(home), platform);
  } catch (error) {
    return refuse(
      "invalid-request",
      `${path} cannot be read (${errorName(error)}), so the jig command cannot be written`,
    );
  }
  if (state.kind === "foreign")
    return refuse(
      "invalid-request",
      `${path} exists and Jig did not write it; move it aside, then install again`,
    );
  return state.kind === "ours" && !belongsTo(state, home)
    ? refuse(
        "invalid-request",
        `${anotherHome(path)}; install without --bun to leave it`,
      )
    : ok(undefined);
}

function commandNeedsWrite(
  state: CommandState,
  path: string,
  text: string,
  platform: NodeJS.Platform,
): boolean {
  return (
    state.kind !== "ours" ||
    state.text !== text ||
    (platform !== "win32" && (statSync(path).mode & 0o100) === 0)
  );
}

/** Whether `directory` is one of PATH's entries. */
function onPath(directory: string): boolean {
  const target = resolve(directory);
  return (process.env.PATH ?? "")
    .split(delimiter)
    .some((entry) => entry !== "" && resolve(entry) === target);
}

/** What a person does when the command's folder is not on PATH, or undefined when it is. */
export function pathHint(
  directory: string = dirname(commandPath()),
): string | undefined {
  return onPath(directory)
    ? undefined
    : `${directory} is not on PATH: add it to your shell's PATH to run jig by name`;
}

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** What a refresh did, in words: the copy, the script, and a `PATH` hint. */
function refreshDetail(
  path: string,
  directory: string,
  copied: boolean,
  wrote: boolean,
): string {
  return [
    copied ? `copied the launcher to ${directory}` : null,
    wrote ? `wrote ${path}` : null,
    wrote ? pathHint(dirname(path)) : null,
  ]
    .filter((part) => part !== null && part !== undefined)
    .join("; ");
}

/**
 * Brings the command to this release's form: the launcher copy from this
 * harness and the script that runs it, keeping the Bun the script names (or
 * `bun`, when given). A file Jig did not write, a command of another Jig
 * home, or no command and no `bun`, is left alone. The copy the earlier
 * script ran stays for starts that may still be reading it.
 */
export function refreshCommand(
  home: string,
  bun?: string,
  platform: NodeJS.Platform = process.platform,
): MachineResult {
  const target = "jig command";
  const result = (
    outcome: MachineResult["outcome"],
    detail: string,
  ): MachineResult => ({ target, outcome, detail });
  const path = commandPath(platform);
  const directory = launcherDirectory(home);
  try {
    const state = readCommand(path, directory, platform);
    if (state.kind === "foreign")
      return result("skipped", `${path} was not written by Jig`);
    if (state.kind === "ours" && !belongsTo(state, home))
      return result("skipped", anotherHome(path));
    const chosen = bun ?? (state.kind === "ours" ? state.bun : null);
    if (state.kind === "absent" && bun === undefined)
      return result("skipped", "not installed");
    if (chosen === null)
      return result(
        "failed",
        `cannot read what ${path} runs; install again with --bun <path>`,
      );
    const bad = bunProblem(chosen);
    if (bad !== undefined)
      return result(
        "failed",
        `${bad}; run jig install --bun <the absolute path of Bun ${TESTED_BUN} or newer> to write it`,
      );
    const text = commandText(chosen, directory, platform);
    if (!text.ok) return result("failed", text.reason);
    const stale = staleLauncherFiles(directory);
    const changed = commandNeedsWrite(state, path, text.value, platform);
    if (stale.length === 0 && !changed) {
      removeUnfinishedLauncherCopies(home);
      return result("unchanged", "its launcher copy and script are current");
    }
    // The copy lands before the script that names it.
    if (stale.length > 0) writeLauncherCopy(home);
    if (changed) writeMachineFile(path, text.value, 0o755);
    removeUnfinishedLauncherCopies(home);
    return result(
      "refreshed",
      refreshDetail(path, directory, stale.length > 0, changed),
    );
  } catch (error) {
    return result("failed", message(error));
  }
}

/** The removal's preview, then, with `confirm`, the script and the launcher copies; a command of another Jig home stays. */
export function removeCommand(
  home: string,
  options: { confirm: boolean },
  platform: NodeJS.Platform = process.platform,
): { message: string; failed: boolean } {
  const path = commandPath(platform);
  try {
    const state = readCommand(path, launcherDirectory(home), platform);
    const verb = options.confirm ? "removed" : "would be removed";
    const remove = state.kind === "ours" && belongsTo(state, home);
    const line =
      state.kind === "absent"
        ? `${path} does not exist`
        : remove
          ? `${path} ${verb}, with its launcher copies`
          : state.kind === "ours"
            ? `${anotherHome(path)} and stays`
            : `${path} was not written by Jig and stays`;
    if (options.confirm) {
      if (remove) rmSync(path, { force: true });
      rmSync(launcherRoot(home), { recursive: true, force: true });
      if (isDefaultHome(home))
        rmSync(earlierLauncherDirectory(), { recursive: true, force: true });
    }
    return { message: `The jig command: ${line}`, failed: false };
  } catch (error) {
    return {
      message: `The jig command: could not be removed (${message(error)})`,
      failed: true,
    };
  }
}
