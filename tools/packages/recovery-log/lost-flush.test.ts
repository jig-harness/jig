// A write error at a flush of the recovery log, and then a power cut during the
// next start. Either that Hub starts with every acknowledged change, or it
// refuses and names a step that works.
import { expect, test } from "bun:test";
import {
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { noteChanged } from "../../../packages/hub/src/recovery-log/sqlite-place.ts";
import type { Cut, Outcome } from "./lost-flush-hub.ts";

const program = join(import.meta.dirname, "lost-flush-process.ts");

// The broken disk of these tests finds the name of an open file in /proc.
const onLinux = test.concurrent.skipIf(process.platform !== "linux");

/** Which file's flush fails, and whether the log has a synchronous copy. */
type Setup = readonly [copied: boolean, broken: "log" | "copy"];
type Cuts = "cuts" | "cuts-lagging";
type Command = Cuts | "start" | "rebuild-and-restore" | "remake-copy";

/** SQLite shares its state in a process, so every start has one of its own. */
async function run<T>(
  command: Command,
  directory: string,
  setup: Setup,
): Promise<T> {
  const [copied, broken] = setup;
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
  expectSpawnExit({ exitCode, stdout, stderr }, 0, command);
  const file = command.startsWith("cuts") ? "cuts.json" : "outcome.json";
  return JSON.parse(readFileSync(join(directory, file), "utf8"));
}

/** Put the files back as the cut left them. The main files stay the same files,
 * as they do on a disk that lost its power. */
function putBack(directory: string, { files, noted }: Cut) {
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
const summary = (outcome: Outcome, { acknowledged }: Cut) =>
  "refused" in outcome
    ? outcome.refused
    : Object.entries(acknowledged).filter(
        ([viewer, revision]) => (outcome.started[viewer] ?? 0) < revision,
      ).length;

/** The power cuts during the start after the write error, one after another. */
async function forEachCut(
  setup: Setup,
  neverWrittenAgain: boolean,
  check: (cut: Cut, outcome: Outcome, directory: string) => unknown,
  command: Cuts = "cuts",
) {
  const directory = mkdtempSync(join(tmpdir(), "jig-lost-flush-"));
  try {
    const all = await run<Cut[]>(command, directory, setup);
    const cuts = all.filter(
      (cut) => cut.neverWrittenAgain === neverWrittenAgain,
    );
    expect(cuts.length).toBeGreaterThan(5);
    for (const cut of cuts) {
      putBack(directory, cut);
      await check(cut, await run("start", directory, setup), directory);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

for (const [name, setup, command] of [
  ["the log without a copy", [false, "log"], "cuts"],
  ["the log beside a synchronous copy", [true, "log"], "cuts"],
  ["the synchronous copy", [true, "copy"], "cuts"],
  ["a copy that then lags behind", [true, "copy"], "cuts-lagging"],
] as const)
  onLinux(
    `a write error in ${name} and a power cut in the next start lose nothing`,
    async () => {
      const outcomes: (string | number)[] = [];
      await forEachCut(
        setup,
        false,
        (cut, outcome) => outcomes.push(summary(outcome, cut)),
        command,
      );
      expect(outcomes).toEqual(outcomes.map(() => 0));
    },
    120_000,
  );

onLinux(
  "a log that lost its end and has no copy never starts with a change missing",
  async () => {
    const refusals = new Set<string | number>();
    await forEachCut([false, "log"], true, (cut, outcome) => {
      refusals.add(summary(outcome, cut));
      if ("refused" in outcome)
        expect(outcome.message).toMatch(/set up a new Hub|put back a backup/);
    });
    refusals.delete(0);
    expect(refusals).toContain("log-older");
    for (const refusal of refusals) expect(refusal).toBeString();
  },
  120_000,
);

onLinux(
  "a log that lost its end refuses beside its copy, and rebuild-log brings back every change",
  async () => {
    const setup = [true, "log"] as const;
    const rebuilt = new Set<string>();
    await forEachCut(setup, true, async (cut, outcome, directory) => {
      if (!("refused" in outcome)) {
        expect(summary(outcome, cut)).toBe(0);
        return;
      }
      expect(outcome.message).toContain("main.js rebuild-log");
      if (rebuilt.has(outcome.refused)) return;
      rebuilt.add(outcome.refused);
      // The next cut needs the very file that the rebuilding moves away.
      const log = join(directory, "log.sqlite");
      const { ino } = statSync(log);
      linkSync(log, join(directory, "kept"));
      const after = await run<Outcome>("rebuild-and-restore", directory, setup);
      expect(summary(after, cut)).toBe(0);
      renameSync(join(directory, "kept"), log);
      expect(statSync(log).ino).toBe(ino);
    });
    expect([...rebuilt].sort()).toEqual(["log-behind-copy", "log-invalid"]);
  },
  120_000,
);

onLinux(
  "a copy that a power cut damaged refuses beside its whole log, and the step it names brings back every change",
  async () => {
    const setup = [true, "copy"] as const;
    let damaged = 0;
    await forEachCut(
      setup,
      true,
      async (cut, outcome, directory) => {
        if (!("refused" in outcome)) {
          expect(summary(outcome, cut)).toBe(0);
          return;
        }
        damaged += 1;
        const copy = join(directory, "copy.sqlite");
        expect(outcome.refused).toBe("log-invalid");
        expect(outcome.message).toStartWith(`log-invalid: ${copy}: `);
        expect(outcome.message).toContain("main.js provision");
        expect(outcome.message).not.toContain("rebuild-log");
        // The next cut needs the very file that is moved away.
        linkSync(copy, join(directory, "kept"));
        const after = await run<Outcome>("remake-copy", directory, setup);
        expect(summary(after, cut)).toBe(0);
        renameSync(join(directory, "kept"), copy);
      },
      "cuts-lagging",
    );
    expect(damaged).toBeGreaterThan(0);
  },
  120_000,
);
