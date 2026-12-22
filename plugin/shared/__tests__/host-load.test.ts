import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  memAvailable,
  readHostLoad,
  roomForOneMore,
  type AdmissionPolicy,
  type HostLoad,
} from "../host-load.ts";

const GIB = 1024 ** 3;
const policy: AdmissionPolicy = {
  targetUtilization: 0.85,
  runCost: 4,
  minAvailableBytes: 8 * GIB,
};
const host = (over: Partial<HostLoad> = {}): HostLoad => ({
  load1: 10,
  cores: 32,
  availableBytes: 64 * GIB,
  ...over,
});

test("the first run is admitted under any load and any memory", () => {
  expect(
    roomForOneMore(
      host({ load1: 500, availableBytes: 0 }),
      { count: 0, freshCosts: [] },
      policy,
    ).admit,
  ).toBe(true);
});

test("one more run fits while the predicted load plus its cost is at most the cores times the target", () => {
  // 32 × 0.85 = 27.2; 10 + 4 + 4 = 18, and 18 + 4 = 22 fits.
  expect(
    roomForOneMore(host(), { count: 3, freshCosts: [4, 4] }, policy),
  ).toMatchObject({
    admit: true,
  });
  // 10 + 4 × 4 fresh = 26, and 26 + 4 = 30 does not.
  expect(
    roomForOneMore(host(), { count: 4, freshCosts: [4, 4, 4, 4] }, policy),
  ).toMatchObject({
    admit: false,
    binds: "load",
    reason: expect.stringContaining("predicted load 26.0 + 4"),
  });
});

test("a load exactly at the limit and memory exactly at the floor are admitted", () => {
  // 4 cores × 1 = 4, and 1 + 3 = 4.
  const at = { count: 1, freshCosts: [] };
  const exact = { ...policy, targetUtilization: 1, runCost: 3 };
  const edge = { load1: 1, cores: 4, availableBytes: 8 * GIB };
  expect(roomForOneMore(host(edge), at, exact).admit).toBe(true);
  expect(
    roomForOneMore(host({ ...edge, load1: 1.01 }), at, exact),
  ).toMatchObject({ admit: false, binds: "load" });
  expect(
    roomForOneMore(host({ ...edge, availableBytes: 8 * GIB - 1 }), at, exact),
  ).toMatchObject({ admit: false, binds: "memory" });
});

test("mixed-cost runs sum each fresh holder's own cost rather than multiplying by the caller's cost", () => {
  // Idle 4-core host (limit 3.4): a fresh full run (4) blocks a one-file caller (0.25).
  expect(
    roomForOneMore(
      host({ load1: 0, cores: 4 }),
      { count: 1, freshCosts: [4] },
      { ...policy, runCost: 0.25 },
    ),
  ).toMatchObject({
    admit: false,
    binds: "load",
    reason: expect.stringContaining("predicted load 4.0 + 0.25"),
  });
  // Idle 8-core host (limit 6.8): two fresh small holders (0.25 each) leave room for a full caller (4).
  expect(
    roomForOneMore(
      host({ load1: 0, cores: 8 }),
      { count: 2, freshCosts: [0.25, 0.25] },
      policy,
    ),
  ).toMatchObject({
    admit: true,
    reason: expect.stringContaining("predicted load 0.5 + 4 fits under 6.8"),
  });
});

test("fresh holders without a recorded cost fall back conservatively to at least the default and caller costs", () => {
  // Discounted caller (0.25) treats an older holder as at least DEFAULT_RUN_COST (4).
  expect(
    roomForOneMore(
      host({ load1: 0, cores: 4 }),
      { count: 1, freshCosts: [null] },
      { ...policy, runCost: 0.25 },
    ),
  ).toMatchObject({
    admit: false,
    binds: "load",
    reason: expect.stringContaining("predicted load 4.0 + 0.25"),
  });
  // Heavy caller (8) treats an older holder as 8 rather than undercounting at 4.
  expect(
    roomForOneMore(
      host({ load1: 0, cores: 16 }),
      { count: 1, freshCosts: [null] },
      { ...policy, runCost: 8 },
    ),
  ).toMatchObject({
    admit: false,
    binds: "load",
    reason: expect.stringContaining("predicted load 8.0 + 8"),
  });
  // Mixed recorded + older holders sum the known cost and the fallback.
  expect(
    roomForOneMore(
      host({ load1: 0, cores: 8 }),
      { count: 2, freshCosts: [0.25, null] },
      { ...policy, runCost: 0.25 },
    ),
  ).toMatchObject({
    admit: true,
    reason: expect.stringContaining("predicted load 4.3 + 0.25 fits under 6.8"),
  });
  // Invalid (non-positive or non-finite) fresh costs also take the conservative fallback.
  for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(
      roomForOneMore(
        host({ load1: 0, cores: 4 }),
        { count: 1, freshCosts: [invalid] },
        { ...policy, runCost: 0.25 },
      ),
    ).toMatchObject({
      admit: false,
      binds: "load",
      reason: expect.stringContaining("predicted load 4.0 + 0.25"),
    });
  }
});

test("runs started long ago count only through the measured load", () => {
  expect(
    roomForOneMore(host({ load1: 22 }), { count: 6, freshCosts: [] }, policy)
      .admit,
  ).toBe(true);
  expect(
    roomForOneMore(host({ load1: 24 }), { count: 6, freshCosts: [] }, policy)
      .admit,
  ).toBe(false);
});

test("memory below the floor refuses one more run", () => {
  expect(
    roomForOneMore(
      host({ availableBytes: 7 * GIB }),
      { count: 1, freshCosts: [] },
      policy,
    ),
  ).toMatchObject({ admit: false, binds: "memory" });
});

test("with no load average, memory alone decides", () => {
  expect(
    roomForOneMore(
      host({ load1: null }),
      { count: 9, freshCosts: Array(9).fill(4) },
      policy,
    ).admit,
  ).toBe(true);
  expect(
    roomForOneMore(
      host({ load1: null, availableBytes: GIB }),
      { count: 1, freshCosts: [] },
      policy,
    ).admit,
  ).toBe(false);
});

test("Linux reads MemAvailable; Windows reports no load average; macOS no memory", () => {
  expect(memAvailable("MemTotal:  1000 kB\nMemAvailable:    2048 kB\n")).toBe(
    2048 * 1024,
  );
  expect(memAvailable("MemTotal: 1000 kB\n")).toBeNull();
  const dir = mkdtempSync(join(tmpdir(), "jig-host-load-"));
  try {
    const meminfo = join(dir, "meminfo");
    writeFileSync(meminfo, "MemAvailable: 4096 kB\n");
    expect(readHostLoad("linux", meminfo).availableBytes).toBe(4096 * 1024);
    const windows = readHostLoad("win32", meminfo);
    expect(windows.load1).toBeNull();
    expect(windows.cores).toBeGreaterThanOrEqual(1);
    expect(readHostLoad("darwin", meminfo).availableBytes).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
