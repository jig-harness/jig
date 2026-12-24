/**
 * What a visitor pastes to install Jig, read from the plugin's README, so the
 * Adopt page never states a command the README has changed.
 */
import { read } from "./site.ts";
import { section, sections } from "./source.ts";

const FROM = "plugin/README.md";

/** The README lost a command the Adopt page shows. */
class InstallShapeError extends Error {}

/** The first fenced block of `body` whose text starts with `start`. */
function block(body: string, start: string): string {
  const found = [...body.matchAll(/^```\w*\n([\s\S]*?)^```$/gm)]
    .map((m) => (m[1] ?? "").trimEnd())
    .find((text) => text.startsWith(start));
  if (!found)
    throw new InstallShapeError(`${FROM}: no code block starts "${start}"`);
  return found;
}

export interface Install {
  claude: string;
  /** The oldest Claude Code that installs in one command. */
  claudeFrom: string;
  codex: string;
  /** The prompt that has an agent do the setup with its person. */
  prompt: string;
}

export function installFrom(readme: string): Install {
  const all = sections(readme);
  const commands = section(all, "Install the plugin");
  const claudeFrom = /Claude Code older than (\d+(?:\.\d+)+)/.exec(
    commands.replace(/\s+/g, " "),
  )?.[1];
  if (!claudeFrom)
    throw new InstallShapeError(
      `${FROM}: "Install the plugin" does not say what a Claude Code "older than" some version does`,
    );
  return {
    claudeFrom,
    claude: block(commands, "claude plugin install"),
    codex: block(commands, "codex plugin marketplace add"),
    prompt: block(section(all, "Set up from an agent session"), "Set up Jig"),
  };
}

export const install = (): Install => installFrom(read(FROM));

/**
 * A command in the pieces a narrow window may break it into: its words, and
 * an address after each part of its path. Joined, they are the command.
 */
export const breakable = (command: string): string[] =>
  command
    .split(/(\s+)/)
    .flatMap((word) => {
      const [scheme, path] = word.split("://");
      if (!path) return [word];
      const [host = "", ...parts] = path.split(/(?<=\/)/);
      return [`${scheme}://${host}`, ...parts];
    })
    .filter(Boolean);
