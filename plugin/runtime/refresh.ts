/**
 * What `jig upgrade` refreshes once the plugin is up to date: the `jig`
 * command's launcher copy and script, written by this copy of the plugin, so
 * a launcher change in a new release reaches the command. Nothing is written
 * where nothing differs.
 */
import { exclusiveInstallLock } from "../shared/gc-lock.ts";
import { commandPrograms, refreshCommand } from "./path-command.ts";

/** What became of the `jig` command. */
export interface RefreshResult {
  /** `jig command`. */
  target: string;
  outcome: "refreshed" | "unchanged" | "skipped" | "failed";
  detail: string;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The agent tools the `jig` command asks for the plugin copy, where it names one. */
export function recordedPrograms(): { claude?: string; codex?: string } {
  return commandPrograms();
}

/** Refreshes the `jig` command. */
export async function refreshInstalled(): Promise<RefreshResult[]> {
  try {
    // Under the lock installs and removals take.
    return [
      {
        target: "jig command",
        ...(await exclusiveInstallLock(async () => refreshCommand())),
      },
    ];
  } catch (error) {
    return [
      { target: "jig command", outcome: "failed", detail: message(error) },
    ];
  }
}

/** `jig upgrade`'s line for one refreshed target. */
export function formatRefresh(result: RefreshResult): string {
  return `${result.target}: ${result.outcome}${result.detail ? ` (${result.detail})` : ""}`;
}
