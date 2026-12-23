import {
  accessSync,
  constants,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { onlyUnrelatedMountWarnings } from "../packages/harness/src/shared/lsof-mounts.ts";
import { errnoCode } from "../plugin/shared/errors.ts";
import {
  hasLinuxStartTick,
  processStartMs,
  type ProcessRow,
} from "../plugin/shared/process-table.ts";

const MACOS_LSOF = "/usr/sbin/lsof";

class OutputHolderError extends Error {}

/** Verify the platform probe before a runner can leave pipes open. */
export function checkOutputHolderProbe(): void {
  if (process.platform === "linux") {
    accessSync("/proc/self/fd", constants.R_OK | constants.X_OK);
  } else {
    accessSync(MACOS_LSOF, constants.X_OK);
  }
}

/** Processes and descriptors can disappear during the scan. Other users' descriptors may be private. */
function readProc<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    switch (errnoCode(error)) {
      case "ENOENT":
      case "ESRCH":
      case "EACCES":
      case "EPERM":
        return undefined;
      default:
        throw error;
    }
  }
}

/** Match the named pipes by resolved path, device and inode. */
function procOutputHolders(
  paths: readonly string[],
  timeout: number,
): number[] {
  const deadline = performance.now() + timeout;
  const pipes = new Map(
    paths.map((path) => [
      realpathSync.native(path),
      statSync(path, { bigint: true }),
    ]),
  );
  const holders: number[] = [];
  const checkDeadline = () => {
    if (performance.now() >= deadline)
      throw new OutputHolderError(
        "timed out enumerating output pipe holders in /proc",
      );
  };
  const isPipeDescriptor = (descriptor: string): boolean => {
    checkDeadline();
    const target = readProc(() => readlinkSync(descriptor));
    const pipe = target === undefined ? undefined : pipes.get(target);
    // Stat only candidate pipes so unrelated descriptors on remote mounts
    // cannot stall the scan or produce diagnostics about those mounts.
    if (pipe === undefined) return false;
    const file = readProc(() => statSync(descriptor, { bigint: true }));
    return file?.dev === pipe.dev && file.ino === pipe.ino;
  };
  for (const entry of readdirSync("/proc")) {
    checkDeadline();
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    const directory = `/proc/${entry}/fd`;
    const fds = readProc(() => readdirSync(directory)) ?? [];
    if (fds.some((fd) => isPipeDescriptor(`${directory}/${fd}`)))
      holders.push(Number(entry));
  }
  return holders;
}

/** Look up holders of these named pipes. macOS ships lsof with the OS. */
export function outputHolders(
  paths: readonly string[],
  timeout: number,
): number[] {
  if (process.platform === "linux") return procOutputHolders(paths, timeout);
  const names = paths.flatMap((path) => [path, realpathSync.native(path)]);
  const result = Bun.spawnSync(
    [
      MACOS_LSOF,
      "-nP",
      "-t",
      "+w",
      "-a",
      "-p",
      `^${process.pid}`,
      "--",
      ...paths,
    ],
    {
      env: { ...process.env, LC_ALL: "C" },
      stdout: "pipe",
      stderr: "pipe",
      timeout,
      killSignal: "SIGKILL",
    },
  );
  return parseLsofHolders(
    names,
    result.stdout.toString(),
    result.stderr.toString(),
    result.exitCode,
    result.signalCode,
  );
}

export function parseLsofHolders(
  names: readonly string[],
  stdout: string,
  stderr: string,
  exitCode: number | null,
  signalCode?: number | NodeJS.Signals,
): number[] {
  const out = stdout.trim();
  // lsof returns 1 when either named pipe has no holder, even if the other does.
  if (
    !onlyUnrelatedMountWarnings(stderr, names) ||
    signalCode !== undefined ||
    (exitCode !== 0 && exitCode !== 1) ||
    (out !== "" && !/^\d+(?:\s+\d+)*$/.test(out))
  )
    throw new OutputHolderError(
      `could not enumerate output pipe holders: ${signalCode ?? (stderr.trim() || exitCode)}`,
    );
  return out ? out.split(/\s+/).map(Number) : [];
}

/** Bind each holder to the same creation identity on both sides of the lookup. */
export function boundOutputHolders(
  before: readonly ProcessRow[],
  pids: readonly number[],
  after: readonly ProcessRow[],
  snapshotStartedAt: number,
  platform = process.platform,
): ProcessRow[] {
  const held = new Set(pids);
  const starts = new Map(before.map((row) => [row.pid, row.start]));
  // ps on macOS reports seconds. Wait for the next snapshot second before
  // trusting a newly started PID, since reuse within its own second could
  // otherwise leave both snapshots with the same timestamp.
  const snapshotSecond = Math.floor(snapshotStartedAt / 1000) * 1000;
  return after.filter(
    (row) =>
      held.has(row.pid) &&
      !row.stat.startsWith("Z") &&
      starts.get(row.pid) === row.start &&
      (platform === "linux"
        ? hasLinuxStartTick(row.start)
        : processStartMs(row.start, "UTC") < snapshotSecond),
  );
}
