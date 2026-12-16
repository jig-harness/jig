/**
 * The confinement's arguments: what each launch asks of systemd and
 * bubblewrap, without starting either. What the arguments achieve is
 * confinement.test.ts's.
 */
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_LIMITS,
  DESCRIPTORS,
  sandboxArguments,
  scopeCommand,
} from "./sandbox.ts";

const MIB = 1024 * 1024;
const STAGE = "/staged/4f1c";
const sandbox = sandboxArguments({
  limits: DEFAULT_LIMITS,
  mounts: [
    { source: `${STAGE}/runtime/bun`, target: "/runtime/bun" },
    { source: `${STAGE}/procedure`, target: "/procedure" },
    { source: `${STAGE}/case`, target: "/case" },
  ],
  masks: [{ source: `${STAGE}/empty`, target: "/proc/keys" }],
});
const command = scopeCommand({
  programs: {
    systemdRun: "/usr/bin/systemd-run",
    systemctl: "/usr/bin/systemctl",
    bubblewrap: "/usr/bin/bwrap",
    env: "/usr/bin/env",
    prlimit: "/usr/bin/prlimit",
  },
  unit: "example.scope",
  limits: DEFAULT_LIMITS,
  lifetimeMs: 12_500.4,
  program: "lib/check.ts",
});

/** Whether `wanted` follow each other in `args`. */
const inOrder = (args: readonly string[], ...wanted: string[]) =>
  args.some((_, at) => wanted.every((value, i) => args[at + i] === value));
const position = (...wanted: string[]) =>
  sandbox.findIndex((_, at) =>
    wanted.every((value, i) => sandbox[at + i] === value),
  );

test("the limits are the pilot's defaults", () => {
  expect(DEFAULT_LIMITS).toEqual({
    memoryBytes: 512 * MIB,
    processes: 64,
    cpuPercent: 100,
    scratchBytes: 64 * MIB,
    outputBytes: 64 * 1024,
    diagnosticBytes: 16 * 1024,
  });
});

describe("the scope", () => {
  test("bounds memory, swap, processes, processor and lifetime, and ends with a signal nothing ignores", () => {
    const properties = command.filter(
      (_, at) => command[at - 1] === "--property",
    );
    expect(properties).toEqual([
      "MemoryMax=536870912",
      "MemorySwapMax=0",
      "OOMPolicy=kill",
      "TasksMax=64",
      "CPUQuota=100%",
      "RuntimeMaxSec=12501ms",
      "KillSignal=SIGKILL",
      "SendSIGKILL=yes",
      "TimeoutStopSec=1s",
    ]);
    expect(command.slice(0, 6)).toEqual([
      "/usr/bin/systemd-run",
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      "--unit=example.scope",
    ]);
  });

  test("starts bubblewrap without core dumps, with an empty environment and its arguments out of sight", () => {
    expect(command.slice(command.indexOf("--"))).toEqual([
      "--",
      "/usr/bin/prlimit",
      "--core=1:1",
      "--nofile=1024:1024",
      "/usr/bin/env",
      "-i",
      "/usr/bin/bwrap",
      "--args",
      "3",
      "--",
      "/runtime/bun",
      "--no-env-file",
      "--no-install",
      "/procedure/lib/check.ts",
    ]);
    expect(command.join(" ")).not.toContain(STAGE);
  });
});

describe("the sandbox", () => {
  test("requires every namespace and shares none", () => {
    for (const option of [
      "--unshare-all",
      "--unshare-user",
      "--unshare-cgroup",
      "--disable-userns",
      "--die-with-parent",
      "--new-session",
      "--clearenv",
    ])
      expect(sandbox).toContain(option);
    expect(inOrder(sandbox, "--cap-drop", "ALL")).toBe(true);
    expect(inOrder(sandbox, "--hostname", "confined-check")).toBe(true);
    expect(sandbox.filter((arg) => /^--(share|cap-add)/.test(arg))).toEqual([]);
  });

  test("reads the filter, the gate and the status file from the descriptors a launch hands it", () => {
    expect(inOrder(sandbox, "--seccomp", String(DESCRIPTORS.filter))).toBe(
      true,
    );
    expect(inOrder(sandbox, "--block-fd", String(DESCRIPTORS.gate))).toBe(true);
    expect(
      inOrder(sandbox, "--json-status-fd", String(DESCRIPTORS.status)),
    ).toBe(true);
    expect(Object.values(DESCRIPTORS)).toEqual([3, 4, 5, 6]);
  });

  test("mounts staged copies read-only and nothing else of the host", () => {
    const binds = sandbox.filter((arg) =>
      /bind|overlay|file|symlink/.test(arg),
    );
    expect(new Set(binds)).toEqual(new Set(["--ro-bind"]));
    const sources = sandbox.filter((_, at) => sandbox[at - 1] === "--ro-bind");
    expect(sources.length).toBe(4);
    for (const source of sources) expect(source).toStartWith(`${STAGE}/`);
  });

  test("leaves one writable directory of a bounded size, and makes the root read-only last", () => {
    expect(
      inOrder(sandbox, "--size", String(64 * MIB), "--tmpfs", "/scratch"),
    ).toBe(true);
    expect(inOrder(sandbox, "--size", String(MIB), "--tmpfs", "/")).toBe(true);
    expect(sandbox.filter((arg) => arg === "--tmpfs").length).toBe(2);
    expect(inOrder(sandbox, "--dev", "/dev", "--remount-ro", "/dev")).toBe(
      true,
    );
    expect(sandbox.slice(-2)).toEqual(["--remount-ro", "/"]);
  });

  test("lays the masks over /proc after it is mounted", () => {
    expect(position("--proc", "/proc")).toBeGreaterThan(0);
    expect(
      position("--ro-bind", `${STAGE}/empty`, "/proc/keys"),
    ).toBeGreaterThan(position("--proc", "/proc"));
  });
});
