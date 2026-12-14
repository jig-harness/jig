import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  type OwnerDisable,
  readOwnerDisable,
  recordOwnerDisable,
} from "./owner-operations.ts";
import { repositoryPartition } from "./partitions.ts";
import type { HubPorts } from "./ports.ts";
import type { UnitContext } from "./unit.ts";

export type OwnerPorts = Pick<
  HubPorts,
  "storage" | "disableRecords" | "observability"
>;

/** An undo can fence the current release without superseding its generation. */
export function canReplaceOwnerDisable(
  previous: OwnerDisable | undefined,
  next: OwnerDisable,
): boolean {
  if (previous === undefined || next.generation > previous.generation)
    return true;
  return (
    next.generation === previous.generation &&
    next.undoStarted === true &&
    previous.undoStarted !== true &&
    next.disabledUntil === previous.disabledUntil &&
    next.designatedHost === previous.designatedHost &&
    next.proofExpiresAt === previous.proofExpiresAt
  );
}

/** Copies a higher external generation into its repository partition. */
export async function syncOwnerDisable(
  ports: OwnerPorts,
  context: UnitContext,
  external: OwnerDisable,
): Promise<Outcome<OwnerDisable>> {
  const partition = repositoryPartition(external.repository);
  const read = () =>
    ports.storage.run(context, partition, readOwnerDisable, null);
  const initial = await read();
  if (!initial.ok) return initial;
  if (
    initial.value === null ||
    external.generation > initial.value.generation
  ) {
    const kept = await ports.storage.run(
      context,
      partition,
      recordOwnerDisable,
      external,
    );
    if (!kept.ok) return kept;
    if (kept.value) return ok(external);
    // A concurrent command wrote a newer generation during reconciliation.
    const newer = await read();
    if (!newer.ok) return newer;
    if (newer.value === null)
      return failed(
        "unavailable",
        "the owner disable disappeared during reconciliation",
      );
    return ok(newer.value);
  }
  if (
    initial.value.generation === external.generation &&
    (initial.value.disabledUntil !== external.disabledUntil ||
      initial.value.designatedHost !== external.designatedHost ||
      initial.value.proofExpiresAt !== external.proofExpiresAt)
  )
    return failed(
      "unavailable",
      "owner disable stores disagree at the same generation",
    );
  return ok(initial.value);
}

/** A missing external record leaves the database's copy in force. */
export async function currentOwnerDisable(
  ports: OwnerPorts,
  context: UnitContext,
  repository: string,
): Promise<Outcome<OwnerDisable | null>> {
  const outside = await ports.disableRecords.read(context);
  if (!outside.ok) return outside;
  const record = outside.value.find((row) => row.repository === repository);
  return record === undefined
    ? ports.storage.run(
        context,
        repositoryPartition(repository),
        readOwnerDisable,
        null,
      )
    : syncOwnerDisable(ports, context, record);
}

/** On start, an older backup is repaired wherever the external store is newer. */
export async function restoreOwnerDisables(
  ports: OwnerPorts,
  context: UnitContext,
): Promise<Outcome<void>> {
  const outside = await ports.disableRecords.read(context);
  if (!outside.ok) return outside;
  for (const entry of outside.value) {
    const synced = await syncOwnerDisable(ports, context, entry);
    if (!synced.ok) return synced;
  }
  return ok(undefined);
}
