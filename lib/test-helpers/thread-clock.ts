// Short, synchronous performance checks need CPU accounting finer than the
// scheduler ticks reported by process.threadCpuUsage().
import { fail } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dlopen, ptr } from "bun:ffi";

/** Each reading is work charged to this thread, in nanoseconds or CPU cycles.
 * Compare readings from the same clock, so the unit cancels out. */
export function openThreadClock() {
  try {
    return loadThreadClock();
  } catch (cause) {
    fail(
      `This test needs a high-resolution thread CPU clock. ${String(cause)}`,
    );
  }
}

let linuxLibraryPath: string | undefined;

function linuxLibrary(): string {
  if (linuxLibraryPath !== undefined) return linuxLibraryPath;
  // glibc maps libc, while musl maps its combined loader and C library.
  const mappings = readFileSync("/proc/self/maps", "utf8");
  const path = mappings.match(
    /\s(\/[^\n]*\/(?:libc(?:-[\d.]+)?\.so(?:\.\d+)*|ld-musl-[^/\s]+\.so\.1))$/m,
  )?.[1];
  if (path === undefined) fail("Could not find the loaded Linux C library.");
  linuxLibraryPath = path;
  return path;
}

function loadThreadClock() {
  if (process.platform === "win32") {
    const library = dlopen("kernel32.dll", {
      GetCurrentThread: { args: [], returns: "i64" },
      QueryThreadCycleTime: { args: ["i64", "ptr"], returns: "i32" },
    });
    const thread = library.symbols.GetCurrentThread();
    const cycles = new BigUint64Array(1);
    return {
      read() {
        if (!library.symbols.QueryThreadCycleTime(thread, ptr(cycles)))
          fail("Could not read the current thread's CPU cycles");
        return Number(cycles[0]);
      },
      [Symbol.dispose]: () => library.close(),
    };
  }
  const darwin = process.platform === "darwin";
  if (!darwin && process.platform !== "linux")
    fail(`No thread CPU clock for ${process.platform}.`);
  const library = dlopen(
    darwin ? "/usr/lib/libSystem.B.dylib" : linuxLibrary(),
    {
      clock_gettime: { args: ["i32", "ptr"], returns: "i32" },
    },
  );
  const threadCpuClock = darwin ? 16 : 3; // CLOCK_THREAD_CPUTIME_ID
  const time = new BigInt64Array(2); // struct timespec
  return {
    read() {
      if (library.symbols.clock_gettime(threadCpuClock, ptr(time)) !== 0)
        fail("Could not read the current thread's CPU time");
      return Number(time[0]) * 1_000_000_000 + Number(time[1]);
    },
    [Symbol.dispose]: () => library.close(),
  };
}
