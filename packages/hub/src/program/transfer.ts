import type { LogInput } from "../core/log-record.ts";
import type { RecoveryCoordinatorPort } from "../recovery-log/port.ts";
import { databaseOf, type HubDatabase } from "../storage/database.ts";
import { transferDatabase } from "../storage/transfer.ts";
import { type Config, readConfig } from "./config.ts";
import { checked, checkedAsync, diagnostic, Refusal } from "./failure.ts";
import { explained, failures, rehearseRestore } from "./recovery.ts";
import { connect, type RecoveryConnection } from "./recovery-connection.ts";

const logger = {
  log: ({ event, fields }: LogInput) =>
    console.error(JSON.stringify({ event, ...fields })),
};

const place = ({ storage }: Config) =>
  storage.postgres?.url ?? storage.databasePath;
/** With its synchronous copy, which a start from either place must go on
 * writing. */
const logOf = ({ recovery }: Config) =>
  JSON.stringify(
    "logPath" in recovery
      ? [recovery.logPath, recovery.copyPath ?? null]
      : [recovery.url],
  );

const notStopped = (cause?: unknown) =>
  new Refusal(
    "hub-not-stopped",
    cause,
    "a transfer needs a Hub that stopped by itself, so that its database holds every decision. Start it once more with the first configuration, stop it, and run this again",
  );

/** One Hub with one recovery log, at two places. */
function requireOneHub(from: Config, to: Config) {
  const { instanceId, generation, manifestDigest } = from.storage.instance;
  const other = to.storage.instance;
  if (
    instanceId !== other.instanceId ||
    generation !== other.generation ||
    manifestDigest !== other.manifestDigest ||
    logOf(from) !== logOf(to) ||
    place(from) === place(to)
  )
    throw new Refusal(
      "invalid-configuration",
      undefined,
      "the two configurations must name the same Hub, the same recovery log with the same copy, and two databases",
    );
}

async function requireTarget(target: HubDatabase) {
  if (!(await target.isProvisioned()))
    throw new Refusal("unprovisioned-database");
  await target.verify();
  if (!(await target.isUnused()))
    throw new Refusal(
      "database-in-use",
      undefined,
      "the second configuration's database has rows of its own. Name an empty one, and run: main.js provision <configuration>",
    );
}

/** The log's last word on who served. It moves with every start. */
async function lastRun(log: RecoveryCoordinatorPort, instanceId: string) {
  const run = await log.readRun(instanceId);
  const current = await log.readCoordinator(instanceId);
  if (!run.ok) throw new Refusal("recovery-unavailable", run);
  if (!current.ok) throw new Refusal("recovery-unavailable", current);
  return {
    run: run.value,
    fence: current.value.coordinatorFenceToken,
  };
}

/** Only the database that the last run left, after it stopped by itself, has
 * every decision. Whoever starts next, from either place, moves the fence and
 * so shuts the other out. */
async function move(from: Config, to: Config, connection: RecoveryConnection) {
  const { instance } = from.storage;
  const source = databaseOf(from.storage);
  const target = databaseOf(to.storage);
  if (!(await source.isProvisioned()))
    throw new Refusal("unprovisioned-database");
  await requireTarget(target);
  await using coordinator = connection.openCoordinator();
  const before = await lastRun(coordinator, instance.instanceId);
  if (
    typeof before.run?.stoppedCommits !== "number" ||
    before.run.coordinatorFenceToken !== before.fence
  )
    throw notStopped();
  if (!(await source.isLastRuns(before.run))) throw Refusal.restore();
  await rehearseRestore(
    { log: connection.log, coordinator, onFailure: failures(logger) },
    from.storage,
    "reconcile",
  );
  const tables = await transferDatabase(source, target);
  const after = await lastRun(coordinator, instance.instanceId);
  if (
    after.fence !== before.fence ||
    after.run?.stoppedCommits !== before.run.stoppedCommits
  )
    throw notStopped();
  return tables;
}

/** Fill the second configuration's empty database with what the first one's
 * holds, and prove it. Neither the first database nor the log changes. */
export async function runTransfer(args: readonly string[]) {
  try {
    const [first, second] = args;
    if (!first || !second || args.length !== 2)
      throw new Refusal(
        "invalid-configuration",
        undefined,
        "expected transfer <configuration> <configuration of the new database>",
      );
    const [from, to] = checked("invalid-configuration", () => [
      readConfig(first, "start"),
      readConfig(second, "start"),
    ]) as [Config, Config];
    requireOneHub(from, to);
    await using connection = connect(from.recovery, logger);
    try {
      const tables = await checkedAsync("storage-unavailable", () =>
        move(from, to, connection),
      );
      console.log(JSON.stringify({ transferred: tables }));
    } catch (error) {
      throw explained(error, connection);
    }
  } catch (error) {
    console.error(diagnostic(error));
    process.exitCode = 1;
  }
}
