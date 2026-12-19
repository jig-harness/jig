#!/usr/bin/env bun
/** Merge a pull request's base into its branch (`bun start-merge.ts …`). The merge is in `shared/conflicts/start-merge.ts`. */
import { runMain } from "../../../shared/cli.ts";
import { main } from "../../../shared/conflicts/start-merge.ts";

if (import.meta.main) runMain("start-merge", main);
