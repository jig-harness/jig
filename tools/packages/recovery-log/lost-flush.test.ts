// A write error at a flush of the recovery log or the database, and then a power cut during the
// next start. Either that Hub starts with every acknowledged change, or it
// refuses and names a step that works.
import { Database } from "bun:sqlite";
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
import type { Cut, Cuts, Outcome } from "./lost-flush-hub.ts";

const program = join(import.meta.dirname, "lost-flush-process.ts");

// The broken disk of these tests finds the name of an open file in /proc.
const onLinux = test.concurrent.skipIf(process.platform !== "linux");

/** Which file's flush fails, and whether the log has a synchronous copy. */
type Setup = readonly [copied: boolean, broken: "log" | "copy" | "hub"];
type CutsCommand =
  | "cuts"
  | "cuts-lagging"
  | "cuts-of-rebuild"
  | "cuts-of-new-copy";
type Command =
  | CutsCommand
  | "killed"
  | "cuts-after-kill"
  | "cuts-of-restore"
  | "start"
  | "remake-copy"
  | "start-refused"
  | "restore"
  | "rebuild-and-restore";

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
  command: CutsCommand = "cuts",
) {
  const directory = mkdtempSync(join(tmpdir(), "jig-lost-flush-"));
  try {
    const all = await run<Cuts>(command, directory, setup);
    const cuts = all.cuts.filter(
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

onLinux(
  "a write error in the synchronous copy and a power cut while rebuild-log folds it lose nothing",
  async () => {
    const setup = [true, "copy"] as const;
    const directory = mkdtempSync(join(tmpdir(), "jig-lost-flush-"));
    try {
      const all = await run<Cuts>("cuts-of-rebuild", directory, setup);
      // The copy is folded once the new log is in its place.
      const cuts = all.cuts.filter(
        (cut) => !cut.neverWrittenAgain && "log.sqlite" in cut.files,
      );
      expect(cuts.length).toBeGreaterThan(5);
      const outcomes: (string | number)[] = [];
      for (const cut of cuts) {
        putBack(directory, cut);
        outcomes.push(summary(await run("restore", directory, setup), cut));
      }
      expect(outcomes).toEqual(outcomes.map(() => 0));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
  120_000,
);

onLinux(
  "a write error in the log, a new synchronous copy and a power cut before the next start lose nothing",
  async () => {
    const setup = [true, "log"] as const;
    const directory = mkdtempSync(join(tmpdir(), "jig-lost-flush-"));
    try {
      const all = await run<Cuts>("cuts-of-new-copy", directory, setup);
      const cuts = all.cuts.filter(
        (cut) =>
          !cut.neverWrittenAgain &&
          "copy.sqlite" in cut.files &&
          cut.noted.includes("copy.sqlite"),
      );
      expect(cuts.length).toBeGreaterThan(0);
      const outcomes: (string | number)[] = [];
      for (const cut of cuts) {
        putBack(directory, cut);
        outcomes.push(summary(await run("start", directory, setup), cut));
      }
      expect(outcomes).toEqual(outcomes.map(() => 0));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

const database = [false, "hub"] as const;

/** What `integrity_check` says of the database that a cut left. */
function integrity({ files }: Cut): unknown {
  const directory = mkdtempSync(join(tmpdir(), "jig-lost-flush-check-"));
  try {
    for (const name of ["hub.sqlite", "hub.sqlite-wal"])
      writeFileSync(
        join(directory, name),
        Buffer.from(files[name] ?? "", "base64"),
      );
    using db = new Database(join(directory, "hub.sqlite"));
    using check = db.prepare("PRAGMA integrity_check(1)");
    return check.values()[0]?.[0];
  } catch (error) {
    return `${error}`;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

for (const [name, command, next] of [
  ["the stop of that Hub or its next start", "cuts", "start"],
  ["the next start after a kill", "cuts-after-kill", "start"],
  ["a restore after a kill", "cuts-of-restore", "restore"],
] as const)
  onLinux(
    `a write error in the database's log and a power cut in ${name} leave a whole database`,
    async () => {
      const directory = mkdtempSync(join(tmpdir(), "jig-lost-flush-"));
      try {
        if (command !== "cuts") await run("killed", directory, database);
        const { cuts, foldedLost } = await run<Cuts>(
          command,
          directory,
          database,
        );
        const partly = cuts.filter((cut) => cut.folding);
        expect(partly.length).toBeGreaterThan(5);
        const damaged = cuts.map(integrity).filter((found) => found !== "ok");
        expect({ damaged, foldedLost }).toEqual({
          damaged: [],
          foldedLost: false,
        });
        const outcomes: (string | number)[] = [];
        // Each start takes a process. The cuts inside a fold differ by a page.
        for (const cut of cuts) {
          if (cut.folding && partly.indexOf(cut) % 6 !== 0) continue;
          putBack(directory, cut);
          outcomes.push(summary(await run(next, directory, database), cut));
        }
        expect(outcomes).toEqual(outcomes.map(() => 0));
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    120_000,
  );

onLinux(
  "a start whose disk still refuses the database's log changes nothing in the database",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "jig-lost-flush-"));
    try {
      await run("killed", directory, database);
      const main = () => readFileSync(join(directory, "hub.sqlite"));
      const before = main();
      const refused = await run<Outcome>("start-refused", directory, database);
      expect(refused).toMatchObject({ refused: "recovery-unavailable" });
      expect("message" in refused && refused.message).toContain(
        '"code":"storage-error"',
      );
      expect(main().equals(before)).toBe(true);
      const after = await run<Outcome>("start", directory, database);
      expect(after).toEqual({
        started: { "front:first": 1, "front:second": 1 },
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
  60_000,
);
