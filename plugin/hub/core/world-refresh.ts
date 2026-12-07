import { ok, type Outcome } from "../../shared/outcome.ts";
import type { HubPorts } from "./ports.ts";
import type { UnitContext } from "./unit.ts";
import {
  PULL_READ_INCOMPLETE,
  readWorldTargets,
  type TargetKind,
  type TargetWrite,
  writeWorld,
} from "./world-operations.ts";
import { readWithin, withWorldReadLease } from "./world-read-lease.ts";
import { persistWorldRead } from "./world-read-write.ts";
import { pullReadHold, type WorldReader } from "./world-reader.ts";
export type WorldJobPorts = Pick<
  HubPorts,
  "storage" | "clock" | "observability"
>;

export const ACTIVE_INTERVAL_MS = 10 * 60_000;
// Allow one missed report interval before an unlabelled target leaves this class.
export const ACTIVE_REPORT_MS = 2 * ACTIVE_INTERVAL_MS;

export function drift(
  ports: WorldJobPorts,
  context: UnitContext,
  partition: string,
  count: number,
): void {
  if (count > 0)
    ports.observability.metric(context, {
      name: "hub.world.drift",
      value: count,
      at: ports.clock.now(),
      labels: { partition },
    });
}

export async function keepRead(
  ports: WorldJobPorts,
  context: UnitContext,
  partition: string,
  writes: readonly TargetWrite[],
  at: number,
  swept: boolean,
): Promise<Outcome<void>> {
  const saved = await ports.storage.run(context, partition, writeWorld, {
    writes,
    read: { at, swept },
    now: ports.clock.now(),
    applied: [],
  });
  if (!saved.ok) return saved;
  drift(ports, context, partition, saved.value.changed.length);
  return ok(undefined);
}

/**
 * Refresh a target while holding the same read lease as host read-throughs.
 * A pull request over a fixed cap is a completed read: its header and the
 * hold's reason are written and reported, and the next mark or sweep tries
 * it again. `readTimeoutMs` bounds the upstream read inside the caller's
 * deadline, so the caller keeps time to release the lease and checkpoint.
 */
export async function refreshWorld(
  ports: WorldJobPorts,
  reader: WorldReader,
  context: UnitContext,
  partition: string,
  target: string,
  kind: TargetKind,
  swept: boolean,
  activeOnly = false,
  readTimeoutMs?: number,
): Promise<Outcome<boolean>> {
  async function refresh(unit: UnitContext): Promise<Outcome<void>> {
    const at = ports.clock.now();
    const snapshot = await ports.storage.run(
      unit,
      partition,
      readWorldTargets,
      {
        targets: [target],
        activeSince: Math.max(1, at - ACTIVE_REPORT_MS),
      },
    );
    if (!snapshot.ok) return snapshot;
    const held = snapshot.value[0];
    const hold = pullReadHold(held);
    if (activeOnly && hold !== null) return ok(undefined);
    const upstream = await reader.read(unit, {
      partition,
      target,
      kind,
      active: held?.active === true,
      ...(held === undefined ? {} : { held }),
    });
    if (!upstream.ok) return upstream;
    const saved = await persistWorldRead(
      ports,
      unit,
      partition,
      target,
      upstream.value.writes,
      { at, swept },
    );
    if (!saved.ok) return saved;
    drift(ports, unit, partition, saved.value.changed.length);
    const reason = upstream.value.writes
      .find((write) => write.target === target)
      ?.facts.find((fact) => fact.fact === PULL_READ_INCOMPLETE)?.value;
    if (typeof reason === "string")
      ports.observability.event(unit, {
        name: "hub.world.pull-read-held",
        at: ports.clock.now(),
        fields: { partition, target, reason },
      });
    return ok(undefined);
  }
  const read = await withWorldReadLease(
    ports,
    context,
    partition,
    target,
    (unit) =>
      readTimeoutMs === undefined
        ? refresh(unit)
        : readWithin(ports, unit, readTimeoutMs, refresh),
  );
  return read.ok ? ok(read.value.taken) : read;
}
