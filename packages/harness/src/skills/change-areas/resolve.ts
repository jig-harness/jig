#!/usr/bin/env bun
/**
 * Resolve a change to its change-areas and print what it owes: the entry
 * point of `lib/cli.ts`'s `runCli`, with no composer options. Run it with
 * the consumer repository as the working directory.
 *
 *   jig skill change-areas resolve --files changed.txt
 *   jig skill change-areas resolve --base main --format gha
 *   jig skill change-areas resolve --format dorny
 */
import { runMain } from "../../../../../plugin/shared/cli.ts";
import { runCli } from "../../../../../plugin/shared/change-areas/cli.ts";

if (import.meta.main)
  runMain("change-areas", () => runCli(process.argv.slice(2)));
