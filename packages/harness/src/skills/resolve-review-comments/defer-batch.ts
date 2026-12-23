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
 *
 * Exit 0 prints one JSON object on stdout, in one of two shapes:
 *   { identifier, url, created, alreadyPresent }
 *     The tracker holds the finding: the batch issue, whether this run
 *     created it, and whether the finding was already there. --dry-run adds
 *     `dryRun: true`.
 *   { link, added, why }
 *     Only while a drive runs on this pull request (DRIVE_PR_TARGET), when
 *     the tracker filing was refused or failed: the link of the pull
 *     request's Deferred section that holds the finding instead, whether
 *     this run added it, and the tracker's error.
 */
export async function main(): Promise<number> {
  return deferBatchCommand(process.argv.slice(2), await readStdinAll());
}

if (import.meta.main) runMain("defer-batch", main);
