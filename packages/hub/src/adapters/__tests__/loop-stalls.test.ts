import { expect, test } from "bun:test";
import {
  countLoopRead,
  enableLoopStalls,
  measureLoopWork,
  observeLoopPass,
  type LoopStall,
} from "../loop-stalls.ts";

function fixture(limitMs = 50) {
  const emitted: LoopStall[] = [];
  let time = 0;
  let scheduled: (() => void) | undefined;
  const monitor = enableLoopStalls({
    now: () => time,
    emit: (stall) => emitted.push(stall),
    limitMs,
    schedule(flush) {
      expect(scheduled).toBeUndefined();
      scheduled = flush;
      return () => {
        scheduled = undefined;
      };
    },
  });
  return {
    monitor,
    emitted,
    spend: (ms: number) => (time += ms),
    endTurn() {
      const flush = scheduled;
      expect(flush).toBeDefined();
      scheduled = undefined;
      flush?.();
    },
  };
}

test("counts synchronous work across awaits without counting time spent waiting", async () => {
  const { monitor, emitted, spend, endTurn } = fixture();
  using stalls = monitor;
  const gate = Promise.withResolvers<void>();
  const pass = observeLoopPass("rounds", async () => {
    spend(40);
    countLoopRead(2);
    await gate.promise;
    await Promise.resolve();
    measureLoopWork(() => {
      spend(30);
      countLoopRead(6);
      measureLoopWork(() => {
        spend(25);
        countLoopRead(0, 10);
      });
    });
  });
  endTurn();
  spend(2_000);
  expect(emitted).toEqual([]);
  gate.resolve();
  await pass;
  endTurn();
  expect(emitted).toEqual([
    { name: "rounds", milliseconds: 55, rows: 6, bytes: 10 },
  ]);
  expect(stalls.worst()).toEqual(emitted[0] ?? null);
});

test("groups adjacent measured work and isolates interleaved operations", async () => {
  const { monitor, emitted, spend, endTurn } = fixture();
  using stalls = monitor;
  await Promise.all([
    observeLoopPass("pickups", async () => {
      countLoopRead(2);
      spend(40);
      await Promise.resolve();
      measureLoopWork(() => spend(25));
    }),
    observeLoopPass("request.work", () => {
      countLoopRead(0, 99);
      spend(55);
    }),
  ]);
  endTurn();
  expect(emitted).toEqual([
    { name: "request.work", milliseconds: 55, rows: 0, bytes: 99 },
    { name: "pickups", milliseconds: 65, rows: 2, bytes: 0 },
  ]);
  expect(stalls.worst()?.name).toBe("pickups");
});

test("expires each sample an hour after its measured work finished", () => {
  const { monitor, spend, endTurn } = fixture();
  using stalls = monitor;
  observeLoopPass("upkeep", () => spend(100));
  spend(400);
  observeLoopPass("push", () => spend(60));
  endTurn();
  spend(3_599_540);
  expect(stalls.worst()?.name).toBe("push");
  spend(460);
  expect(stalls.worst()).toBeNull();
});

test("accounts for a shared checkpoint separately from the request that triggers it", () => {
  const { monitor, emitted, spend, endTurn } = fixture();
  using _stalls = monitor;
  observeLoopPass("request.authenticate", () => {
    spend(40);
    countLoopRead(6);
    observeLoopPass("storage.wal-checkpoint", () => spend(300));
    spend(20);
  });
  endTurn();
  expect(emitted).toEqual([
    { name: "storage.wal-checkpoint", milliseconds: 300, rows: 0, bytes: 0 },
    { name: "request.authenticate", milliseconds: 60, rows: 6, bytes: 0 },
  ]);
});

test("reports a contiguous pause when its parts fall below the limit", () => {
  const { monitor, emitted, spend, endTurn } = fixture(100);
  using stalls = monitor;
  observeLoopPass("request.authenticate", () => {
    spend(40);
    countLoopRead(6);
    observeLoopPass("storage.wal-checkpoint", () => spend(80));
    spend(20);
  });
  endTurn();
  expect(emitted).toEqual([
    { name: "loop.combined", milliseconds: 140, rows: 6, bytes: 0 },
  ]);
  expect(stalls.worst()).toEqual(emitted[0] ?? null);
});

test("Health names a slow caller when its nested work is brief", () => {
  const { monitor, emitted, spend, endTurn } = fixture(100);
  using stalls = monitor;
  observeLoopPass("source-refresh", () => {
    spend(140);
    countLoopRead(14);
    observeLoopPass("storage.local-commit", () => spend(2));
  });
  endTurn();
  expect(emitted).toEqual([
    { name: "source-refresh", milliseconds: 140, rows: 14, bytes: 0 },
  ]);
  expect(stalls.worst()).toEqual({
    name: "source-refresh",
    milliseconds: 142,
    rows: 14,
    bytes: 0,
  });
});

test.each([
  [60, "storage.wal-checkpoint"],
  [130, "loop.combined"],
] as const)(
  "keeps the full pause in Health when a 480 ms checkpoint interrupts %i ms of caller work",
  (callerMs, healthName) => {
    const { monitor, emitted, spend, endTurn } = fixture(100);
    using stalls = monitor;
    observeLoopPass("request.authenticate", () => {
      countLoopRead(6);
      spend(40);
      observeLoopPass("storage.wal-checkpoint", () => spend(480));
      spend(callerMs - 40);
    });
    endTurn();
    expect(emitted).toEqual([
      { name: "storage.wal-checkpoint", milliseconds: 480, rows: 0, bytes: 0 },
      ...(callerMs > 100
        ? [
            {
              name: "request.authenticate",
              milliseconds: callerMs,
              rows: 6,
              bytes: 0,
            },
          ]
        : []),
    ]);
    expect(stalls.worst()).toEqual({
      name: healthName,
      milliseconds: 480 + callerMs,
      rows: 6,
      bytes: 0,
    });
  },
);

test("Health reports combined work when two nested operations are slow", () => {
  const { monitor, emitted, spend, endTurn } = fixture(100);
  using stalls = monitor;
  observeLoopPass("source-refresh", () => {
    observeLoopPass("storage.recovery-append", () => spend(200));
    observeLoopPass("storage.local-commit", () => spend(150));
  });
  endTurn();
  expect(emitted).toEqual([
    { name: "storage.recovery-append", milliseconds: 200, rows: 0, bytes: 0 },
    { name: "storage.local-commit", milliseconds: 150, rows: 0, bytes: 0 },
  ]);
  expect(stalls.worst()).toEqual({
    name: "loop.combined",
    milliseconds: 350,
    rows: 0,
    bytes: 0,
  });
});

test("includes every nested part in the combined report", () => {
  const { monitor, emitted, spend, endTurn } = fixture(100);
  using _stalls = monitor;
  observeLoopPass("outer", () => {
    spend(50);
    observeLoopPass("middle", () => {
      spend(60);
      observeLoopPass("inner", () => spend(70));
    });
  });
  endTurn();
  expect(emitted).toEqual([
    { name: "loop.combined", milliseconds: 180, rows: 0, bytes: 0 },
  ]);
});

test("accounts for a nested async step's same-turn microtask work in Health", async () => {
  const { monitor, emitted, spend, endTurn } = fixture(100);
  using stalls = monitor;
  const pass = observeLoopPass("source-pulls", async () => {
    await observeLoopPass("source-pulls.first-reads", async () => {
      await Promise.resolve();
      measureLoopWork(() => {
        spend(155);
        countLoopRead(55);
      });
    });
  });
  await pass;
  endTurn();
  expect(emitted).toEqual([
    {
      name: "source-pulls.first-reads",
      milliseconds: 155,
      rows: 55,
      bytes: 0,
    },
  ]);
  expect(stalls.worst()).toEqual({
    name: "source-pulls.first-reads",
    milliseconds: 155,
    rows: 55,
    bytes: 0,
  });
});

test("combines Turn-0 sync and nested async microtask work into loop.combined", async () => {
  const { monitor, emitted, spend, endTurn } = fixture(100);
  using stalls = monitor;
  const pass = observeLoopPass("source-pulls", async () => {
    observeLoopPass("source-pulls.targets", () => {
      spend(60);
      countLoopRead(10);
    });
    await observeLoopPass("source-pulls.first-reads", async () => {
      await Promise.resolve();
      measureLoopWork(() => {
        spend(60);
        countLoopRead(20);
      });
    });
  });
  await pass;
  endTurn();
  expect(emitted).toEqual([
    { name: "loop.combined", milliseconds: 120, rows: 30, bytes: 0 },
  ]);
  expect(stalls.worst()).toEqual({
    name: "loop.combined",
    milliseconds: 120,
    rows: 30,
    bytes: 0,
  });
});
