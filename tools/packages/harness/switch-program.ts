// Scope: what stands in for a release's compiled `jig` in the tests of a
// switch: the real command line, run from this checkout. The stand-in is a
// small script, so that a release costs nothing to build and each one is a
// program of its own. The file `rig.json` moves its clock, and can have it kill
// itself, as a power cut or `kill -9` would, right before one of the changes it
// makes to the disk, or halfway through the bytes of it.
//
//   bun tools/packages/harness/switch-program.ts <rig.json> <program> <argument…>
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

/** One way to end a command early. */
export interface Cut {
  /** The command that is cut off, such as `upgrade`. */
  readonly command: string;
  /** The change it does not come to, from 0. */
  readonly at: number;
  /** `torn`: half of the bytes are written first. `full`: the disk refuses it and every later one. */
  readonly how: "before" | "torn" | "full";
}

/** What a test tells every stand-in program. */
export interface Rig {
  /** Where each change of a counted command is written down, one line each. */
  readonly steps: string;
  /** The command whose changes are written down. */
  readonly count?: string;
  readonly cut?: Cut;
  /** The time, or the real one. */
  readonly nowMs?: number;
  /** How far the clock is set each time it was read. */
  readonly jumpMs?: number;
  /** A server on this machine that stands for every other: `https://host/path` is asked of it as `/host/path`. */
  readonly web?: string;
}

/** The text of a stand-in program. It is Bun itself when it is asked to be, as a compiled program is. */
export const standIn = (name: string, rig: string): string =>
  `#!/bin/sh
# ${name}
[ -z "$BUN_BE_BUN" ] || exec '${process.execPath}' "$@"
export BUN_RUNTIME_TRANSPILER_CACHE_PATH='${rig}.cache'
exec '${process.execPath}' --no-env-file --no-install '${import.meta.path}' '${rig}' "$0" "$@"
`;

/** The calls that can be cut off halfway through their bytes. */
export const TORN: readonly string[] = ["writeFileSync", "writeSync"];

type Call = (...args: unknown[]) => unknown;
const table = fs as unknown as Record<string, Call>;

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

const noSpace = (): Error =>
  Object.assign(new Error("ENOSPC: no space left on device"), {
    code: "ENOSPC",
  });

/** Ends this process before the change, or halfway through it, or refuses it as a full disk does. */
function interrupt(
  how: Cut["how"],
  name: string,
  real: Call,
  args: unknown[],
): void {
  if (how === "full") {
    if (["rmSync", "fsyncSync", "chmodSync"].includes(name)) return;
    throw noSpace();
  }
  if (how === "torn" && TORN.includes(name)) writeHalf(name, real, args);
  die();
}

/** What is said to a person, and what is only read, is no change to the disk. */
const isChange = (name: string, args: readonly unknown[]): boolean =>
  name === "openSync"
    ? opensToWrite(args[1])
    : !(name.startsWith("write") && [1, 2].includes(Number(args[0])));

/** Makes every synchronous change to the disk a counted step. */
function countChanges({ steps, cut }: Rig): void {
  const append = fs.appendFileSync;
  let step = 0;
  let isInside = false;
  for (const name of CHANGES) {
    const real = table[name] as Call;
    table[name] = (...args) => {
      // One call that Node builds from others is one step.
      if (isInside || !isChange(name, args)) return real(...args);
      isInside = true;
      try {
        const target = typeof args[0] === "string" ? args[0] : "";
        const onto = name === "renameSync" ? ` -> ${String(args[1])}` : "";
        append(steps, `${name} ${target}${onto}\n`);
        const at = step++;
        if (cut !== undefined && at >= cut.at)
          interrupt(cut.how, name, real, args);
        return real(...args);
      } finally {
        isInside = false;
      }
    };
  }
}

/**
 * Sends every request to the server of the test. Anything but TLS is refused, as
 * no release is read without it. `isWhole`: an answer is handed on in one piece,
 * since each piece is written by itself and a counted step must not depend on
 * how many of them the network made.
 */
function ask(web: string, isWhole: boolean): void {
  const real = globalThis.fetch;
  const asked = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.protocol, "https:", `asked ${url.href}`);
    const answer = await real(`${web}/${url.host}${url.pathname}`, init);
    return isWhole ? new Response(await answer.arrayBuffer(), answer) : answer;
  };
  globalThis.fetch = Object.assign(asked, real);
}

/** Where Linux says which program runs. */
const RUNNING = "/proc/self/exe";

/** Makes this process the program at `program`, to everything that looks. */
function becomeProgram(program: string): void {
  process.execPath = program;
  for (const name of ["openSync", "lstatSync", "statSync", "realpathSync"]) {
    const real = table[name] as Call;
    const other: Call = (path, ...rest) =>
      real(path === RUNNING ? program : path, ...rest);
    table[name] = Object.assign(other, real);
  }
}

const rigIn = (path: string): Rig => JSON.parse(fs.readFileSync(path, "utf8"));

if (import.meta.main) {
  const [rigFile = "", program = "", ...args] = process.argv.slice(2);
  const rig = rigIn(rigFile);
  const { nowMs, jumpMs = 0, web } = rig;
  let readings = 0;
  if (web !== undefined)
    ask(web, rig.count !== undefined || rig.cut !== undefined);
  if (nowMs !== undefined)
    Object.assign(Temporal.Now, {
      instant: () =>
        Temporal.Instant.fromEpochMilliseconds(nowMs + jumpMs * readings++),
    });
  // `jig` refuses a variable that changes its runtime. This one only keeps what
  // Bun made of the sources.
  delete process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH;
  becomeProgram(program);
  if (args[0] === (rig.cut?.command ?? rig.count)) countChanges(rig);
  syncBuiltinESMExports();
  process.argv = [process.argv[0] ?? "", program, ...args];
  await import("../../../packages/harness/src/main.ts");
}
