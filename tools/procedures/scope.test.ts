/**
 * The scope's control group, read and ended through files: here a directory
 * that looks like one. The kernel's own is confinement.test.ts's.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LIMITS } from "./sandbox.ts";
import { endScope, limitGap, occupied, scopeIn } from "./scope.ts";

const scratch = mkdtempSync(join(tmpdir(), "scope-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Windows has neither the paths nor the permission bits these files have. */
const elsewhere = process.platform === "win32";

const HELD = {
  "memory.max": "536870912\n",
  "memory.swap.max": "0\n",
  "memory.oom.group": "1\n",
  "pids.max": "64\n",
  "cpu.max": "100000 100000\n",
  "cgroup.events": "populated 1\nfrozen 0\n",
  "cgroup.kill": "",
};

/** A directory with a scope's files, `changed` over the ones that hold every limit; `null` leaves one out. */
function group(changed: Record<string, string | null> = {}): string {
  const directory = mkdtempSync(join(scratch, "group-"));
  for (const [name, text] of Object.entries({ ...HELD, ...changed }))
    if (text !== null) writeFileSync(join(directory, name), text);
  // The kernel lets this one be written and not read.
  if (changed["cgroup.kill"] !== null)
    chmodSync(join(directory, "cgroup.kill"), 0o200);
  return directory;
}

describe.skipIf(elsewhere)("the limits the kernel holds", () => {
  test("are the ones asked for", () => {
    expect(limitGap(group(), DEFAULT_LIMITS)).toBeNull();
  });

  test("a share of two processors is read as its quota over its period", () => {
    const limits = { ...DEFAULT_LIMITS, cpuPercent: 150 };
    expect(limitGap(group({ "cpu.max": "75000 50000\n" }), limits)).toBeNull();
    expect(limitGap(group(), limits)).toContain("cpu.max");
  });

  test("memory is held in whole pages, never above what was asked", () => {
    const limits = { ...DEFAULT_LIMITS, memoryBytes: 536_870_912 + 100 };
    expect(limitGap(group(), limits)).toBeNull();
    const below = { ...DEFAULT_LIMITS, memoryBytes: 536_870_911 };
    expect(limitGap(group(), below)).toContain("memory.max");
  });

  test.each([
    ["memory.max", "max\n"],
    ["memory.max", "1073741824\n"],
    ["memory.swap.max", "max\n"],
    ["memory.oom.group", "0\n"],
    ["pids.max", "max\n"],
    ["pids.max", "65\n"],
    ["cpu.max", "max 100000\n"],
    ["cpu.max", "200000 100000\n"],
    ["cpu.max", "\n"],
  ])("%s at %p is a gap", (name, text) => {
    expect(limitGap(group({ [name]: text }), DEFAULT_LIMITS)).toContain(name);
  });

  test.each([
    ["memory.max", "memory"],
    ["memory.swap.max", "memory"],
    ["memory.oom.group", "memory"],
    ["pids.max", "pids"],
    ["cpu.max", "cpu"],
  ])("without %s the %s controller is named as missing", (name, controller) => {
    const gap = limitGap(group({ [name]: null }), DEFAULT_LIMITS);
    expect(gap).toContain(name);
    expect(gap).toContain(`the ${controller} controller`);
  });
});

describe.skipIf(elsewhere)("a process's scope", () => {
  test("is the unified group named by the unit, and nothing else", () => {
    const listing = "0::/user.slice/user@1.service/app.slice/one.scope\n";
    expect(scopeIn(listing, "one.scope")).toBe(
      "/sys/fs/cgroup/user.slice/user@1.service/app.slice/one.scope",
    );
    expect(scopeIn(listing, "two.scope")).toBeNull();
    expect(scopeIn(listing, "ne.scope")).toBeNull();
    expect(scopeIn("1:name=systemd:/a/one.scope\n", "one.scope")).toBeNull();
    expect(scopeIn("", "one.scope")).toBeNull();
  });
});

describe.skipIf(elsewhere)("ending a scope", () => {
  test("kills the whole group at once and waits until it is empty", async () => {
    const directory = group();
    let asked = 0;
    const ended = endScope(directory, {
      deadlineMs: 5_000,
      killUnit: () => {
        throw new Error("the kernel was not asked first");
      },
      onWait: () => {
        asked++;
        if (asked === 3)
          writeFileSync(
            join(directory, "cgroup.events"),
            "populated 0\nfrozen 0\n",
          );
      },
    });
    expect(await ended).toBe(true);
    expect(asked).toBe(3);
    chmodSync(join(directory, "cgroup.kill"), 0o600);
    expect(readFileSync(join(directory, "cgroup.kill"), "utf8")).toBe("1");
  });

  test("a group that is gone has ended", async () => {
    const gone = join(scratch, "gone");
    expect(occupied(gone)).toBe(false);
    expect(await endScope(gone, { deadlineMs: 50 })).toBe(true);
  });

  test("a group that stays occupied is not confirmed ended", async () => {
    expect(await endScope(group(), { deadlineMs: 50 })).toBe(false);
  });

  test("a group whose state cannot be read counts as occupied", async () => {
    const unreadable = group({ "cgroup.events": "frozen 0\n" });
    expect(occupied(unreadable)).toBe(true);
    expect(await endScope(unreadable, { deadlineMs: 50 })).toBe(false);
  });

  test("an older kernel's group is ended through the service manager", async () => {
    const directory = group({ "cgroup.kill": null });
    let called = 0;
    const ended = await endScope(directory, {
      deadlineMs: 5_000,
      killUnit: () => {
        called++;
        writeFileSync(join(directory, "cgroup.events"), "populated 0\n");
      },
    });
    expect(ended).toBe(true);
    expect(called).toBe(1);
  });
});
