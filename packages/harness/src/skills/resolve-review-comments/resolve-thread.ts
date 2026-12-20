#!/usr/bin/env bun
/** Resolve a review thread by its node id (`bun resolve-thread.ts <thread-node-id>`). The call is in `shared/review-threads/resolve-thread.ts`. */
import { runMain } from "../../../../../plugin/shared/cli.ts";
import { executeResolveThread } from "../../../../../plugin/shared/review-threads/resolve-thread.ts";

if (import.meta.main) runMain("resolve-thread", () => executeResolveThread());
