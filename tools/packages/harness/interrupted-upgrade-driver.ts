// Scope: one signed update that the interruption suite kills: the installation
// `jig upgrade` makes, run in a process that counts every change it makes to
// the disk and kills itself, as a power cut or `kill -9` would, right before
// change number `killAt`, or halfway through the bytes of it when it writes
// some. It reports each change on standard output as it comes to it.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { decodeJson, isRecord } from "../../../plugin/shared/guards.ts";
import type { TrustedKey } from "../../../packages/harness/src/manifest.ts";
import type { InstallRequest } from "../../../packages/harness/src/install-args.ts";

export interface DrivenUpdate {
  readonly home: string;
  readonly cwd: string;
  readonly platform: string;
  readonly executable: string;
  readonly release: string;
  /** The first install's request; an update takes its own from the record. */
  readonly first?: Omit<InstallRequest, "release" | "key"> & {
    readonly key: TrustedKey["text"];
  };
  /** The change to be killed at, from 0; none runs to the end. */
  readonly killAt?: number;
  /** Whether half of a write's bytes reach the disk before the kill. */
  readonly torn?: boolean;
}

/** The calls that can be cut off halfway through their bytes. */
export const TORN: readonly string[] = ["writeFileSync", "writeSync"];

/** What starts each reported change on standard output. */
export const STEP = "step ";

type Call = (...args: unknown[]) => unknown;

function die(): never {
  process.kill(process.pid, "SIGKILL");
  // The signal ends this process; nothing after it may run.
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

/** Puts down half of the bytes a write call was asked to write. */
function writeHalf(name: string, real: Call, args: unknown[]): void {
  const [target, data, ...rest] = args;
  const bytes = Buffer.from(data as Uint8Array);
  if (name !== "writeSync") {
    real(target, bytes.subarray(0, bytes.length >> 1), ...rest);
    return;
  }
  const [offset, length] = rest;
  const from = typeof offset === "number" ? offset : 0;
  const size = typeof length === "number" ? length : bytes.length - from;
  real(target, bytes, from, size >> 1);
}

/** Every synchronous call that changes the disk, whether or not an install makes it today. */
const CHANGES = [
  "appendFileSync",
  "chmodSync",
  "chownSync",
  "copyFileSync",
  "cpSync",
  "fchmodSync",
  "fsyncSync",
  "ftruncateSync",
  "linkSync",
  "mkdirSync",
  "mkdtempSync",
  "openSync",
  "renameSync",
  "rmdirSync",
  "rmSync",
  "symlinkSync",
  "truncateSync",
  "unlinkSync",
  "utimesSync",
  "writeFileSync",
  "writeSync",
  "writevSync",
] as const;

/** Whether an `openSync` call can create or empty a file. */
const opensToWrite = (flags: unknown): boolean =>
  typeof flags === "string"
    ? /[wa+]/.test(flags)
    : typeof flags === "number" &&
      (flags & (fs.constants.O_CREAT | fs.constants.O_TRUNC)) !== 0;

/** Makes every synchronous change to the disk a counted step. */
function countChanges(update: DrivenUpdate): void {
  const report = fs.writeSync;
  const table = fs as unknown as Record<string, Call>;
  let step = 0;
  let isInside = false;
  for (const name of CHANGES) {
    const real = table[name] as Call;
    table[name] = (...args) => {
      // One call that Node builds from others is one step.
      if (isInside || (name === "openSync" && !opensToWrite(args[1])))
        return real(...args);
      const target = typeof args[0] === "string" ? args[0] : "";
      const onto = name === "renameSync" ? ` -> ${String(args[1])}` : "";
      report(1, `${STEP}${name} ${target}${onto}\n`);
      if (step++ === update.killAt) {
        if (update.torn && TORN.includes(name)) writeHalf(name, real, args);
        die();
      }
      isInside = true;
      try {
        return real(...args);
      } finally {
        isInside = false;
      }
    };
  }
  syncBuiltinESMExports();
}

async function main(update: DrivenUpdate): Promise<number> {
  const { publishInstallation } = await import(
    "../../../packages/harness/src/machine-files.ts"
  );
  const { upgradeRequest } = await import(
    "../../../packages/harness/src/upgrade-args.ts"
  );
  const { readRecord } = await import(
    "../../../packages/harness/src/installed.ts"
  );
  const { recordPath } = await import(
    "../../../packages/harness/src/record.ts"
  );
  const { home, cwd, platform, executable, release, first } = update;
  const caller = { cwd, uid: process.getuid?.() };
  let request: InstallRequest;
  if (first === undefined) {
    const record = readRecord(recordPath(home), caller);
    if (!record.ok) {
      process.stderr.write(`${record.code}: ${record.reason}\n`);
      return 4;
    }
    request = upgradeRequest(record.value, { release, tools: [] });
  } else {
    request = { ...first, release, key: { text: first.key } };
  }
  countChanges(update);
  const outcome = await publishInstallation(request, {
    home,
    caller,
    running: { platform, executable },
  });
  if (outcome.ok) return 0;
  process.stderr.write(`${outcome.code}: ${outcome.reason}\n`);
  return 4;
}

const isUpdate = (value: unknown): value is DrivenUpdate =>
  isRecord(value) &&
  ["home", "cwd", "platform", "executable", "release"].every(
    (name) => typeof value[name] === "string",
  ) &&
  (value.killAt === undefined || Number.isSafeInteger(value.killAt)) &&
  (value.torn === undefined || typeof value.torn === "boolean") &&
  (value.first === undefined ||
    (isRecord(value.first) && typeof value.first.key === "string"));

if (import.meta.main)
  process.exitCode = await main(
    decodeJson(process.argv[2] ?? "", isUpdate, "the update to drive"),
  );
