/**
 * The background read a host's `read` promises for a copy it answers stale
 * (`core/world-host-read.ts`): the answer's `failures` entry carries
 * `marked: false` when the mark that schedules that read failed, and
 * nothing extra when the mark held.
 */
import { expect, test } from "bun:test";
import { failed, ok } from "../../../shared/outcome.ts";
import { repositoryPartition } from "../../core/partitions.ts";
import { hostWorldReader } from "../../core/world-host-read.ts";
import {
  type TargetWrite,
  takeDueRead,
  writeWorld,
} from "../../core/world-operations.ts";
import {
  fixture,
  host,
  observing,
  REPO,
  saveStalePull,
  TARGET,
  upstream,
} from "./world-host-read-fixtures.ts";

/** `ports` whose store refuses every write that marks a target for a background read. */
function refusingMarks(ports: ReturnType<typeof fixture>["ports"]) {
  const storage: typeof ports.storage = {
    ...ports.storage,
    run: (unit, partition, op, input) => {
      const marks =
        op.name === writeWorld.name &&
        (input as { writes: readonly TargetWrite[] }).writes.some(
          (write) => write.mark === true,
        );
      return marks
        ? Promise.resolve(failed("unavailable", "the store is closed"))
        : ports.storage.run(unit, partition, op, input);
    },
  };
  return { ...ports, storage };
}

/** Read the stale pull target with an upstream that never answers inside the call. */
async function readLate(ports: ReturnType<typeof fixture>["ports"]) {
  const refresh = Promise.withResolvers<never>();
  const read = hostWorldReader(
    ports,
    upstream(async () => refresh.promise),
  );
  const at = ports.clock.now();
  return read(
    {
      unit: "host:read",
      signal: AbortSignal.timeout(500),
      deadlineAt: at + 500,
    },
    host("a"),
    { targets: [TARGET], notOlderThan: at },
  );
}

test("a late refresh whose background mark fails says the mark failed", async () => {
  const { ports, context, close } = fixture();
  try {
    const at = await saveStalePull(ports, context);
    const { observed, events } = observing(refusingMarks(ports));
    const answer = await readLate(observed);
    expect(answer.ok && JSON.parse(answer.value.body)).toEqual(
      expect.objectContaining({
        targets: [expect.objectContaining({ confirmedAt: at - 1 })],
        failures: [
          {
            index: 0,
            code: "unreachable",
            cause: "refresh-late",
            marked: false,
          },
        ],
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        name: "hub.world.read-through-late",
        fields: expect.objectContaining({ marked: false }),
      }),
    );
    expect(
      await ports.storage.run(context, repositoryPartition(REPO), takeDueRead, {
        now: at + 60_000,
      }),
    ).toEqual(ok(null));
  } finally {
    close();
  }
});

test("a late refresh whose background mark holds carries no marked flag", async () => {
  const { ports, context, close } = fixture();
  try {
    await saveStalePull(ports, context);
    const answer = await readLate(ports);
    const body = answer.ok ? JSON.parse(answer.value.body) : null;
    expect(body?.failures).toEqual([
      { index: 0, code: "unreachable", cause: "refresh-late" },
    ]);
  } finally {
    close();
  }
});
