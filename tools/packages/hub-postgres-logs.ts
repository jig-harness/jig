import { runRooted } from "./child.ts";

const NAME = "jig-hub-postgres";
const STANDBY = "sb";
/** What the servers log when the standby's stream ends or cannot resume. */
const LOSS =
  /could not receive data from WAL stream|replication terminated by primary server|terminating walreceiver|terminating walsender|could not connect to the primary server|could not send data to WAL stream|has already been removed|invalidating obsolete replication slot/;
const TAIL = 100;
const HEAD_AFTER_LOSS = 200;
const TAIL_AFTER_LOSS = 50;

const fields = (answer: string, name: string) =>
  answer
    .split("\n")
    .map((line) => line.split("|"))
    .find(([first]) => first === name);

/** Why the synchronous standby is not following, from the primary's
 * `application_name|state|sync_state` rows of pg_stat_replication and
 * `slot_name|active|wal_status` rows of pg_replication_slots; undefined when
 * it streams synchronously and its WAL is kept. */
export function standbyProblem(
  replication: string | undefined,
  slots: string | undefined,
): string | undefined {
  const lead = `the synchronous standby ${STANDBY} is not streaming`;
  if (replication === undefined || slots === undefined)
    return `${lead}: the primary gave no answer`;
  const stream = fields(replication, STANDBY);
  const slot = fields(slots, STANDBY);
  const lost = slot?.[2] === "lost";
  if (stream?.[1] === "streaming" && stream[2] === "sync" && slot && !lost)
    return undefined;
  const state = stream
    ? `${stream[1]}, ${stream[2]}`
    : "not connected to the primary";
  const kept = slot
    ? `its slot ${STANDBY} is ${slot[1] === "t" ? "active" : "inactive"}, WAL ${slot[2]}`
    : "it has no replication slot";
  const cause = lost
    ? ": the primary removed WAL the standby still needs, so it cannot catch up"
    : "";
  return `${lead}: ${state}; ${kept}${cause}`;
}

/** A server's log from the first loss of the standby's connection on (its
 * start and end when long), or its last lines when there was none. */
export function fromFirstLoss(log: string): string {
  const lines = log.split("\n");
  const first = lines.findIndex((line) => LOSS.test(line));
  if (first < 0) return lines.slice(-TAIL).join("\n");
  const after = lines.slice(first);
  if (after.length <= HEAD_AFTER_LOSS + TAIL_AFTER_LOSS)
    return after.join("\n");
  return [
    ...after.slice(0, HEAD_AFTER_LOSS),
    `... ${after.length - HEAD_AFTER_LOSS - TAIL_AFTER_LOSS} lines left out ...`,
    ...after.slice(-TAIL_AFTER_LOSS),
  ].join("\n");
}

async function docker(cwd: string, args: string[]) {
  return runRooted(["docker", ...args], { cwd, timeoutSec: 10 });
}

async function askPrimary(
  cwd: string,
  query: string,
): Promise<string | undefined> {
  const { code, stdout } = await docker(cwd, [
    "exec",
    "-e",
    "PGCONNECT_TIMEOUT=5",
    `${NAME}-primary`,
    "psql",
    "-U",
    "hub_owner",
    "-d",
    "jig_hub_test",
    "-Atc",
    query,
  ]);
  return code === 0 ? stdout.trim() : undefined;
}

/** Print how the servers of `start-hub-postgres.sh` are, name a standby that
 * is not streaming, and show each log from the first loss of the standby's
 * connection on. A test only sees that one gave no answer. */
export async function showPostgresServers(cwd: string): Promise<void> {
  const problem = standbyProblem(
    await askPrimary(
      cwd,
      "select application_name||'|'||state||'|'||sync_state from pg_stat_replication",
    ),
    await askPrimary(
      cwd,
      "select slot_name||'|'||active||'|'||coalesce(wal_status, '') from pg_replication_slots",
    ),
  );
  if (problem)
    console.error(process.env.GITHUB_ACTIONS ? `::error::${problem}` : problem);
  for (const server of ["primary", "standby"]) {
    const name = `${NAME}-${server}`;
    const ps = await docker(cwd, ["ps", "--all", "--filter", `name=^${name}$`]);
    console.error(ps.output.trim());
    // The server logs to stderr; Docker replays it there.
    const logs = await docker(cwd, ["logs", name]);
    console.error(`--- ${name}'s log`);
    console.error(fromFirstLoss(logs.output.trim()));
  }
}
