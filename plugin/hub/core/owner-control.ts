import { failed, ok, type Outcome } from "../../shared/outcome.ts";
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

/** Takes effect at the repository transaction, before the drain begins. */
export async function beginOwnerRelease(
  ports: OwnerPorts,
  context: UnitContext,
  repository: string,
  now: number,
  drainMs: number,
  designatedHost?: string,
): Promise<Outcome<OwnerDisable>> {
  const prior = await currentOwnerDisable(ports, context, repository);
  if (!prior.ok) return prior;
  if (prior.value !== null && prior.value.disabledUntil !== null) {
    const external = await ports.disableRecords.read(context);
    if (!external.ok) return external;
    if (
      prior.value.designatedHost !== undefined ||
      external.value.some(
        (entry) =>
          entry.repository === repository && entry.disabledUntil !== null,
      )
    )
      return failed(
        "already-disabled",
        "undo the existing owner release before making another release",
      );
  }
  const disabled: OwnerDisable = {
    repository,
    generation: (prior.value?.generation ?? 0) + 1,
    disabledUntil: now + drainMs,
    ...(designatedHost === undefined ? {} : { designatedHost }),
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
  const request = {
    repository,
    token,
    generation: disable.value.generation + 1,
    requestedAt: now,
    ...(disable.value.designatedHost === undefined
      ? {}
      : { designatedHost: disable.value.designatedHost }),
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
    prior.value.generation + 1 !== generation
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
