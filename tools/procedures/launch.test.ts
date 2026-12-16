/**
 * A check does not outlive the process that started it, however that process
 * ends, nor its own time when nobody is left to keep it.
 */
import { describe, expect } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { sha256 } from "./canonical.ts";
import { findHost } from "./host.ts";
import { launchConfined, type Profile } from "./launch.ts";
import { DEFAULT_LIMITS } from "./sandbox.ts";
import { occupied, scopeIn } from "./scope.ts";
import { syscallFilter } from "./seccomp.ts";
import { checkOf, confinementSuite, TIMEOUT } from "./test-confinement.ts";
import { scratch } from "./test-repo.ts";

const { confinedTest } = await confinementSuite("a check's end");

/** A check that never ends by itself and ignores a polite request to. */
const STUBBORN = 'process.on("SIGTERM", () => {}); await Bun.sleep(600_000);';

/** Verifies the host, starts that check and waits for it. */
const CALLER = `
  import { verifyConfinement } from ${JSON.stringify(join(import.meta.dir, "confinement.ts"))};
  import { checkOf } from ${JSON.stringify(join(import.meta.dir, "test-confinement.ts"))};
  const verified = await verifyConfinement();
  if (!verified.ok) throw new Error(verified.failure.reason);
  console.log("verified");
  const check = checkOf(${JSON.stringify(STUBBORN)}, { timeoutMs: 300_000 });
  const run = await verified.value.runner.run(check);
  console.log(JSON.stringify(run));`;

const DEADLINE_MS = 60_000;

/** Ask `look` until it answers something. */
async function until<T>(what: string, look: () => T | null): Promise<T> {
  const deadline = performance.now() + DEADLINE_MS;
  for (;;) {
    const seen = look();
    if (seen !== null) return seen;
    if (performance.now() > deadline) throw new Error(`no ${what} in time`);
    await Bun.sleep(5);
  }
}

const read = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

/** The control group of the check that process `caller` runs, once the check's program has started in it. */
function runningGroup(caller: number): string | null {
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
    if (!read(`/proc/${pid}/status`).includes(`\nPPid:\t${caller}\n`)) continue;
    const listing = read(`/proc/${pid}/cgroup`);
    const unit = /\/(jig-check-[^/\n]+\.scope)\n/.exec(listing)?.[1];
    const group = unit === undefined ? null : scopeIn(listing, unit);
    if (group === null) continue;
    const members = read(join(group, "cgroup.procs")).trim().split("\n");
    if (
      members.some((member) =>
        read(`/proc/${member}/cmdline`).startsWith("/runtime/bun\0"),
      )
    )
      return group;
  }
  return null;
}

/** A process in the middle of a check, with a temporary directory of its own. */
async function midCheck() {
  const temporary = scratch("caller");
  const caller = Bun.spawn([process.execPath, "-e", CALLER], {
    env: {
      HOME: homedir(),
      TMPDIR: temporary,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = caller.stdout.getReader();
  const first = await output.read();
  expect(new TextDecoder().decode(first.value)).toBe("verified\n");
  const group = await until("running check", () => runningGroup(caller.pid));
  expect(occupied(group)).toBe(true);
  return {
    caller,
    group,
    temporary,
    /** End the caller with `signal`, and expect `status` of it. */
    async end(signal: "SIGTERM" | "SIGKILL", status: number) {
      caller.kill(signal);
      await caller.exited;
      expectSpawnExit(
        {
          exitCode: caller.signalCode === null ? caller.exitCode : 137,
          stdout: null,
          stderr: await new Response(caller.stderr).text(),
        },
        status,
      );
      await until("end of the check", () => (occupied(group) ? null : true));
    },
  };
}

describe("a check ends with the process that started it", () => {
  confinedTest(
    "when that process is asked to stop, and its staged files are removed",
    async () => {
      const { end, temporary } = await midCheck();
      expect(readdirSync(temporary)).toHaveLength(1);
      await end("SIGTERM", 143);
      expect(readdirSync(temporary)).toEqual([]);
    },
    TIMEOUT,
  );

  confinedTest(
    "when that process is killed and can do nothing about it",
    async () => {
      const { end } = await midCheck();
      await end("SIGKILL", 137);
    },
    TIMEOUT,
  );
});

/** This host with the default limits, as an examination measures it. */
function profile(): Profile {
  const host = findHost();
  if (!host.ok) throw new Error(host.failure.reason);
  const filter = syscallFilter(host.value.architecture);
  if (!filter.ok) throw new Error(filter.failure.reason);
  const runtime = host.value.runtime.map((file) => ({
    ...file,
    sha256: sha256(readFileSync(file.source)),
  }));
  return {
    host: host.value,
    limits: DEFAULT_LIMITS,
    filter: filter.value,
    runtime,
  };
}

confinedTest(
  "the service manager kills a check by itself once its scope's time is up",
  async () => {
    const started = performance.now();
    const run = await launchConfined(
      profile(),
      checkOf(STUBBORN, { timeoutMs: 300_000 }),
      {
        seam: {
          command: (command) =>
            command.map((arg) =>
              arg.startsWith("RuntimeMaxSec=") ? "RuntimeMaxSec=1s" : arg,
            ),
        },
      },
    );
    expect(performance.now() - started).toBeLessThan(45_000);
    if (!run.ok) throw new Error(run.failure.reason);
    const { end, status, group } = run.value;
    // Its first signal is the last: the check would ignore a polite one.
    expect({ end, status }).toEqual({ end: "exited", status: 128 + 9 });
    expect(occupied(group)).toBe(false);
  },
  TIMEOUT,
);
