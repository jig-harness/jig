#!/usr/bin/env bun
import { deferBatchCommand } from "./lib/defer-batch-command.ts";
import { readStdinAll, runMain } from "../../../../../plugin/shared/cli.ts";
/**
 * File deferred findings through the configured tracker interface. One open
 * backlog batch per repository, pull request and type holds their entries,
 * highest priority and union of categories. Native related links preserve the
 * originating issue and its epic; a new batch never receives a parent.
 *
 * Usage:
 *   defer-batch.ts <PR> <type> --thread-url <url> --reason <text>
 *     --severity <severity> --category <category> --originating <key|none>
 * Read the finding from stdin. For a summary finding, replace --thread-url
 * with --comment-url <url> --fingerprint <key>. --dry-run writes nothing.
 *
 * The command boundary in lib/defer-batch-command.ts validates inputs and
 * delegates to the configured tracker adapter through the Tracker interface.
 * Its JSON result names the issue, whether it was created and whether the
 * finding was already present.
 */
export async function main(): Promise<number> {
  return deferBatchCommand(process.argv.slice(2), await readStdinAll());
}

if (import.meta.main) runMain("defer-batch", main);
