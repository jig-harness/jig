import { dirname } from "node:path";
import { readMachineConfig } from "../../dispatch/lib/machine-config.ts";
import { type Clock, systemClock } from "../../shared/clock.ts";
import { withFileLock } from "../../shared/file-lock.ts";
import { originRepoOutcome } from "../../shared/outbound/github-scope.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { DRAIN_MS, QUARANTINE_MS } from "../core/claim-operations.ts";
import { HOST_ID, repoSlug } from "../core/host-wire.ts";
import { loadIdentity } from "../core/host-enrollment.ts";
import {
  type OwnerDisable,
  readOwnerRecipient,
  readOwnerUndo,
} from "../core/owner-operations.ts";
import { DIRECTORY_PARTITION } from "../core/partitions.ts";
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
import { openHubAdmin } from "./admin-storage.ts";
import { processObservability } from "./observability.ts";
import { disableRecordFile, ownerDisablePath } from "./owner-disable-file.ts";
import { ownerPresence } from "./owner-presence.ts";

interface ReleaseArguments {
  readonly repository: string;
  readonly undo: boolean;
  readonly retry?: boolean | undefined;
  readonly settings?: string | undefined;
  readonly to?: string | undefined;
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
    const slug = name.value === null ? null : repoSlug(name.value);
    if (slug === null)
      return failed(
        "owner-checkout-unreadable",
        "the hub user's dispatch configuration has an owner checkout whose repository could not be identified",
      );
    if (slug === repository)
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

/** Records a release and returns its proof only after its drain completes. */
export async function releaseOwner(
  admin: Admin,
  repository: string,
  { retry, to }: Pick<ReleaseArguments, "retry" | "to">,
  draining: (duration: number) => void,
): Promise<Outcome<string | null>> {
  const result = await adminUnit(admin, "release", async (context) => {
    const target = await releaseTarget(admin, context, repository, to, retry);
    if (!target.ok) return target;
    const live = ownerPresence(dirname(admin.database));
    // With no live serving process, count a full lease and drain from this observation.
    const duration = live === "online" ? DRAIN_MS : QUARANTINE_MS;
    const recorded = await beginOwnerRelease(
      admin,
      context,
      repository,
      admin.clock.now(),
      duration,
      { designatedHost: to, proofExpiresAt: target.value?.expiresAt, retry },
    );
    if (!recorded.ok) return recorded;
    const now = admin.clock.now();
    const remaining = (recorded.value.disabledUntil ?? now) - now;
    if (remaining > QUARANTINE_MS) return releaseClockFailure();
    return ok({
      record: recorded.value,
      duration: Math.max(duration, remaining),
    });
  });
  if (!result.ok) return result;
  const { duration, record } = result.value;
  draining(duration);
  await admin.clock.sleep(duration);
  return adminUnit(admin, "release-confirm", async (context) => {
    const confirmed = await confirmRelease(admin, context, record);
    if (!confirmed.ok) return confirmed;
    return releaseProof(admin, context, record);
  });
}

function releaseClockFailure() {
  return failed(
    "release-clock",
    "the hub clock is behind the recorded owner drain deadline",
  );
}

function releaseTarget(
  admin: Admin,
  context: UnitContext,
  repository: string,
  to: string | undefined,
  retry: boolean | undefined,
) {
  return to === undefined || retry === true
    ? Promise.resolve(ok(null))
    : recipient(admin, context, repository, to);
}

async function confirmRelease(
  admin: Admin,
  context: UnitContext,
  record: OwnerDisable,
): Promise<Outcome<void>> {
  const {
    repository,
    generation,
    disabledUntil,
    designatedHost,
    proofExpiresAt,
  } = record;
  if (disabledUntil !== null && admin.clock.now() < disabledUntil)
    return releaseClockFailure();
  const current = await currentOwnerDisable(admin, context, repository);
  if (!current.ok) return current;
  if (
    current.value?.generation !== generation ||
    current.value.disabledUntil !== disabledUntil ||
    current.value.designatedHost !== designatedHost ||
    current.value.proofExpiresAt !== proofExpiresAt
  )
    return failed(
      "release-superseded",
      "another owner operation superseded this release",
    );
  const outside = await admin.disableRecords.read(context);
  if (!outside.ok) return outside;
  const entry = outside.value.find((row) => row.repository === repository);
  if (entry?.undoStarted)
    return failed(
      "release-superseded",
      "an undo began before the release completed",
    );
  return entry?.generation === generation &&
    entry.disabledUntil === disabledUntil &&
    entry.designatedHost === designatedHost &&
    entry.proofExpiresAt === proofExpiresAt
    ? ok(undefined)
    : failed(
        "owner-record-unavailable",
        "the durable owner disable is missing",
      );
}

async function recipient(
  admin: Admin,
  context: UnitContext,
  repository: string,
  host: string,
) {
  const found = await admin.storage.run(
    context,
    DIRECTORY_PARTITION,
    readOwnerRecipient,
    { repository, host, now: admin.clock.now() },
  );
  if (!found.ok) return found;
  return found.value === null
    ? failed(
        "ineligible-host",
        "the designated host must be enrolled for this repository and have reported its owner release state",
      )
    : ok(found.value);
}

async function releaseProof(
  admin: Admin,
  context: UnitContext,
  { repository, generation, designatedHost, proofExpiresAt }: OwnerDisable,
): Promise<Outcome<string | null>> {
  const undo = await admin.storage.run(
    context,
    DIRECTORY_PARTITION,
    readOwnerUndo,
    { repository },
  );
  if (!undo.ok) return undo;
  if (undo.value?.generation === generation + 1)
    return failed(
      "release-superseded",
      "an undo began before the release proof was issued",
    );
  if (designatedHost === undefined) return ok(null);
  if (
    proofExpiresAt === undefined ||
    admin.clock.now() + DRAIN_MS >= proofExpiresAt
  )
    return failed(
      "release-expired",
      "this release's proof cutoff has passed or is too close; undo it before starting a new release",
    );
  const target = await recipient(admin, context, repository, designatedHost);
  if (!target.ok) return target;
  if (target.value.expiresAt < proofExpiresAt)
    return failed(
      "release-expired",
      "the designated host's current credentials expire before this release's fixed proof cutoff",
    );
  const identity = await loadIdentity(admin.storage, context);
  if (!identity.ok) return identity;
  return ok(
    await identity.value.signOwnerRelease({
      ...target.value,
      repository,
      generation,
      host: designatedHost,
      fingerprint: identity.value.fingerprint,
      expiresAt: proofExpiresAt,
    }),
  );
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
  if (args.to !== undefined && (args.undo || !HOST_ID.test(args.to)))
    return failed(
      "invalid-host",
      "--to requires a host id from jig hub status and cannot be combined with --undo",
    );
  if (args.retry && args.undo)
    return failed(
      "invalid-operation",
      "--retry cannot be combined with --undo",
    );
  const opened = openHubAdmin(args.settings);
  if (!opened.ok) return opened;
  const { database, settings, sqlite } = opened.value;
  const admin: Admin = {
    database,
    storage: createStorage(sqlite.db, sqlite),
    observability: processObservability(),
    clock: systemClock,
    disableRecords: disableRecordFile(ownerDisablePath(settings.path)),
  };
  try {
    if (args.undo) return await undo(admin, repository);
    const finished = await releaseOwner(admin, repository, args, (duration) => {
      console.log(
        `Owner disabled for ${repository}. Waiting ${duration / 1_000} seconds for the drain.`,
      );
    });
    if (!finished.ok) return finished;
    console.log(`Owner release complete for ${repository}.`);
    if (finished.value !== null)
      console.log(`owner_release_proof: ${finished.value}`);
    return ok(undefined);
  } finally {
    sqlite.close();
  }
}
