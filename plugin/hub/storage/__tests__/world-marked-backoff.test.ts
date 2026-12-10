import { expect, test } from "bun:test";
import { failed, ok } from "../../../shared/outcome.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import { repositoryPartition } from "../../core/partitions.ts";
import type { UnitContext } from "../../core/unit.ts";
import {
  readWorldTargets,
  writeWorld,
  type TargetWrite,
} from "../../core/world-operations.ts";
import { MARKED_JOB, markedHandler } from "../../core/world-marked.ts";
import type { WorldReader } from "../../core/world-reader.ts";
import { NO_LINEAR_ROWS } from "./linear-stubs.ts";
import { openHubSqlite } from "../../process/sqlite.ts";
import { createStorage } from "../storage.ts";

const REPOSITORY = "example/widgets";
const PARTITION = repositoryPartition(REPOSITORY);
const START = 1_800_000_000_000;

function fixture() {
  const opened = openHubSqlite(":memory:");
  if (!opened.ok) throw new Error(opened.failure.reason);
  const ports = fakePorts(START);
  const wired = {
    ...ports,
    storage: createStorage(opened.value.db, opened.value),
  };
  const context = (signal = new AbortController().signal) => ({
    unit: "test",
    deadlineAt: ports.clock.now() + 60_000,
    signal,
  });
  const put = (writes: readonly TargetWrite[]) =>
    wired.storage.run(context(), PARTITION, writeWorld, {
      writes,
      applied: [],
      now: ports.clock.now(),
      read: null,
    });
  const due = async () => {
    const held = await wired.storage.run(
      context(),
      PARTITION,
      readWorldTargets,
      { targets: ["pull:001"] },
    );
    return held.ok ? (held.value[0]?.readDueAt ?? null) : "unreadable";
  };
  const run = (reader: WorldReader) =>
    markedHandler(wired, reader, () => ok([REPOSITORY]))(context(), {
      job: MARKED_JOB,
      dueAt: ports.clock.now(),
    });
  return { close: () => opened.value.close(), due, ports: wired, put, run };
}

function pull(number: number, draft: boolean, version = START): TargetWrite {
  return {
    target: `pull:${String(number).padStart(3, "0")}`,
    kind: "pull",
    open: { value: true, version },
    facts: [{ fact: "draft", value: draft, version }],
  };
}

test("a mark between failed reads keeps the exponential backoff growing", async () => {
  const { close, due, ports, put, run } = fixture();
  try {
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async (unit: UnitContext) => {
        ports.advance(unit.deadlineAt - ports.clock.now());
        return failed("unreachable", "the upstream request timed out");
      },
      inventory: async () => ok({ writes: [], next: null }),
    };

    expect((await put([{ ...pull(1, false), mark: true }])).ok).toBe(true);
    ports.advance(10_000);
    expect(await run(reader)).toEqual(ok(undefined));
    // The first failure backs off one minute past the read's own budget.
    const first = START + 10_000 + 25_000 + 60_000;
    expect(await due()).toBe(first);

    // A delivery marks the target again while its retry is pending: the mark
    // keeps the pending due time, so it keeps the delay behind it too.
    expect((await put([{ ...pull(1, false), mark: true }])).ok).toBe(true);
    expect(await due()).toBe(first);
    ports.advance(first - ports.clock.now());
    expect(await run(reader)).toEqual(ok(undefined));
    // The next failure backs off from a minute to two, not back to one.
    expect(await due()).toBe(first + 25_000 + 120_000);
  } finally {
    close();
  }
});

test.each([
  {
    name: "a fractional reset",
    until: START + 310_000.25,
    readDueAt: START + 310_000,
  },
  {
    name: "a reset too far out to trust",
    until: Number.MAX_SAFE_INTEGER,
    readDueAt: START + 10_000 + 60 * 60_000,
  },
])(
  "a rate limit naming $name defers to a whole, bounded wait",
  async ({ until, readDueAt }) => {
    const { close, due, ports, put, run } = fixture();
    try {
      const reader: WorldReader = {
        ...NO_LINEAR_ROWS,
        read: async () => ({
          ok: false,
          failure: {
            code: "rate-limited",
            reason: "the fixture held its quota",
            until,
          },
        }),
        inventory: async () => ok({ writes: [], next: null }),
      };

      expect((await put([{ ...pull(1, false), mark: true }])).ok).toBe(true);
      ports.advance(10_000);
      // The deferral is recorded rather than refused as a deadline no time.
      expect(await run(reader)).toEqual(ok(undefined));
      expect(await due()).toBe(readDueAt);
    } finally {
      close();
    }
  },
);
