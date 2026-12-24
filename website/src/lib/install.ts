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
  codex: string;
  /** The prompt that has an agent do the setup with its person. */
  prompt: string;
}

export function installFrom(readme: string): Install {
  const all = sections(readme);
  const commands = section(all, "Install the plugin");
  return {
    claude: block(commands, "claude plugin install"),
    codex: block(commands, "codex plugin marketplace add"),
    prompt: block(section(all, "Set up from an agent session"), "Set up Jig"),
  };
}

export const install = (): Install => installFrom(read(FROM));
