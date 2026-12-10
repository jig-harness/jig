/**
 * A host's `read` of a copy that already waits on a background read
 * (`core/world-host-read.ts`): a mark is pending, or its last read was
 * deferred, so the call answers the copy it holds and starts no second
 * refresh, and the pending read is left where it was scheduled.
 */
import { expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import { repositoryPartition } from "../../core/partitions.ts";
import type { UnitContext } from "../../core/unit.ts";
import { hostWorldReader } from "../../core/world-host-read.ts";
import { MARKED_JOB, markedHandler } from "../../core/world-marked.ts";
import type { WorldReader } from "../../core/world-reader.ts";
import { readWorldTargets, takeDueRead } from "../../core/world-operations.ts";
import { NO_LINEAR_ROWS } from "./linear-stubs.ts";
import {
  fixture,
  host,
  observing,
  REPO,
  saveStalePull,
  TARGET,
  upstream,
} from "./world-host-read-fixtures.ts";

const PARTITION = repositoryPartition(REPO);

/** The time a target waits for a background read, or null when none is scheduled. */
async function readDueAt(
  ports: ReturnType<typeof fixture>["ports"],
  context: UnitContext,
) {
  const held = await ports.storage.run(context, PARTITION, readWorldTargets, {
    targets: ["pull:1"],
  });
  return held.ok ? (held.value[0]?.readDueAt ?? null) : "unreadable";
}

/** An upstream that never answers inside the call, counting the reads it was asked for. */
function hanging() {
  const reads: string[] = [];
  const never = Promise.withResolvers<never>();
  return {
    reads,
    reader: upstream(async (_unit, request) => {
      reads.push(request.target);
      return never.promise;
    }),
  };
}

test("a second stale read of a pull already marked starts no refresh and keeps its due time", async () => {
  const { ports, context, close } = fixture();
  try {
    const at = await saveStalePull(ports, context);
    const { observed, events } = observing(ports);
    const hangingReader = hanging();
    const read = hostWorldReader(observed, hangingReader.reader);
    const deadline = (now: number) => ({
      ...context,
      signal: AbortSignal.timeout(500),
      deadlineAt: now + 500,
    });

    const first = await read(deadline(at), host("a"), {
      targets: [TARGET],
      notOlderThan: at,
    });
    expect(first.ok && JSON.parse(first.value.body).failures).toEqual([
      { index: 0, code: "unreachable", cause: "refresh-late" },
    ]);
    expect(hangingReader.reads).toEqual(["pull:1"]);
    expect(await readDueAt(ports, context)).toBe(at + 10_000);

    ports.advance(2_000);
    const later = ports.clock.now();
    const second = await read(deadline(later), host("a"), {
      targets: [TARGET],
      notOlderThan: later,
    });
    expect(second.ok && JSON.parse(second.value.body).failures).toEqual([
      { index: 0, code: "unreachable", cause: "refresh-pending" },
    ]);
    // The hub's scheduling state stays out of the answer it packs.
    expect(
      second.ok && JSON.parse(second.value.body).targets[0],
    ).not.toHaveProperty("readDueAt");
    // The pending read is not started again, nor moved earlier.
    expect(hangingReader.reads).toEqual(["pull:1"]);
    expect(await readDueAt(ports, context)).toBe(at + 10_000);
    expect(
      events.filter((event) => event.name === "hub.world.read-through-late"),
    ).toHaveLength(1);

    expect(
      await ports.storage.run(context, PARTITION, takeDueRead, {
        now: at + 9_999,
      }),
    ).toEqual(ok(null));
    expect(
      await ports.storage.run(context, PARTITION, takeDueRead, {
        now: at + 10_000,
      }),
    ).toEqual(ok({ target: "pull:1", kind: "pull" }));
  } finally {
    close();
  }
});

test("a stale pull that cannot refresh inside the call converges through one background read", async () => {
  const { ports, context, close } = fixture();
  try {
    const at = await saveStalePull(ports, context);
    const hangingReader = hanging();
    const read = hostWorldReader(ports, hangingReader.reader);
    const answer = await read(
      { ...context, signal: AbortSignal.timeout(500), deadlineAt: at + 500 },
      host("a"),
      { targets: [TARGET], notOlderThan: at },
    );
    expect(answer.ok && JSON.parse(answer.value.body).failures).toEqual([
      { index: 0, code: "unreachable", cause: "refresh-late" },
    ]);

    ports.advance(10_000);
    // A stale read while the mark is due starts no second inline refresh.
    const warming = await read(
      { ...context, signal: AbortSignal.timeout(500), deadlineAt: at + 10_500 },
      host("a"),
      { targets: [TARGET], notOlderThan: ports.clock.now() },
    );
    expect(warming.ok && JSON.parse(warming.value.body).failures).toEqual([
      { index: 0, code: "unreachable", cause: "refresh-pending" },
    ]);
    expect(hangingReader.reads).toEqual(["pull:1"]);

    // The background read confirms the copy once, where the inline calls could not.
    const now = ports.clock.now();
    const background: string[] = [];
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async (_unit, input) => {
        background.push(input.target);
        return ok({
          writes: [{ target: input.target, kind: "pull", facts: [] }],
          notModified: false,
        });
      },
      inventory: async () => ok({ writes: [], next: null }),
    };
    const handler = markedHandler(ports, reader, () => ok([REPO]));
    expect(
      await handler(
        {
          unit: "test",
          signal: new AbortController().signal,
          deadlineAt: now + 60_000,
        },
        { job: MARKED_JOB, dueAt: now },
      ),
    ).toEqual(ok(undefined));
    expect(background).toEqual(["pull:1"]);
    expect(await readDueAt(ports, context)).toBe(null);

    const served = await read(
      {
        ...context,
        signal: AbortSignal.timeout(500),
        deadlineAt: now + 500,
      },
      host("a"),
      { targets: [TARGET], notOlderThan: now, copyOnly: true },
    );
    expect(served.ok && JSON.parse(served.value.body).targets[0]).toMatchObject(
      { target: "pull:1", confirmedAt: now },
    );
    expect(hangingReader.reads).toEqual(["pull:1"]);
    expect(background).toEqual(["pull:1"]);
  } finally {
    close();
  }
});
