import { expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { byPlatform } from "../../../lib/test-helpers/windows-skip.ts";
import { captureProcessTree } from "../../../plugin/shared/process-tree.ts";

const sleepMs = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Poll an observable fixture boundary instead of assuming process scheduling. */
export async function awaitObserved(
  description: string,
  observed: () => boolean | Promise<boolean>,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let seen = await observed();
  while (!seen && Date.now() < deadline) {
    await sleepMs(20);
    seen = await observed();
  }
  expect(seen, description).toBe(true);
}

export async function capturedCommand(marker: string, pids: number[]) {
  const deadline = Date.now() + 20_000;
  let complete = false;
  let captured: { pid: number; start: string }[] = [];
  while (!complete && Date.now() < deadline) {
    try {
      const capture = JSON.parse(readFileSync(marker, "utf8")) as {
        targets: { pid: number; start: string }[];
      };
      captured = capture.targets;
      complete = pids.every((pid) =>
        capture.targets.some((target) => target.pid === pid),
      );
    } catch {
      // The tracker has not published a complete acknowledgment yet.
    }
    if (!complete) await sleepMs(20);
  }
  expect(complete).toBe(true);
  return captured;
}

export async function capturedRunner(
  runner: number,
  pids: number[],
  observed?: (targets: { pid: number; start: string }[]) => void,
) {
  const deadline = Date.now() + 20_000;
  let targets = await captureProcessTree(runner);
  if (targets !== null) observed?.(targets);
  while (
    !pids.every((pid) => targets?.some((target) => target.pid === pid)) &&
    Date.now() < deadline
  ) {
    await sleepMs(20);
    targets = await captureProcessTree(runner);
    if (targets !== null) observed?.(targets);
  }
  for (const pid of pids)
    expect(targets?.some((target) => target.pid === pid)).toBe(true);
  return targets ?? [];
}

/** Snippet that writes `process.pid` to a sibling temp file and renames it into `file`. */
export function publishPid(file: string): string {
  return `(()=>{const fs=require("node:fs"),p=${JSON.stringify(file)};fs.writeFileSync(p+".tmp",String(process.pid));fs.renameSync(p+".tmp",p);})();`;
}

function readPositivePid(path: string): number | null {
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8").trim();
  return /^[1-9][0-9]*$/.test(text) ? Number(text) : null;
}

/** Wait until both `cmd.pid` in `genDir` and `pidFile` hold positive PIDs, or `result.json` ends the launch. */
export async function waitForCommandAndPid(
  genDir: string,
  pidFile: string,
  timeoutMs = 20_000,
): Promise<{ command: number; pid: number }> {
  const cmdFile = join(genDir, "cmd.pid");
  const resultFile = join(genDir, "result.json");
  const readCmd = () => {
    if (!existsSync(cmdFile)) return null;
    const pid = Number.parseInt(readFileSync(cmdFile, "utf8"), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  };
  const ready = Date.now() + timeoutMs;
  let pid: number | null = null;
  while (Date.now() < ready) {
    pid = readPositivePid(pidFile);
    if (pid !== null && readCmd() !== null) break;
    if (existsSync(resultFile)) break;
    await sleepMs(20);
  }
  if (pid === null) pid = readPositivePid(pidFile);
  const command = readCmd();
  expect(command).not.toBeNull();
  expect(existsSync(pidFile)).toBe(true);
  expect(pid).not.toBeNull();
  return { command: command as number, pid: pid as number };
}

export function windowsOutageCommand(marker: string): string {
  return `
    const fs = require("node:fs");
    const pidFile = ${JSON.stringify(marker)};
    fs.writeFileSync(pidFile + ".tmp", String(process.pid));
    fs.renameSync(pidFile + ".tmp", pidFile);
    setInterval(() => {}, 1000);
    setTimeout(() => process.exit(0), 30000);
  `;
}

/** A Windows table that binds the runner, then fails until a snapshot is supplied. */
export function installWindowsOutageFixture(cwd: string) {
  const shim = join(cwd, "shim");
  mkdirSync(shim);
  const snapshotFile = join(cwd, "native-snapshot.json");
  const runnerFile = join(cwd, "runner-own.pid");
  const marker = join(cwd, "owned.pid");
  const deadlineGate = join(cwd, "start-deadline");
  writeFakeProgram(
    join(shim, "powershell.exe"),
    `#!/usr/bin/env bun
const fs = require("node:fs");
if (!fs.existsSync(${JSON.stringify(marker)})) {
  const pid = Number(fs.readFileSync(${JSON.stringify(runnerFile)}, "utf8"));
  process.stdout.write(JSON.stringify([{
    ProcessId: pid, ParentProcessId: 0,
    CreationDate: "2026-10-19T00:00:00.0000000Z", CommandLine: "runner",
  }]));
} else {
  const snapshot = ${JSON.stringify(snapshotFile)};
  if (!fs.existsSync(snapshot)) process.exit(1);
  process.stdout.write(fs.readFileSync(snapshot));
}
`,
  );
  return { shim, snapshotFile, runnerFile, marker, deadlineGate };
}

/** Process-enumerator fixture with observable failure and recovery boundaries. */
export function installSnapshotFailureFixture(cwd: string) {
  const shim = join(cwd, "shim");
  mkdirSync(shim);
  const flag = join(cwd, "psbroken");
  const broken = join(cwd, "snapshot-broken");
  const restored = join(cwd, "snapshot-restored");
  const nativeFailure = join(cwd, "snapshot-native-failure");
  const nativeFailed = join(cwd, "snapshot-native-failed");
  const deadlineGate = join(cwd, "start-deadline");
  const captured = join(cwd, "capture.json");
  const native = byPlatform(
    "Windows reads CIM through PowerShell; POSIX reads ps",
    { windows: "powershell.exe", posix: "ps" },
  );
  const actual = Bun.which(native);
  expect(actual).not.toBeNull();
  writeFakeProgram(
    join(shim, native),
    `#!/usr/bin/env bun
const fs = require("node:fs");
if (fs.existsSync(${JSON.stringify(flag)})) {
  fs.writeFileSync(${JSON.stringify(broken)}, "");
  process.exit(1);
}
const recovering = fs.existsSync(${JSON.stringify(broken)});
const result = Bun.spawnSync([${JSON.stringify(actual)}, ...process.argv.slice(2)], {
  stdout: "inherit", stderr: "inherit",
});
if (fs.existsSync(${JSON.stringify(nativeFailure)})) {
  fs.writeFileSync(${JSON.stringify(nativeFailed)}, "");
  process.exit(1);
}
if (recovering && result.exitCode === 0)
  fs.writeFileSync(${JSON.stringify(restored)}, "");
process.exit(result.exitCode ?? 1);
`,
  );
  return {
    broken,
    captured,
    deadlineGate,
    flag,
    nativeFailure,
    nativeFailed,
    restored,
    path: `${shim}${delimiter}${process.env.PATH}`,
  };
}
