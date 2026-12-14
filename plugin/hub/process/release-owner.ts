import { dirname, join } from "node:path";
import { readMachineConfig } from "../../dispatch/lib/machine-config.ts";
import { type Clock, systemClock } from "../../shared/clock.ts";
import { withFileLock } from "../../shared/file-lock.ts";
import { originRepoOutcome } from "../../shared/outbound/github-scope.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { DRAIN_MS, QUARANTINE_MS } from "../core/claim-operations.ts";
import { repoSlug } from "../core/host-wire.ts";
import {
  beginOwnerRelease,
  completeOwnerUndo,
  requestOwnerUndo,
} from "../core/owner-control.ts";
import {
  currentOwnerDisable,
  type OwnerPorts,
} from "../core/owner-disables.ts";
import { runUnit, type UnitContext } from "../core/unit.ts";
import { createStorage } from "../storage/storage.ts";
import { configuredHubUid, runningUid } from "./account.ts";
import { DATABASE_FILE } from "./backup.ts";
import { processObservability } from "./observability.ts";
import { disableRecordFile, ownerDisablePath } from "./owner-disable-file.ts";
import { ownerPresence } from "./owner-presence.ts";
import {
  checkPrivate,
  defaultSettingsPath,
  readHubSettings,
} from "./settings.ts";
import { openHubSqlite } from "./sqlite.ts";

interface ReleaseArguments {
  readonly repository: string;
  readonly undo: boolean;
  readonly settings?: string | undefined;
}

interface Admin extends OwnerPorts {
  readonly clock: Clock;
  readonly database: string;
}

function noLocalClaim(repository: string): Outcome<void> {
  const machine = readMachineConfig();
  if (!machine.ok) return machine;
  for (const checkout of machine.value?.repositories ?? []) {
    if (!checkout.owner) continue;
    const name = originRepoOutcome(checkout.path);
    if (!name.ok) return name;
    if (name.value !== null && repoSlug(name.value) === repository)
      return failed(
        "local-owner",
        `remove ${repository}'s owner claim from this host's dispatch machine file before requesting undo`,
      );
  }
  return ok(undefined);
}

/** Only one process can change both stores at once. The waits hold no lock. */
async function adminUnit<T>(
  admin: Admin,
  action: string,
  work: (context: UnitContext) => Promise<Outcome<T>>,
): Promise<Outcome<T>> {
  return runUnit(
    admin,
    { name: `hub:owner-${action}`, timeoutMs: 8_000 },
    async (context) => {
      let entered = false;
      const locked = await withFileLock(
        admin.database,
        () => {
          entered = true;
          return work(context);
        },
        {
          root: dirname(admin.database),
          name: "owner-admin",
          signal: context.signal,
          waitMs: 1_000,
        },
      ).then(ok, (error: unknown) =>
        entered
          ? Promise.reject(error)
          : failed(
              "unavailable",
              "cannot take the local owner operation lock",
              error,
            ),
      );
      if (!locked.ok) return locked;
      return (
        locked.value?.value ??
        failed("busy", "another owner operation is changing the hub's records")
      );
    },
  );
}

async function release(
  admin: Admin,
  repository: string,
): Promise<Outcome<void>> {
  const result = await adminUnit(admin, "release", async (context) => {
    const live = ownerPresence(dirname(admin.database));
    // With no live serving process, count a full lease and drain from this observation.
    const duration = live === "online" ? DRAIN_MS : QUARANTINE_MS;
    const recorded = await beginOwnerRelease(
      admin,
      context,
      repository,
      admin.clock.now(),
      duration,
    );
    return recorded.ok ? ok({ record: recorded.value, duration }) : recorded;
  });
  if (!result.ok) return result;
  const { duration, record } = result.value;
  console.log(
    `Owner disabled for ${repository}. Waiting ${duration / 1_000} seconds for the drain.`,
  );
  const until = admin.clock.now() + duration;
  while (admin.clock.now() < until)
    await admin.clock.sleep(until - admin.clock.now());
  const finished = await adminUnit(
    admin,
    "release-confirm",
    async (context) => {
      const current = await currentOwnerDisable(admin, context, repository);
      if (!current.ok) return current;
      if (
        current.value?.generation !== record.generation ||
        current.value.disabledUntil !== record.disabledUntil
      )
        return failed(
          "release-superseded",
          "another owner operation superseded this release",
        );
      const external = await admin.disableRecords.read(context);
      if (!external.ok) return external;
      return external.value.some(
        (entry) =>
          entry.repository === repository &&
          entry.generation === record.generation &&
          entry.disabledUntil === record.disabledUntil,
      )
        ? ok(undefined)
        : failed(
            "owner-record-unavailable",
            "the durable owner disable is missing",
          );
    },
  );
  if (!finished.ok) return finished;
  console.log(
    `Owner release complete for ${repository}. Set owner_release_generation: ${record.generation} on the designated enrolled owner.`,
  );
  return ok(undefined);
}

async function undo(admin: Admin, repository: string): Promise<Outcome<void>> {
  const local = noLocalClaim(repository);
  if (!local.ok) return local;
  const started = await adminUnit(admin, "undo-request", (context) =>
    requestOwnerUndo(
      admin,
      context,
      repository,
      crypto.randomUUID(),
      admin.clock.now(),
    ),
  );
  if (!started.ok) return started;
  console.log(
    `Waiting for every enrolled host to acknowledge the undo for ${repository}, then for the owner drain.`,
  );
  for (;;) {
    const answer = await adminUnit(admin, "undo-complete", (context) =>
      completeOwnerUndo(admin, context, started.value, admin.clock.now()),
    );
    if (!answer.ok) {
      if (answer.failure.code !== "busy") return answer;
      await admin.clock.sleep(1_000);
      continue;
    }
    switch (answer.value) {
      case "sealed":
        console.log(`Owner release undone for ${repository}.`);
        return ok(undefined);
      case "cancelled":
        return failed(
          "undo-cancelled",
          "a host reported a local owner claim or a tick that began with one",
        );
      case "superseded":
        return failed(
          "undo-superseded",
          "another owner operation superseded this undo",
        );
      case "waiting":
        await admin.clock.sleep(1_000);
    }
  }
}

export async function releaseOwnerCommand(
  args: ReleaseArguments,
): Promise<number> {
  const result = await runReleaseOwner(args);
  if (result.ok) return 0;
  console.error(`jig hub release-owner: ${result.failure.reason}`);
  return 1;
}

async function runReleaseOwner(args: ReleaseArguments): Promise<Outcome<void>> {
  const repository = repoSlug(args.repository);
  if (repository === null)
    return failed("invalid-repository", "use an owner/name repository slug");
  const settings = readHubSettings(args.settings ?? defaultSettingsPath());
  if (!settings.ok) return settings;
  const account = configuredHubUid(settings.value);
  if (!account.ok) return account;
  const uid = runningUid();
  if (uid !== account.value)
    return failed(
      "wrong-user",
      `this command runs as the configured hub user (${settings.value.user})`,
    );
  const kept = checkPrivate(settings.value, { uid });
  if (!kept.ok) return kept;
  const database = join(settings.value.database, DATABASE_FILE);
  const opened = openHubSqlite(database);
  if (!opened.ok) return opened;
  const sqlite = opened.value;
  const admin: Admin = {
    database,
    storage: createStorage(sqlite.db, sqlite),
    observability: processObservability(),
    clock: systemClock,
    disableRecords: disableRecordFile(ownerDisablePath(settings.value.path)),
  };
  try {
    return await (args.undo
      ? undo(admin, repository)
      : release(admin, repository));
  } finally {
    sqlite.close();
  }
}
