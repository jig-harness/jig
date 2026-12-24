import { runRooted } from "./child.ts";

const NAME = "jig-hub-postgres";
const STANDBY = "sb";
/** What the servers log when the standby's stream ends or cannot resume. */
const LOSS =
  /could not receive data from WAL stream|replication terminated by primary server|terminating walreceiver|terminating walsender|could not connect to the primary server|could not send data to WAL stream|requested WAL segment \S+ has already been removed|unexpected EOF on standby connection|invalidating obsolete replication slot/;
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
 * `slot_name|active or inactive|wal_status` rows of pg_replication_slots (each
 * undefined when the primary gave no answer); undefined when it streams
 * synchronously through an active slot that keeps its WAL. */
export function standbyProblem(
  replication: string | undefined,
  slots: string | undefined,
): string | undefined {
  const stream =
    replication === undefined ? undefined : fields(replication, STANDBY);
  const slot = slots === undefined ? undefined : fields(slots, STANDBY);
  const streaming = stream?.[1] === "streaming" && stream[2] === "sync";
  if (streaming && keepsWal(slot)) return undefined;
  const state = streamState(replication, stream);
  const lead = streaming
    ? `the synchronous standby ${STANDBY} streams (${state}), but`
    : `the synchronous standby ${STANDBY} is not streaming (${state});`;
  return `${lead} ${slotState(slots, slot)}`;
}

const keepsWal = (slot: string[] | undefined) =>
  slot?.[1] === "active" && (slot[2] === "reserved" || slot[2] === "extended");

function streamState(
  replication: string | undefined,
  stream: string[] | undefined,
): string {
  if (replication === undefined)
    return "the primary gave no answer about its standby";
  return stream ? `${stream[1]}, ${stream[2]}` : "not connected to the primary";
}

const WAL_AT_RISK: Record<string, string> = {
  lost: ": the primary removed WAL the standby still needs, so it cannot catch up",
  unreserved: ": the next checkpoint may remove WAL the standby still needs",
};

function slotState(
  slots: string | undefined,
  slot: string[] | undefined,
): string {
  if (slots === undefined) return "the primary gave no answer about its slot";
  if (!slot) return "it has no replication slot";
  const [, active = "", wal = ""] = slot;
  return `its slot ${STANDBY} is ${active}, WAL ${wal}${WAL_AT_RISK[wal] ?? ""}`;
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
      "select slot_name||'|'||case when active then 'active' else 'inactive' end||'|'||coalesce(wal_status, 'unknown') from pg_replication_slots",
    ),
  );
  if (problem)
    console.error(process.env.GITHUB_ACTIONS ? `::error::${problem}` : problem);
  for (const server of ["primary", "standby"]) {
    const name = `${NAME}-${server}`;
    const ps = await docker(cwd, ["ps", "--all", "--filter", `name=^${name}$`]);
    console.error(ps.output.trim());
    // The server logs errors and replication events only: a job's whole log
    // is a few thousand lines at most, and the bound keeps a runaway one from
    // filling the runner's memory before the loss is found.
    const logs = await docker(cwd, ["logs", "--tail", "5000", name]);
    console.error(`--- ${name}'s log`);
    console.error(fromFirstLoss(logs.output.trim()));
  }
}
