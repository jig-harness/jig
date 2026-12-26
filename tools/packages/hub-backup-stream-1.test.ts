// Scope: the first half of the fifty backups beside a constant stream of writes.
import { test } from "bun:test";
import {
  BACKUPS_TIMEOUT_MS,
  backUpBesideWrites,
} from "./hub-backup-stream-fixture.ts";

test(
  "twenty-five backups beside a constant stream of writes all succeed or end as hub-busy and every backup restores, first Hub",
  () => backUpBesideWrites(),
  BACKUPS_TIMEOUT_MS,
);
