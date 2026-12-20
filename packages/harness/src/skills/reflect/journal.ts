#!/usr/bin/env bun
/** Capture findings in the worktree's journal (`bun journal.ts <operation> …`). The operations are in `shared/reflection/journal-command.ts`. */
import { runMain } from "../../../../../plugin/shared/cli.ts";
import { main } from "../../../../../plugin/shared/reflection/journal-command.ts";

if (import.meta.main) runMain("journal.ts", () => main(process.argv.slice(2)));
