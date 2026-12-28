// Shared process runner and cut replay helpers for the lost-flush test files.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { noteChanged } from "../../../packages/hub/src/recovery-log/sqlite-place.ts";
import type { Cut, Cuts, Outcome } from "./lost-flush-hub.ts";

const processProgram = join(import.meta.dirname, "lost-flush-process.ts");
const startEntrypoint = join(import.meta.dirname, "lost-flush-start.ts");

// The broken disk of these tests finds the name of an open file in /proc.
export const onLinux = test.concurrent.skipIf(process.platform !== "linux");

/** Which file's flush fails, and whether the log has a synchronous copy. */
type Setup = readonly [copied: boolean, broken: "log" | "copy" | "hub"];
type CutsCommand =
  | "cuts"
  | "cuts-lagging"
  | "cuts-of-rebuild"
  | "cuts-of-new-copy";
type StartCommand = "start" | "remake-copy" | "restore" | "rebuild-and-restore";
type Command =
  | CutsCommand
  | StartCommand
  | "killed"
  | "cuts-after-kill"
  | "cuts-of-restore"
  | "start-refused";

const START_COMMANDS = new Set<Command>([
  "start",
  "remake-copy",
  "restore",
  "rebuild-and-restore",
]);

let compiledStartDir: string | undefined;
let compiledStartPath: string | undefined;

/** Compile the non-patched recovery-start entrypoint to minified Bun bytecode
 * once per test file. Every start still runs in its own OS process; only
 * TypeScript parsing and Hub module resolution are hoisted out of the per-cut
 * loop. */
export function useLostFlushRunner(): void {
  if (process.platform !== "linux") return;
  beforeAll(async () => {
    compiledStartDir = mkdtempSync(join(tmpdir(), "jig-lost-flush-bin-"));
    const built = await Bun.build({
      entrypoints: [startEntrypoint],
      outdir: compiledStartDir,
      target: "bun",
      format: "cjs",
      bytecode: true,
      minify: true,
    });
    const output = built.outputs[0];
    expect(
      built.success,
      `failed to build lost-flush-start.ts: ${built.logs.map((l) => l.message).join("; ")}`,
    ).toBe(true);
    expect(
      output !== undefined && existsSync(output.path),
      `compiled lost-flush-start.ts file is missing: ${output?.path ?? "Bun.build produced no output"}`,
    ).toBe(true);
    if (output !== undefined) compiledStartPath = output.path;
  });

  afterAll(() => {
    compiledStartPath = undefined;
    if (compiledStartDir !== undefined) {
      rmSync(compiledStartDir, { recursive: true, force: true });
      compiledStartDir = undefined;
    }
  });
}

function requireCompiledStartPath(command: Command): string {
  expect(
    compiledStartPath,
    `compiled lost-flush-start.ts file is missing for '${command}' (call useLostFlushRunner() first)`,
  ).toBeDefined();
  return compiledStartPath ?? "";
}

/** SQLite shares its state in a process, so every start has one of its own. */
export async function run<T>(
  command: Command,
  directory: string,
  setup: Setup,
): Promise<T> {
  const [copied, broken] = setup;
  const program = START_COMMANDS.has(command)
    ? requireCompiledStartPath(command)
    : processProgram;
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      program,
      command,
      directory,
      copied ? "copy" : "alone",
      broken,
    ],
    { stdout: "pipe", stderr: "pipe", timeout: 60_000 },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (command === "killed") {
    expect(child.signalCode, stderr).toBe("SIGKILL");
    return undefined as T;
  }
  expectSpawnExit({ exitCode, stdout, stderr }, 0, command);
  const file = command.startsWith("cuts") ? "cuts.json" : "outcome.json";
  return JSON.parse(readFileSync(join(directory, file), "utf8"));
}

/** Put the files back as the cut left them. The main files stay the same files,
 * as they do on a disk that lost its power. */
export function putBack(directory: string, { files, noted }: Cut) {
  for (const name of readdirSync(directory))
    if (/^(hub|log|copy)\.sqlite-/.test(name))
      rmSync(join(directory, name), { recursive: true });
  for (const [name, bytes] of Object.entries(files)) {
    const path = join(directory, name);
    if (name.endsWith(".sqlite")) truncateSync(path);
    writeFileSync(path, Buffer.from(bytes, "base64"), {
      mode: 0o600,
      flag: name.endsWith(".sqlite") ? "r+" : "w",
    });
  }
  for (const name of noted) noteChanged(join(directory, name));
}

/** The refusal, or how many acknowledged changes the started Hub misses. */
export const summary = (outcome: Outcome, { acknowledged }: Cut) =>
  "refused" in outcome
    ? outcome.refused
    : Object.entries(acknowledged).filter(
        ([viewer, revision]) => (outcome.started[viewer] ?? 0) < revision,
      ).length;

async function replayCuts(
  setup: Setup,
  cutsCommand: CutsCommand,
  replayCommand: StartCommand,
  filter: (cut: Cut) => boolean,
  minCuts: number,
  check: (cut: Cut, outcome: Outcome, directory: string) => unknown,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "jig-lost-flush-"));
  try {
    const all = await run<Cuts>(cutsCommand, directory, setup);
    const cuts = all.cuts.filter(filter);
    expect(cuts.length).toBeGreaterThan(minCuts);
    for (const cut of cuts) {
      putBack(directory, cut);
      await check(cut, await run(replayCommand, directory, setup), directory);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The power cuts during the start after the write error, one after another. */
export function forEachCut(
  setup: Setup,
  neverWrittenAgain: boolean,
  check: (cut: Cut, outcome: Outcome, directory: string) => unknown,
  command: CutsCommand = "cuts",
): Promise<void> {
  return replayCuts(
    setup,
    command,
    "start",
    (cut) => cut.neverWrittenAgain === neverWrittenAgain,
    5,
    check,
  );
}

/** Replay every non-terminal cut from `command` and require zero lost changes. */
export async function expectAllCutsLoseNothing(
  setup: Setup,
  command: CutsCommand = "cuts",
): Promise<void> {
  const outcomes: (string | number)[] = [];
  await forEachCut(
    setup,
    false,
    (cut, outcome) => outcomes.push(summary(outcome, cut)),
    command,
  );
  expect(outcomes).toEqual(outcomes.map(() => 0));
}

/** Replay a filtered subset of cuts from `cutsCommand` with `replayCommand`. */
export async function expectFilteredCutsLoseNothing(
  setup: Setup,
  cutsCommand: CutsCommand,
  replayCommand: StartCommand,
  filter: (cut: Cut) => boolean,
  minCuts: number,
): Promise<void> {
  const outcomes: (string | number)[] = [];
  await replayCuts(
    setup,
    cutsCommand,
    replayCommand,
    filter,
    minCuts,
    (cut, o) => outcomes.push(summary(o, cut)),
  );
  expect(outcomes).toEqual(outcomes.map(() => 0));
}
