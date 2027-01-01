// Scope: the second twenty-one of the fifty backups beside a constant stream of writes.
import { test } from "bun:test";
import {
  BACKUPS,
  BACKUPS_TIMEOUT_MS,
  backUpBesideWrites,
} from "./hub-backup-stream-fixture.ts";

test(
  "twenty-one backups beside a constant stream of writes all succeed or end as hub-busy and every backup restores, second Hub",
  () => backUpBesideWrites(BACKUPS),
  BACKUPS_TIMEOUT_MS,
);
