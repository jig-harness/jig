#!/usr/bin/env bun
/** List the unresolved review threads of a pull request as NDJSON (`bun list-unresolved-threads.ts <pr> …`). The listing is in `shared/review-threads/list-unresolved-threads.ts`. */
import { runMain } from "../../../../../plugin/shared/cli.ts";
import { executeListUnresolvedThreads } from "../../../../../plugin/shared/review-threads/list-unresolved-threads.ts";

if (import.meta.main)
  runMain("list-unresolved-threads", () => executeListUnresolvedThreads());
