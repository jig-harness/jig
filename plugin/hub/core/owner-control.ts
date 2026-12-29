import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { DRAIN_MS } from "./claim-operations.ts";
import { currentOwnerDisable, type OwnerPorts } from "./owner-disables.ts";
import {
  type OwnerDisable,
  type OwnerUndo,
  readOwnerUndo,
  recordOwnerDisable,
  sealOwnerUndo,
  startOwnerUndo,
  type UndoSeal,
} from "./owner-operations.ts";
import { ownerControl } from "./owner-routes.ts";
import { DIRECTORY_PARTITION, repositoryPartition } from "./partitions.ts";
import type { UnitContext } from "./unit.ts";

interface OwnerReleaseOptions {
  designatedHost?: string | undefined;
  proofExpiresAt?: number | undefined;
  retry?: boolean | undefined;
}

/** Takes effect at the repository transaction, before the drain begins. */
export async function beginOwnerRelease(
  ports: OwnerPorts,
  context: UnitContext,
  repository: string,
  now: number,
  drainMs: number,
  { designatedHost, proofExpiresAt, retry }: OwnerReleaseOptions = {},
): Promise<Outcome<OwnerDisable>> {
  const prior = await currentOwnerDisable(ports, context, repository);
  if (!prior.ok) return prior;
  if (retry === true)
    return retryRelease(ports, context, prior.value, designatedHost, now);
  if (prior.value !== null && prior.value.disabledUntil !== null)
    return failed(
      "already-disabled",
      "use --retry with the same designation or undo the existing owner release",
    );
  if (
    designatedHost !== undefined &&
    (proofExpiresAt === undefined || proofExpiresAt <= now + drainMs + DRAIN_MS)
  )
    return failed(
      "release-expired",
      "the designated host's credentials expire before the release drain and proof margin end",
    );
  const disabled: OwnerDisable = {
    repository,
    generation: (prior.value?.generation ?? 0) + 1,
    disabledUntil: now + drainMs,
    ...(designatedHost === undefined ? {} : { designatedHost }),
    ...(proofExpiresAt === undefined ? {} : { proofExpiresAt }),
  };
  // The write and lease revocation fence concurrent hello and renew calls.
  const held = await ports.storage.run(
    context,
    repositoryPartition(repository),
    recordOwnerDisable,
    disabled,
  );
  if (!held.ok) return held;
  if (!held.value)
    return failed(
      "superseded",
      "another owner operation recorded this generation first",
    );
  const durable = await ports.disableRecords.write(context, disabled);
  if (!durable.ok) return durable;
  ownerControl(ports, context, now, "disabled");
  return ok(disabled);
}

async function retryRelease(
  ports: OwnerPorts,
  context: UnitContext,
  recorded: OwnerDisable | null,
  designatedHost: string | undefined,
  now: number,
): Promise<Outcome<OwnerDisable>> {
  if (recorded === null || recorded.disabledUntil === null)
    return failed(
      "release-superseded",
      "there is no active owner release to resume",
    );
  if (recorded.designatedHost !== designatedHost)
    return failed(
      "different-designation",
      "retry with the original --to value or without --to for a plain release",
    );
  const { repository, generation } = recorded;
  const undo = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    readOwnerUndo,
    { repository },
  );
  if (!undo.ok) return undo;
  if (undo.value?.generation === generation + 1)
    return failed("release-superseded", "an undo began for this release");
  const external = await ports.disableRecords.read(context);
  if (!external.ok) return external;
  const copy = external.value.find((entry) => entry.repository === repository);
  if (copy?.generation === generation && copy.undoStarted)
    return failed("release-superseded", "an undo began for this release");
  if (copy?.generation === generation) return ok(recorded);
  const durable = await ports.disableRecords.write(context, recorded);
  if (!durable.ok) return durable;
  ownerControl(ports, context, now, "disabled");
  return ok(recorded);
}

export async function requestOwnerUndo(
  ports: OwnerPorts,
  context: UnitContext,
  repository: string,
  token: string,
  now: number,
): Promise<Outcome<Omit<OwnerUndo, "state">>> {
  const disable = await currentOwnerDisable(ports, context, repository);
  if (!disable.ok) return disable;
  if (disable.value === null || disable.value.disabledUntil === null)
    return failed(
      "not-disabled",
      "the repository has no owner disable to undo",
    );
  const fenced = await fenceOwnerRelease(ports, context, disable.value);
  if (!fenced.ok) return fenced;
  const request = {
    repository,
    token,
    generation: disable.value.generation + 1,
    requestedAt: now,
    ...(disable.value.designatedHost === undefined
      ? {}
      : { designatedHost: disable.value.designatedHost }),
    ...(disable.value.proofExpiresAt === undefined
      ? {}
      : { proofExpiresAt: disable.value.proofExpiresAt }),
  };
  const started = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    startOwnerUndo,
    request,
  );
  if (!started.ok) return started;
  ownerControl(ports, context, now, "undo-requested");
  return ok(request);
}

async function fenceOwnerRelease(
  ports: OwnerPorts,
  context: UnitContext,
  disable: OwnerDisable,
): Promise<Outcome<void>> {
  const external = await ports.disableRecords.read(context);
  if (!external.ok) return external;
  const copy = external.value.find(
    (entry) => entry.repository === disable.repository,
  );
  return copy?.generation === disable.generation && copy.undoStarted
    ? ok(undefined)
    : ports.disableRecords.write(context, { ...disable, undoStarted: true });
}

export async function completeOwnerUndo(
  ports: OwnerPorts,
  context: UnitContext,
  request: Omit<OwnerUndo, "state">,
  now: number,
): Promise<Outcome<UndoSeal>> {
  const { repository, token, generation } = request;
  const prior = await currentOwnerDisable(ports, context, repository);
  if (!prior.ok) return prior;
  if (
    prior.value?.generation === generation &&
    prior.value.disabledUntil === null
  ) {
    const finished = await ports.storage.run(
      context,
      DIRECTORY_PARTITION,
      readOwnerUndo,
      { repository },
    );
    if (!finished.ok) return finished;
    return ok(
      finished.value?.token === token && finished.value.state === "sealed"
        ? "sealed"
        : "superseded",
    );
  }
  if (
    prior.value === null ||
    prior.value.disabledUntil === null ||
    prior.value.generation + 1 !== generation ||
    prior.value.designatedHost !== request.designatedHost ||
    prior.value.proofExpiresAt !== request.proofExpiresAt
  )
    return ok("superseded");
  if (now < prior.value.disabledUntil) return ok("waiting");
  const sealed = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    sealOwnerUndo,
    {
      repository,
      token,
      now,
    },
  );
  if (!sealed.ok || sealed.value !== "sealed") return sealed;
  const undone: OwnerDisable = { repository, generation, disabledUntil: null };
  // A sealed undo with its older disable still visible grants neither local
  // permission nor a hub lease. Publish the tombstone outside rollback first.
  const durable = await ports.disableRecords.write(context, undone);
  if (!durable.ok) return durable;
  const mirrored = await ports.storage.run(
    context,
    repositoryPartition(repository),
    recordOwnerDisable,
    undone,
  );
  if (!mirrored.ok) return mirrored;
  ownerControl(ports, context, now, "undone");
  return ok("sealed");
}
