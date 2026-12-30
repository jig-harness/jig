// Scope: part 10 of the storage tests on PostgreSQL, from `hub-postgres-storage-parts.ts`.
import { test } from "bun:test";
import { isSkipped, LIMIT_MS, runPart } from "./hub-postgres-storage-parts.ts";

test.skipIf(isSkipped)(
  "every storage test of part 10 passes on PostgreSQL",
  () => runPart(import.meta.path),
  LIMIT_MS,
);
