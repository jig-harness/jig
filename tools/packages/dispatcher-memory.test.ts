// Scope: the memory a host keeps free. With a faked reading below what the
// next agent needs, the host takes no seat, so it claims nothing and tells the
// Hub its usable slots are limited by load; room raises them only after it
// lasted. Read figures come from /proc and the service's own cgroup.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  parseHostConfig,
  type Runner,
} from "../../packages/dispatcher/src/host/config.ts";
import {
  type MemoryReading,
  memoryRoom,
  RAISE_MS,
  readMemory,
  WARM_MS,
} from "../../packages/dispatcher/src/host/memory.ts";
import type { HostConfig } from "../../packages/dispatcher/src/host/config.ts";
import type { HostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { openSeats } from "../../packages/dispatcher/src/host/seats.ts";
import { statusReport } from "../../packages/dispatcher/src/host/status.ts";

const GIB = 1024 ** 3;
const runner: Runner = {
  name: "claude",
  kind: "claude",
  model: "claude-sonnet",
  procedure: "do-item",
  minutes: 45,
  slots: 8,
};

/** A faked reading. Without `leftBytes` the service has no limit of its own,
 * and "unread" says that its figures cannot be read. */
type Faked = Omit<MemoryReading, "leftBytes"> & {
  readonly leftBytes?: number | null | "unread";
};

function fake({ leftBytes = null, ...rest }: Faked): MemoryReading {
  return leftBytes === "unread" ? rest : { ...rest, leftBytes };
}

/** A host of eight slots whose agents need 2 GiB each and that keeps 1 GiB. */
function sized(reading: Faked = { freeBytes: 16 * GIB }) {
  const now = { ms: 0, reading };
  const events: { event: string; details?: object }[] = [];
  let changes = 0;
  const memory = memoryRoom(
    { perAgentMiB: 2048, keepFreeMiB: 1024 },
    () => fake(now.reading),
    { now: () => now.ms },
    (event, details) => events.push({ event, ...(details ? { details } : {}) }),
    () => {
      changes += 1;
    },
  );
  const seats = openSeats(
    { runners: [runner], limit: 8 },
    () => true,
    () => undefined,
    undefined,
    undefined,
    memory,
  );
  return { now, seats, events, changes: () => changes };
}

describe("a host that keeps memory free", () => {
  test("takes no seat when the free memory does not cover the next agent", () => {
    const { now, seats, changes } = sized();
    expect(seats.take()).toBeDefined();
    now.ms = WARM_MS;
    now.reading = { freeBytes: 2.5 * GIB };
    expect(seats.take()).toBeUndefined();
    expect(seats.capacity()).toEqual({
      usableSlots: 1,
      stageSlots: { pickup: 1, repair: 0, followup: 0, review: 0 },
      limitedBy: "load",
    });
    expect(seats.open()).toBe("");
    expect(seats.counts().availableSlots).toBe(0);
    expect(changes()).toBe(2);
  });

  test("holds back the memory of agents that just started", () => {
    // 9 GiB less 1 GiB kept is room for four agents of 2 GiB. Agents that
    // just started use nothing yet, and the reading stays the same.
    const { seats, now } = sized({ freeBytes: 9 * GIB });
    const taken = Array.from({ length: 4 }, () => seats.take());
    expect(taken.every(Boolean)).toBe(true);
    for (const seat of taken) seat?.started();
    expect(seats.take()).toBeUndefined();
    expect(seats.capacity()).toEqual({
      usableSlots: 4,
      stageSlots: { pickup: 4, repair: 0, followup: 0, review: 0 },
      limitedBy: "load",
    });
    // A later reading that still shows their memory free raises nothing
    // before the room has lasted the whole wait after they warmed up.
    now.ms = 1_000;
    seats.recount();
    now.ms = RAISE_MS + 1_000;
    seats.recount();
    expect(seats.capacity()).toEqual({
      usableSlots: 4,
      stageSlots: { pickup: 4, repair: 0, followup: 0, review: 0 },
      limitedBy: "load",
    });
    // They use it now, and an agent that ends gives its memory back.
    now.ms = WARM_MS;
    now.reading = { freeBytes: 1 * GIB };
    seats.recount();
    taken[0]?.leave();
    now.reading = { freeBytes: 3 * GIB };
    expect(seats.take()).toBeDefined();
    expect(seats.take()).toBeUndefined();
  });

  test("uses what is left of the service's own limit when that is less", () => {
    const { seats } = sized({ freeBytes: 64 * GIB, leftBytes: 3 * GIB });
    seats.recount();
    expect(seats.capacity()).toEqual({
      usableSlots: 1,
      stageSlots: { pickup: 1, repair: 1, followup: 1, review: 1 },
      limitedBy: "load",
    });
  });

  test("holds back an agent's share from its seat until it has run a while", () => {
    // Room for two agents. The first one's claim and workspace take minutes,
    // and the reading shows its share free all along.
    const { now, seats } = sized({ freeBytes: 5 * GIB });
    const slow = seats.take();
    for (now.ms = 0; now.ms <= WARM_MS + RAISE_MS; now.ms += 30_000)
      seats.recount();
    expect(seats.capacity()).toEqual({
      usableSlots: 2,
      stageSlots: { pickup: 2, repair: 1, followup: 1, review: 1 },
      limitedBy: "load",
    });
    seats.take()?.started();
    expect(seats.take()).toBeUndefined();
    slow?.started();
    expect(seats.take()).toBeUndefined();
  });

  test("keeps the service's limit when only its figures cannot be read", () => {
    const { now, seats } = sized({ freeBytes: 64 * GIB, leftBytes: 3 * GIB });
    seats.recount();
    now.reading = { freeBytes: 64 * GIB, leftBytes: "unread" };
    for (now.ms = 0; now.ms <= RAISE_MS * 2; now.ms += 30_000) seats.recount();
    expect(seats.capacity()).toEqual({
      usableSlots: 1,
      stageSlots: { pickup: 1, repair: 1, followup: 1, review: 1 },
      limitedBy: "load",
    });
  });

  test("starts the wait for room again after a reading it could not take", () => {
    const { now, seats } = sized({ freeBytes: 3 * GIB });
    seats.recount();
    now.ms = 1_000;
    now.reading = { freeBytes: 9 * GIB };
    seats.recount();
    now.ms = 2_000;
    now.reading = {};
    seats.recount();
    now.ms = RAISE_MS + 1_000;
    now.reading = { freeBytes: 9 * GIB };
    seats.recount();
    expect(seats.capacity().usableSlots).toBe(1);
    now.ms += RAISE_MS;
    seats.recount();
    expect(seats.capacity().usableSlots).toBe(4);
  });

  test("lowers at once and raises only after a few minutes of room", () => {
    const { now, seats } = sized({ freeBytes: 3 * GIB });
    seats.recount();
    const usable = () => seats.capacity().usableSlots;
    expect(usable()).toBe(1);
    // Memory swings around the need of a second agent.
    for (const [atMs, free] of [
      [10_000, 5],
      [20_000, 3],
      [30_000, 5],
      [RAISE_MS, 5],
      [RAISE_MS + 30_000 - 1, 9],
    ] as const) {
      now.ms = atMs;
      now.reading = { freeBytes: free * GIB };
      seats.recount();
      expect(usable()).toBe(1);
    }
    now.ms = RAISE_MS + 30_000;
    seats.recount();
    // The lowest of the whole wait: room for two.
    expect(usable()).toBe(2);
    now.ms += 1_000;
    now.reading = { freeBytes: 1 * GIB };
    seats.recount();
    expect(usable()).toBe(0);
  });

  test("never ends running agents and counts them in its usable slots", () => {
    const { now, seats } = sized();
    const running = [seats.take(), seats.take()];
    now.ms = WARM_MS;
    now.reading = { freeBytes: 0 };
    expect(seats.take()).toBeUndefined();
    expect(seats.capacity()).toEqual({
      usableSlots: 2,
      stageSlots: { pickup: 2, repair: 0, followup: 0, review: 0 },
      limitedBy: "load",
    });
    expect(seats.counts().activeAttempts).toBe(2);
    running[0]?.leave();
    seats.recount();
    expect(seats.capacity()).toEqual({
      usableSlots: 1,
      stageSlots: { pickup: 1, repair: 0, followup: 0, review: 0 },
      limitedBy: "load",
    });
  });

  test("keeps its last number while nothing can be read, and limits nothing before a first reading", () => {
    const { now, seats, events } = sized({});
    seats.take()?.started();
    expect(seats.capacity()).toEqual({
      usableSlots: 8,
      stageSlots: { pickup: 8, repair: 7, followup: 7, review: 7 },
    });
    now.ms = WARM_MS;
    now.reading = { freeBytes: 3 * GIB };
    seats.recount();
    expect(seats.capacity()).toEqual({
      usableSlots: 2,
      stageSlots: { pickup: 2, repair: 1, followup: 1, review: 1 },
      limitedBy: "load",
    });
    now.ms = RAISE_MS * 2;
    now.reading = {};
    seats.recount();
    seats.recount();
    expect(seats.capacity()).toEqual({
      usableSlots: 2,
      stageSlots: { pickup: 2, repair: 1, followup: 1, review: 1 },
      limitedBy: "load",
    });
    expect(
      events.filter(({ event }) => event === "memory-unreadable"),
    ).toHaveLength(2);
  });

  test("without the setting a seat is taken as before", () => {
    const seats = openSeats(
      { runners: [runner], limit: 4 },
      () => true,
      () => undefined,
    );
    seats.recount();
    expect(seats.take()).toBeDefined();
    expect(seats.capacity()).toEqual({
      usableSlots: 4,
      stageSlots: { pickup: 4, repair: 3, followup: 3, review: 3 },
    });
  });
});

test("memory that falls between the offer and the claim is reported before the host declines", async () => {
  const said: { usableSlots?: number; limitedBy?: string }[] = [];
  const now = { ms: 0, reading: { freeBytes: 18 * GIB } as Faked };
  const ending = new AbortController();
  const memory = memoryRoom(
    { perAgentMiB: 2048, keepFreeMiB: 1024 },
    () => fake(now.reading),
    { now: () => now.ms },
    () => undefined,
    () => status.say([]),
  );
  const seats = openSeats(
    { runners: [runner], limit: 8 },
    () => true,
    () => undefined,
    undefined,
    undefined,
    memory,
  );
  const status = statusReport(
    {
      hub: {
        status: async (sample: (typeof said)[number]) => {
          said.push(sample);
        },
      } as unknown as HostHub,
      clock: { now: () => now.ms } as never,
      config: { isPaused: () => false } as HostConfig,
      log: () => undefined,
    },
    seats,
    ending.signal,
  );
  seats.recount();
  await status.ended();
  expect(said.at(-1)).toMatchObject({ usableSlots: 8 });
  expect(said.at(-1)?.limitedBy).toBeUndefined();
  now.reading = { freeBytes: 2 * GIB };
  expect(seats.take()).toBeUndefined();
  await status.ended();
  expect(said.at(-1)).toMatchObject({ usableSlots: 0, limitedBy: "load" });
  expect(status.hasCurrentReport()).toBe(true);
  ending.abort();
});

describe("the memory reading", () => {
  function machine(files: Readonly<Record<string, string>>) {
    const root = mkdtempSync(join(tmpdir(), "jig-memory-"));
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    return {
      read: () => readMemory(root),
      [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
    };
  }
  const MEMINFO = "MemTotal: 32000000 kB\nMemAvailable:    8000000 kB\n";
  const GROUP = "sys/fs/cgroup/system.slice/jig-host.service";

  test("takes the available memory and what is left of the cgroup's limit", () => {
    using host = machine({
      "proc/meminfo": MEMINFO,
      "proc/self/cgroup": "0::/system.slice/jig-host.service\n",
      [`${GROUP}/memory.max`]: `${4 * GIB}\n`,
      [`${GROUP}/memory.current`]: `${3 * GIB}\n`,
      [`${GROUP}/memory.stat`]: `anon 1\ninactive_file ${GIB}\n`,
    });
    expect(host.read()).toEqual({
      freeBytes: 8_000_000 * 1024,
      leftBytes: 2 * GIB,
    });
  });

  test("leaves out a cgroup without a limit, and files it cannot read", () => {
    using unlimited = machine({
      "proc/meminfo": MEMINFO,
      "proc/self/cgroup": "0::/system.slice/jig-host.service\n",
      [`${GROUP}/memory.max`]: "max\n",
      [`${GROUP}/memory.current`]: "1\n",
    });
    expect(unlimited.read()).toEqual({
      freeBytes: 8_000_000 * 1024,
      leftBytes: null,
    });
    using bare = machine({});
    expect(bare.read()).toEqual({ leftBytes: null });
    using garbled = machine({
      "proc/meminfo": MEMINFO,
      "proc/self/cgroup": "0::/system.slice/jig-host.service\n",
      [`${GROUP}/memory.max`]: `${4 * GIB}\n`,
    });
    expect(garbled.read()).toEqual({ freeBytes: 8_000_000 * 1024 });
  });

  test("takes the lower limit of a group above the service's own", () => {
    using host = machine({
      "proc/meminfo": MEMINFO,
      "proc/self/cgroup": "0::/system.slice/jig-host.service\n",
      "sys/fs/cgroup/system.slice/memory.max": `${4 * GIB}\n`,
      "sys/fs/cgroup/system.slice/memory.current": `${GIB}\n`,
      [`${GROUP}/memory.max`]: "max\n",
      [`${GROUP}/memory.current`]: `${GIB / 2}\n`,
    });
    expect(host.read()).toEqual({
      freeBytes: 8_000_000 * 1024,
      leftBytes: 3 * GIB,
    });
  });

  test("keeps the machine's figure where the group has no memory file", () => {
    using host = machine({
      "proc/meminfo": MEMINFO,
      "proc/self/cgroup": "0::/system.slice/jig-host.service\n",
    });
    expect(host.read()).toEqual({
      freeBytes: 8_000_000 * 1024,
      leftBytes: null,
    });
  });
});

describe("the memory settings", () => {
  const base = {
    instance: "hub",
    state: "/tmp/jig-memory-state",
    harness: {
      program: "/bin/true",
      manifestDigest: `sha256:${"0".repeat(64)}`,
      packageDigest: `sha256:${"0".repeat(64)}`,
    },
    repositories: {},
    execution: { model: "claude-sonnet-5-5", procedure: "do-item", minutes: 5 },
    git: "/usr/bin/git",
    gh: "/usr/bin/gh",
  };

  test("are optional, and keep nothing free unless asked", () => {
    expect(parseHostConfig(base).memory).toBeUndefined();
    expect(
      parseHostConfig({ ...base, memory: { perAgentMiB: 4096 } }).memory,
    ).toEqual({ perAgentMiB: 4096, keepFreeMiB: 0 });
  });

  test.each([
    { perAgentMiB: 0 },
    { keepFreeMiB: 1024 },
    { perAgentMiB: 1024, keepFreeMiB: -1 },
    { perAgentMiB: 1024, swap: 1 },
  ])("refuse %p", (memory) => {
    expect(() => parseHostConfig({ ...base, memory })).toThrow();
  });

  test("limit an agent only when the host says so", () => {
    const { agentLimits } = parseHostConfig({
      ...base,
      memory: { perAgentMiB: 4096 },
    });
    expect(agentLimits).toBeUndefined();
    expect(
      parseHostConfig({ ...base, agentLimits: { memoryMiB: 24_576 } })
        .agentLimits,
    ).toEqual({ memoryMiB: 24_576 });
  });

  test("accept a fractional processor cap alongside memory and tasks", () => {
    const agentLimits = { cpuCores: 1.5, memoryMiB: 4096, tasks: 256 };
    expect(parseHostConfig({ ...base, agentLimits }).agentLimits).toEqual(
      agentLimits,
    );
  });

  test.each([0, 0.009, -1, 1025, Infinity, NaN, "2", null])(
    "refuse the processor cap %p",
    (cpuCores) => {
      expect(() =>
        parseHostConfig({ ...base, agentLimits: { cpuCores, tasks: 256 } }),
      ).toThrow(/cpuCores.*number/);
    },
  );

  test.each([{}, { memoryMiB: 0 }, { tasks: 1.5 }, { swap: 1 }])(
    "refuse the agent limits %p",
    (agentLimits) => {
      expect(() => parseHostConfig({ ...base, agentLimits })).toThrow();
    },
  );
});
