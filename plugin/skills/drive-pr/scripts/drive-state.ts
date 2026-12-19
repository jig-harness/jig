#!/usr/bin/env bun
/**
 * Per-PR drive state CLI entrypoint.
 *
 * All command parsing, lease fencing, and state mutations live under
 * `lib/state/` so sibling `drive-pr` scripts invoke them in-process while
 * humans, agents, and external callers retain the exact standalone CLI.
 */
import { runMain } from "../../../shared/drive/cli.ts";
import { executeDriveState } from "./lib/state/dispatch.ts";

if (import.meta.main) {
  runMain("drive-state.ts", () => executeDriveState(process.argv.slice(2)));
}
