import { expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { byPlatform } from "../../../lib/test-helpers/windows-skip.ts";
import { processRow } from "../../../plugin/shared/liveness.ts";
import {
  hasLinuxStartTick,
  preciseLinuxIdentity,
  preciseLinuxSubtree,
  processTable,
} from "../../../plugin/shared/process-table.ts";
import {
  captureProcessTree,
  forceIdentityTargetsAndWitness,
  signalIdentityTargets,
} from "../../../plugin/shared/process-tree.ts";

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
  if (!complete) {
    const missing = pids.filter(
      (pid) => !captured.some((target) => target.pid === pid),
    );
    const seen = captured.map((target) => target.pid);
    throw new Error(
      existsSync(marker)
        ? `capturedCommand(${marker}) timed out after 20000ms: PID(s) [${missing.join(", ")}] not in captured tree [${seen.join(", ")}]`
        : `capturedCommand(${marker}) timed out after 20000ms: capture file was never created`,
    );
  }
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
    expect(
      targets?.some((target) => target.pid === pid),
      `capturedRunner(${runner}) timed out after 20000ms: PID ${pid} not in runner tree [${(targets ?? []).map((target) => target.pid).join(", ")}]`,
    ).toBe(true);
  return targets ?? [];
}

const PUBLISH_PID_ENV = "JIG_TEST_PUBLISH_PID_FILE";

const PUBLISH_PID_CODE =
  '(()=>{const fs=require("node:fs"),p=process.env.JIG_TEST_PUBLISH_PID_FILE;if(!p)throw new Error("missing JIG_TEST_PUBLISH_PID_FILE");fs.writeFileSync(p+".tmp",String(process.pid));fs.renameSync(p+".tmp",p);})();';

/** Constant PID-publishing snippet paired with the environment binding for `file`. */
export function publishPid(file: string): {
  code: string;
  env: Record<string, string>;
} {
  return { code: PUBLISH_PID_CODE, env: { [PUBLISH_PID_ENV]: file } };
}

function readPositivePid(path: string): number | null {
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8").trim();
  if (!/^[1-9][0-9]*$/.test(text)) return null;
  const pid = Number(text);
  return Number.isSafeInteger(pid) ? pid : null;
}

function describeLaunchResult(genDir: string): string {
  const resultFile = join(genDir, "result.json");
  const logFile = join(genDir, "log");
  let summary = "result.json unreadable";
  try {
    const parsed = JSON.parse(readFileSync(resultFile, "utf8")) as {
      exitCode?: unknown;
      signal?: unknown;
      note?: unknown;
    };
    const parts = [`exitCode=${String(parsed.exitCode)}`];
    if (parsed.signal !== null && parsed.signal !== undefined)
      parts.push(`signal=${String(parsed.signal)}`);
    if (typeof parsed.note === "string" && parsed.note.length > 0)
      parts.push(`note=${JSON.stringify(parsed.note)}`);
    summary = parts.join(", ");
  } catch {
    // Keep fallback summary.
  }
  let output = "";
  try {
    output = readFileSync(logFile, "utf8").trim().slice(-400);
  } catch {
    // Log file may not exist yet.
  }
  return output ? `${summary}, output=${JSON.stringify(output)}` : summary;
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
    const firstLine =
      readFileSync(cmdFile, "utf8").split("\n", 1)[0]?.trim() ?? "";
    if (!/^[1-9][0-9]*$/.test(firstLine)) return null;
    const pid = Number(firstLine);
    return Number.isSafeInteger(pid) ? pid : null;
  };
  const describeFile = (file: string) =>
    existsSync(file)
      ? JSON.stringify(readFileSync(file, "utf8").trim())
      : "missing";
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
  if (existsSync(resultFile)) {
    throw new Error(
      `foreground-wait launch ended early before ${pidFile} and cmd.pid were ready (${describeLaunchResult(genDir)}; cmd.pid=${describeFile(cmdFile)}; ${pidFile}=${describeFile(pidFile)})`,
    );
  }
  if (command === null) {
    throw new Error(
      existsSync(cmdFile)
        ? `cmd.pid (${cmdFile}) held invalid PID ${describeFile(cmdFile)} after ${timeoutMs}ms`
        : `timed out after ${timeoutMs}ms waiting for ${cmdFile}: file was never created`,
    );
  }
  if (pid === null) {
    throw new Error(
      existsSync(pidFile)
        ? `pid file ${pidFile} held invalid PID ${describeFile(pidFile)} after ${timeoutMs}ms`
        : `timed out after ${timeoutMs}ms waiting for ${pidFile}: file was never created`,
    );
  }
  expect(
    pid,
    `pid file ${pidFile} held invalid PID ${pid} (expected > 1)`,
  ).toBeGreaterThan(1);
  return { command, pid };
}

const WINDOWS_OUTAGE_CODE = `${PUBLISH_PID_CODE}setInterval(() => {}, 1000);setTimeout(() => process.exit(0), 30000);`;

export function windowsOutageCommand(marker: string): {
  code: string;
  env: Record<string, string>;
} {
  return { code: WINDOWS_OUTAGE_CODE, env: publishPid(marker).env };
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

const LIVENESS_MODULE = resolve(
  import.meta.dir,
  "../../../plugin/shared/liveness.ts",
);
const PROCESS_TABLE_MODULE = resolve(
  import.meta.dir,
  "../../../plugin/shared/process-table.ts",
);

export const isSafeChildPid = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 1;

function readRecordedPidTarget(
  dir: string,
  name: "runner.pid" | "cmd.pid",
): { pid: number; start: string } | null {
  const file = join(dir, name);
  if (!existsSync(file)) return null;
  const [pidText = "", lineStart = ""] = readFileSync(file, "utf8")
    .trim()
    .split("\n");
  if (!/^[1-9][0-9]*$/.test(pidText.trim())) return null;
  const pid = Number(pidText.trim());
  if (!isSafeChildPid(pid)) return null;
  let start = lineStart.trim();
  if (start === "" && name === "runner.pid") {
    const idFile = join(dir, "runner.identity.json");
    if (existsSync(idFile)) {
      try {
        const parsed = JSON.parse(readFileSync(idFile, "utf8")) as {
          pid?: unknown;
          start?: unknown;
        };
        if (parsed.pid === pid && typeof parsed.start === "string")
          start = parsed.start.trim();
      } catch {
        // Unreadable identity never authorizes signalling.
      }
    }
  }
  return start !== "" ? { pid, start } : null;
}

/** Signal a recorded runner/cmd tree only when pid is safe (>1) and root start matches. */
export async function signalVerifiedRecordedTree(
  dir: string,
  name: "runner.pid" | "cmd.pid",
  witness = false,
): Promise<void> {
  const recorded = readRecordedPidTarget(dir, name);
  if (recorded === null) return;
  const table = async (timeoutSec?: number) => {
    const rows = await processTable(timeoutSec);
    if (rows === null) return null;
    return hasLinuxStartTick(recorded.start)
      ? preciseLinuxSubtree(rows, [recorded.pid])
      : rows;
  };
  const targets = await captureProcessTree(recorded.pid, table);
  if (targets === null) return;
  const root = targets.find((row) => row.pid === recorded.pid);
  if (root === undefined || root.start !== recorded.start) return;
  const safeTargets = targets.filter(
    (row) => isSafeChildPid(row.pid) && row.start !== "",
  );
  if (safeTargets.length === 0) return;
  if (witness) await forceIdentityTargetsAndWitness(safeTargets, { table });
  else await signalIdentityTargets(safeTargets, "SIGKILL", { table });
}

function readVerifiedStart(pid: number): string | null {
  if (!isSafeChildPid(pid)) return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const row = processRow(pid);
    if (row === null || row === "absent" || row.stat.startsWith("Z"))
      return null;
    const start = preciseLinuxIdentity(row).start;
    if (start !== "") return start;
  }
  return null;
}

/** Env + command script for a re-parented child that atomically records pid and start time. */
export function reparentedPipeFixture(cwd: string, busy: string) {
  const bgPidFile = join(cwd, "bg.pid");
  const bgIdentityFile = join(cwd, "bg.identity.json");
  const childScript = [
    'const fs = require("node:fs");',
    "const { processRow } = await import(process.env.BG_LIVENESS_MODULE);",
    "const { preciseLinuxIdentity } = await import(process.env.BG_PROCESS_TABLE_MODULE);",
    "const row = processRow(process.pid);",
    'const start = row && row !== "absent" ? preciseLinuxIdentity(row).start : "";',
    "const f = process.env.BG_IDENTITY_FILE;",
    'fs.writeFileSync(f + ".tmp", JSON.stringify({ pid: process.pid, start }));',
    'fs.renameSync(f + ".tmp", f);',
    busy,
  ].join(" ");
  const parentScript = [
    'const fs = require("node:fs");',
    'const child = Bun.spawn([process.execPath, "-e", process.env.BG_CHILD_SCRIPT], { stdout: "inherit", stderr: "inherit" });',
    "const p = process.env.BG_PID_FILE;",
    'fs.writeFileSync(p + ".tmp", String(child.pid));',
    'fs.renameSync(p + ".tmp", p);',
    "child.unref();",
    "process.exit(0);",
  ].join(" ");
  return {
    bgPidFile,
    bgIdentityFile,
    parentScript,
    env: {
      BG_PID_FILE: bgPidFile,
      BG_IDENTITY_FILE: bgIdentityFile,
      BG_LIVENESS_MODULE: LIVENESS_MODULE,
      BG_PROCESS_TABLE_MODULE: PROCESS_TABLE_MODULE,
      BG_CHILD_SCRIPT: childScript,
    },
  };
}

/** Kill the recorded identity file's process only when pid > 1 and live start matches. */
export async function killVerifiedIdentityFile(
  bgPidFile: string,
  bgIdentityFile: string,
): Promise<void> {
  const waitUntil = Date.now() + 1_000;
  while (
    !existsSync(bgIdentityFile) &&
    existsSync(bgPidFile) &&
    Date.now() < waitUntil
  )
    await sleepMs(20);
  if (!existsSync(bgIdentityFile)) return;
  let parsed: { pid?: unknown; start?: unknown };
  try {
    parsed = JSON.parse(readFileSync(bgIdentityFile, "utf8")) as {
      pid?: unknown;
      start?: unknown;
    };
  } catch {
    return;
  }
  if (
    !isSafeChildPid(parsed.pid) ||
    typeof parsed.start !== "string" ||
    parsed.start === ""
  )
    return;
  if (readVerifiedStart(parsed.pid) !== parsed.start) return;
  try {
    process.kill(parsed.pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw error;
  }
  const goneBy = Date.now() + 2_000;
  while (Date.now() < goneBy && readVerifiedStart(parsed.pid) === parsed.start)
    await sleepMs(10);
}
