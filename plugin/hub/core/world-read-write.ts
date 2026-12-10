import { ok } from "../../shared/outcome.ts";
import type { HubPorts } from "./ports.ts";
import { DIRECTORY_PARTITION } from "./partitions.ts";
import type { UnitContext } from "./unit.ts";
import {
  queueTarget,
  removeUnswept,
  writeWorld,
  type TargetWrite,
} from "./world-operations.ts";

const WRITE_BATCH = 500;

/** Reconcile absent issues only after the final inventory page is stored. */
export async function finishWorldInventory(
  ports: Pick<HubPorts, "storage" | "clock">,
  context: UnitContext,
  team: string,
  startedAt: number,
) {
  const removed = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    removeUnswept,
    {
      scope: team,
      before: startedAt,
      now: ports.clock.now(),
    },
  );
  if (!removed.ok) return removed;
  const confirmed = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    writeWorld,
    {
      writes: [
        {
          target: queueTarget(team),
          kind: "linear",
          placement: { scope: team, departed: false, version: startedAt },
          facts: [{ fact: "inventory", value: true, version: startedAt }],
        },
      ],
      now: ports.clock.now(),
      read: { at: startedAt, swept: true },
      applied: [],
    },
  );
  return confirmed.ok ? removed : confirmed;
}

/** Persist a read's projection, confirming the read target and any complete bulk-read targets. */
export async function persistWorldRead(
  ports: Pick<HubPorts, "storage" | "clock">,
  context: UnitContext,
  partition: string,
  target: string,
  writes: readonly TargetWrite[],
  read: { readonly at: number; readonly swept: boolean },
) {
  const discovered = writes.filter(
    (value) => value.target !== target && value.confirmed !== true,
  );
  const confirmedChildren = writes.filter(
    (value) => value.target !== target && value.confirmed === true,
  );
  const changed: Array<{
    readonly target: string;
    readonly facts: readonly string[];
  }> = [];
  for (let offset = 0; offset < discovered.length; offset += WRITE_BATCH) {
    const saved = await ports.storage.run(context, partition, writeWorld, {
      writes: discovered.slice(offset, offset + WRITE_BATCH),
      read: null,
      now: ports.clock.now(),
      applied: [],
    });
    if (!saved.ok) return saved;
    changed.push(...saved.value.changed);
  }
  for (
    let offset = 0;
    offset < confirmedChildren.length;
    offset += WRITE_BATCH
  ) {
    const saved = await ports.storage.run(context, partition, writeWorld, {
      writes: confirmedChildren.slice(offset, offset + WRITE_BATCH),
      read,
      now: ports.clock.now(),
      applied: [],
    });
    if (!saved.ok) return saved;
    changed.push(...saved.value.changed);
  }

  const confirmed = await ports.storage.run(context, partition, writeWorld, {
    writes: writes.filter((value) => value.target === target),
    read,
    now: ports.clock.now(),
    applied: [],
  });
  return confirmed.ok
    ? ok({
        ...confirmed.value,
        changed: [...changed, ...confirmed.value.changed],
      })
    : confirmed;
}
