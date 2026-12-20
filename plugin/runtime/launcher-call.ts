/** What the `jig` command's script runs, read back from the script. */
import { shellWords } from "../shared/shell-words.ts";

/** The programs a launcher command names, and the arguments it passes on. */
export interface LauncherCall {
  /** The Bun that runs the launcher. */
  bun: string;
  /** The agent tools the launcher asks for the installed plugin copy. */
  programs: { claude?: string; codex?: string };
  /** The `jig.ts` arguments, after `--`. */
  args: string[];
}

/** `command` split into its parts; null when it is not a launcher's command. */
export function launcherCall(command: readonly string[]): LauncherCall | null {
  const separator = command.indexOf("--");
  const bun = command[0];
  if (separator < 1 || bun === undefined) return null;
  const programs: LauncherCall["programs"] = {};
  for (const value of command.slice(1, separator)) {
    const match = /^--(claude|codex)=(.+)$/.exec(value);
    if (match) programs[match[1] as "claude" | "codex"] = match[2] as string;
  }
  return { bun, programs, args: command.slice(separator + 1) };
}

/**
 * What the `jig` command's script runs (`commandText` in `path-command.ts`):
 * the launcher's command and the deadline it sets. Null when the script is
 * not in that form.
 */
export function commandScriptCall(
  text: string,
): { command: string[]; deadlineSec?: number } | null {
  const windows = text.startsWith("@echo off");
  const deadline = windows
    ? /JIG_LAUNCHER_DEADLINE_SEC=(\d+)\r?$/m.exec(text)?.[1]
    : /JIG_LAUNCHER_DEADLINE_SEC:-(\d+)\}/.exec(text)?.[1];
  let command: string[];
  if (windows) {
    const line = text.split(/\r?\n/).find((entry) => entry.endsWith(" %*"));
    if (line === undefined) return null;
    // A batch file doubles a percent sign.
    command = [...line.matchAll(/"([^"]*)"/g)].map((match) =>
      (match[1] as string).replace(/%%/g, "%"),
    );
  } else {
    const line = /^exec (.*) "\$@"$/m.exec(text)?.[1];
    if (line === undefined) return null;
    const words = shellWords(line);
    if (words === null) return null;
    command = words;
  }
  return {
    command,
    ...(deadline === undefined ? {} : { deadlineSec: Number(deadline) }),
  };
}
