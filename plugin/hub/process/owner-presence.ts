/**
 * A process-lifetime SQLite lock distinguishes a serving hub from its stopped
 * store, including across container PID namespaces. The lock file is separate
 * from the hub database and does not participate in backup or restore.
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { dropped } from "../../shared/dropped.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { classifyBunSqlite } from "./sqlite.ts";

type PresenceFailure = "unavailable" | "busy";

function lock(
  database: string,
  waitMs: number,
): Outcome<() => void, PresenceFailure> {
  const file = join(database, "owner-presence.sqlite");
  const opened = attempt(
    "unavailable",
    "cannot open the hub's owner presence file",
    () => new Database(file),
  );
  if (!opened.ok) return opened;
  const client = opened.value;
  const held = attempt(
    "unavailable",
    "cannot lock the hub's owner presence file",
    () => {
      client.run(`PRAGMA busy_timeout = ${waitMs}`);
      client.run("BEGIN IMMEDIATE");
    },
  );
  if (held.ok) return ok(() => client.close());
  client.close();
  return classifyBunSqlite(() => false)(held.failure.cause) === "busy"
    ? failed("busy", "another hub process is serving this database")
    : held;
}

export function ownerPresence(
  database: string,
): "online" | "stopped" | "unknown" {
  const checked = lock(database, 0);
  if (!checked.ok) {
    if (checked.failure.code === "busy") return "online";
    dropped(
      checked.failure,
      "an uncertain owner presence requires the full offline drain",
    );
    console.error(
      `jig hub release-owner: ${checked.failure.reason}. Waiting the full offline drain.`,
    );
    return "unknown";
  }
  checked.value();
  return "stopped";
}

export function serveOwnerPresence(
  database: string,
): Outcome<() => void, "unavailable"> {
  const locked = lock(database, 1_000);
  return locked.ok
    ? locked
    : failed("unavailable", locked.failure.reason, locked.failure.cause);
}
