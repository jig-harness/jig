// Scope: the last eight of the fifty backups beside a constant stream of writes,
// on a Hub whose log grows as long as one Hub's fifty backups make it.
import { test } from "bun:test";
import {
  backUpBesideWrites,
  LONG_LOG,
  LONG_LOG_BACKUPS,
  LONG_LOG_TIMEOUT_MS,
} from "./hub-backup-stream-fixture.ts";

test(
  "eight backups beside a constant stream of writes all succeed or end as hub-busy and every backup restores, with a log as long as fifty backups leave",
  () => backUpBesideWrites(LONG_LOG_BACKUPS, LONG_LOG),
  LONG_LOG_TIMEOUT_MS,
);
