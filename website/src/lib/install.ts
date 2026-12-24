/**
 * What a visitor pastes to install Jig, read from the plugin's README, so the
 * Adopt page never states a command the README has changed. The commands are
 * the installable version's. The prompt for an agent is the checkout's: it
 * runs before anything is installed, so a correction to it reaches readers
 * without a release.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { read, repoRoot } from "./site.ts";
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

/** The prompt that has an agent set Jig up, as a README gives it. */
const promptIn = (readme: string): string =>
  block(
    section(sections(readme), "Set up from an agent session"),
    "Set up Jig",
  );

export function installFrom(readme: string, current = readme): Install {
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
    prompt: promptIn(current),
  };
}

/** A released README with the current prompt in the place of its own. */
export const withPrompt = (readme: string, current: string): string =>
  readme.replace(promptIn(readme), () => promptIn(current));

const current = (): string => readFileSync(join(repoRoot, FROM), "utf8");

export const install = (): Install => installFrom(read(FROM), current());

/** The plugin guide the site shows. */
export const pluginGuide = (): string => withPrompt(read(FROM), current());
