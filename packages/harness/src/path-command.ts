// Scope: the `jig` command on PATH: `~/.local/bin/jig` (`jig.cmd` on Windows),
// a small script an install writes and `jig uninstall --machine` removes. It
// starts the minimal launcher from its own copy under the Jig home
// (`launcher-copy.ts`) with one Bun, by absolute path, in the caller's own
// environment. The launcher checks the installed set on every start.
//
// The script carries a marker line, so a file at that path that Jig did not
// write is never replaced or removed.
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { shellWords } from "../../../plugin/shared/shell-words.ts";
import {
  LAUNCHER_CONFIG,
  LAUNCHER_ENTRY,
  launcherDirectory,
  staleLauncherFiles,
  writeLauncherCopy,
} from "./launcher-copy.ts";
import { insideCheckout } from "./outside-checkout.ts";
import { type Outcome, ok, refuse } from "./refusal.ts";

/** The line that marks the script as one an install wrote. */
export const MARKER = "jig: written by jig install";

/** What each refresh or removal says of one machine file. */
export interface MachineResult {
  /** `jig command`, `jig-gc job`, `codex turn-budget hook`. */
  readonly target: string;
  readonly outcome: "refreshed" | "unchanged" | "skipped" | "failed";
  readonly detail: string;
}

/** Where the command is written: `~/.local/bin/jig`, or `jig.cmd` on Windows. */
export function commandPath(
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
): string {
  return join(home, ".local", "bin", platform === "win32" ? "jig.cmd" : "jig");
}

/** The launcher copy an earlier release's command ran, which a removal deletes too. */
const earlierLauncherDirectory = (home = homedir()): string =>
  join(home, ".local", "state", "jig", "launcher");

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
    current: expected?.ok === true && expected.value === text,
  };
}

/** Why `bun` may not be the Bun the command runs, or `undefined`. */
export function bunProblem(bun: string): string | undefined {
  if (!isAbsolute(bun)) return `--bun ${bun} is not an absolute path`;
  try {
    const stat = statSync(bun);
    if (!stat.isFile() || (stat.mode & 0o111) === 0)
      return `--bun ${bun} is not a program`;
  } catch {
    return `--bun ${bun} does not exist`;
  }
  return insideCheckout(bun)
    ? `--bun ${bun} is inside a git checkout, where a branch change could replace it`
    : undefined;
}

/** Refuses a file at the command's path that Jig did not write, before anything is installed. */
export function checkCommandPath(
  home: string,
  platform: NodeJS.Platform = process.platform,
): Outcome<void> {
  const path = commandPath(platform);
  return readCommand(path, launcherDirectory(home), platform).kind === "foreign"
    ? refuse(
        "invalid-request",
        `${path} exists and Jig did not write it; move it aside, then install again`,
      )
    : ok(undefined);
}

/** Writes the script whole: staged beside it, then renamed. */
function writeScript(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o755 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Whether `directory` is one of PATH's entries. */
function onPath(directory: string): boolean {
  const target = resolve(directory);
  return (process.env.PATH ?? "")
    .split(delimiter)
    .some((entry) => entry !== "" && resolve(entry) === target);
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
    wrote && !onPath(dirname(path))
      ? `${dirname(path)} is not on PATH: add it to your shell's PATH to run jig by name`
      : null,
  ]
    .filter((part) => part !== null)
    .join("; ");
}

/**
 * Brings the command to this release's form: the launcher copy from this
 * harness and the script that runs it, keeping the Bun the script names (or
 * `bun`, when given). A file Jig did not write, or no command and no `bun`,
 * is left alone.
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
    const chosen = bun ?? (state.kind === "ours" ? state.bun : null);
    if (state.kind === "absent" && bun === undefined)
      return result("skipped", "not installed");
    if (chosen === null)
      return result(
        "failed",
        `cannot read what ${path} runs; install again with --bun <path>`,
      );
    const text = commandText(chosen, directory, platform);
    if (!text.ok) return result("failed", text.reason);
    const stale = staleLauncherFiles(directory);
    const changed = state.kind !== "ours" || state.text !== text.value;
    if (stale.length === 0 && !changed)
      return result("unchanged", "its launcher copy and script are current");
    // The copy lands before the script that names it.
    if (stale.length > 0) writeLauncherCopy(home);
    if (changed) writeScript(path, text.value);
    return result(
      "refreshed",
      refreshDetail(path, directory, stale.length > 0, changed),
    );
  } catch (error) {
    return result("failed", message(error));
  }
}

/** The removal's preview, then, with `confirm`, the script and both launcher copies. */
export function removeCommand(
  home: string,
  options: { confirm: boolean },
  platform: NodeJS.Platform = process.platform,
): { message: string; failed: boolean } {
  const path = commandPath(platform);
  try {
    const state = readCommand(path, launcherDirectory(home), platform);
    const verb = options.confirm ? "removed" : "would be removed";
    const line =
      state.kind === "absent"
        ? `The jig command: ${path} does not exist`
        : state.kind === "ours"
          ? `The jig command: ${path} ${verb}, with its launcher copies`
          : `The jig command: ${path} was not written by Jig and stays`;
    if (options.confirm) {
      if (state.kind === "ours") rmSync(path, { force: true });
      rmSync(launcherDirectory(home), { recursive: true, force: true });
      rmSync(earlierLauncherDirectory(), { recursive: true, force: true });
    }
    return { message: line, failed: false };
  } catch (error) {
    return {
      message: `The jig command: could not be removed (${message(error)})`,
      failed: true,
    };
  }
}
