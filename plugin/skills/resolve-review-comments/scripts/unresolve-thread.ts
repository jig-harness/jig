#!/usr/bin/env bun
/** Unresolve a review thread by its node id (`bun unresolve-thread.ts <thread-node-id>`). The call is in `shared/review-threads/unresolve-thread.ts`. */
import { runMain } from "../../../shared/cli.ts";
import { executeUnresolveThread } from "../../../shared/review-threads/unresolve-thread.ts";

if (import.meta.main)
  runMain("unresolve-thread", () => executeUnresolveThread());
