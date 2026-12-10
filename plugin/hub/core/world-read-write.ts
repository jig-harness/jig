import { ok, type Outcome } from "../../shared/outcome.ts";
import type { HubPorts } from "./ports.ts";
import { DIRECTORY_PARTITION } from "./partitions.ts";
import type { UnitContext } from "./unit.ts";
import { record } from "./world-facts.ts";
import {
  markRowDependents,
  queueTarget,
  readWorldTargets,
  ROWS_STALE,
  rowsTarget,
  removeUnswept,
  ROW_FACT,
  writeWorld,
  type FactWrite,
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

  const before = await heldKeys(ports, context, partition, target);
  if (!before.ok) return before;
  const confirmed = await ports.storage.run(context, partition, writeWorld, {
    writes: writes.filter((value) => value.target === target),
    read,
    now: ports.clock.now(),
    applied: [],
  });
  if (!confirmed.ok) return confirmed;
  const dependents = await markDependents(
    ports,
    context,
    { partition, target, before: before.value },
    writes,
    confirmed.value.changed,
  );
  if (!dependents.ok) return dependents;
  return ok({
    ...confirmed.value,
    changed: [...changed, ...confirmed.value.changed],
  });
}

/** The text at `path` in `value`, or null. */
function textAt(value: unknown, path: readonly string[]): string | null {
  let at = value;
  for (const field of path) at = record(at)?.[field];
  return typeof at === "string" ? at : null;
}

/** The text `name`'s field `path` holds in `facts`, or null. */
function textOf(
  facts: readonly FactWrite[],
  name: string,
  path: readonly string[],
): string | null {
  return textAt(facts.find((fact) => fact.fact === name)?.value, path);
}

/** A Linear issue's keys (from `issue` and `row`) and its row's parent's key, as the copy holds them; null for another target. */
interface IssueKeys {
  readonly keys: readonly string[];
  readonly parent: string | null;
}

const knownStrings = (values: readonly (string | null)[]): string[] => [
  ...new Set(values.filter((value): value is string => value !== null)),
];

/** The keys issue `target` holds before a read writes it: so a moved key or parent marks the rows that named the old one. */
async function heldKeys(
  ports: Pick<HubPorts, "storage">,
  context: UnitContext,
  partition: string,
  target: string,
): Promise<Outcome<IssueKeys | null>> {
  if (partition !== DIRECTORY_PARTITION || !target.startsWith("linear:"))
    return ok(null);
  const held = await ports.storage.run(context, partition, readWorldTargets, {
    targets: [target],
  });
  if (!held.ok) return held;
  const facts = held.value[0]?.facts ?? {};
  return ok({
    keys: knownStrings([
      textAt(facts.issue?.value, ["identifier"]),
      textAt(facts[ROW_FACT]?.value, ["identifier"]),
    ]),
    parent: textAt(facts[ROW_FACT]?.value, ["parent", "identifier"]),
  });
}

/**
 * The keys whose rows a read of Linear issue `target` moved: its key and
 * its parent's, before and after the read; null when the read moved
 * neither its row nor its key nor its place.
 */
function movedKeys(
  read: { target: string; before: IssueKeys | null },
  writes: readonly TargetWrite[],
  changed: readonly {
    readonly target: string;
    readonly facts: readonly string[];
  }[],
): { keys: string[]; parents: string[] } | null {
  const { target, before } = read;
  if (before === null) return null;
  const write = writes.find((one) => one.target === target);
  const facts = write?.facts ?? [];
  const key = textOf(facts, "issue", ["identifier"]);
  const parent = textOf(facts, ROW_FACT, ["parent", "identifier"]);
  const keyChanged =
    key === null
      ? before.keys.length > 0
      : before.keys.length !== 1 || before.keys[0] !== key;
  const moved =
    changed.some(
      (one) => one.target === target && one.facts.includes(ROW_FACT),
    ) ||
    write?.placement?.departed === true ||
    keyChanged ||
    parent !== before.parent;
  if (!moved) return null;
  return {
    keys: knownStrings([...before.keys, key]),
    parents: knownStrings([before.parent, parent]),
  };
}

/**
 * After a read moved issue `target`'s row, its key or its place, mark the
 * rows that carry part of it: each that names it, by its key before or
 * after, as a related issue or a parent, and its parent's before and after,
 * whose open children it may have left.
 */
async function markDependents(
  ports: Pick<HubPorts, "storage" | "clock">,
  context: UnitContext,
  read: { partition: string; target: string; before: IssueKeys | null },
  writes: readonly TargetWrite[],
  changed: readonly {
    readonly target: string;
    readonly facts: readonly string[];
  }[],
): Promise<Outcome<void>> {
  const moved = movedKeys(read, writes, changed);
  if (moved === null) return ok(undefined);
  const now = ports.clock.now();
  const marked = await ports.storage.run(
    context,
    read.partition,
    markRowDependents,
    {
      embedded: moved.keys,
      issues: moved.parents,
      except: read.target,
      now,
      limit: DEPENDENTS_MARKED,
    },
  );
  if (!marked.ok) return marked;
  if (marked.value.over.length === 0) return ok(undefined);
  // Too many rows carry this issue to read each: their teams' queues read as
  // behind until the next rows inventory reads them all.
  const stale = await ports.storage.run(context, read.partition, writeWorld, {
    writes: marked.value.over.map((team) => ({
      target: rowsTarget(team),
      kind: "linear" as const,
      facts: [{ fact: ROWS_STALE, value: now, version: now }],
    })),
    read: null,
    now,
    applied: [],
  });
  return stale.ok ? ok(undefined) : stale;
}

/**
 * The most rows one change marks to be read: an issue more rows carry (an
 * epic with many children) marks none, and leaves them to the hourly rows
 * inventory, which reads 25 a request instead of one.
 */
const DEPENDENTS_MARKED = 100;
