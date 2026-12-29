// Scope: the second half of the fifty backups beside a constant stream of
// writes, on a Hub whose log grows as long as one Hub's fifty backups make it.
import { test } from "bun:test";
import {
  BACKUPS_TIMEOUT_MS,
  backUpBesideWrites,
  LONGER_LOG,
} from "./hub-backup-stream-fixture.ts";

test(
  "twenty-five backups beside a constant stream of writes all succeed or end as hub-busy and every backup restores, second Hub",
  () => backUpBesideWrites(LONGER_LOG),
  BACKUPS_TIMEOUT_MS,
);
