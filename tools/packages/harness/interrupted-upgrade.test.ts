// Scope: a signed update killed at every change it makes to the disk, one run
// for each. The record names the previously verified set, byte for byte, until
// the rename that activates the successor, and the verified successor from
// then on; a killed first install leaves nothing in force. What the kill left
// behind never stops the update for good. A few bytes stand in for the
// program, since installing only compares digests.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { digestOf } from "../../../packages/harness/src/digest.ts";
import { readInstalled } from "../../../packages/harness/src/installed.ts";
import { OPERATIONS } from "../../../packages/harness/src/manifest.ts";
import { pluginTreeDigest } from "../../../packages/harness/src/plugin-tree.ts";
import {
  type InstallationRecord,
  recordPath,
} from "../../../packages/harness/src/record.ts";
import { type DrivenUpdate, STEP, TORN } from "./interrupted-upgrade-driver.ts";
import { signedManifest } from "./release.ts";

const PLATFORM = "test-x64";
const DRIVER = join(import.meta.dir, "interrupted-upgrade-driver.ts");

describe.skipIf(
  skipsOnWindows("process-lifecycle", "a kill that cannot be caught"),
)("a signed update killed at each step", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey
    .export({ format: "der", type: "spki" })
    .toString("base64");
  let scratch: string;
  let cwd: string;
  let plugin: string;
  let program: string;
  /** A home that releases 2 and 3 were installed in; every run gets a copy at the same path. */
  let seed: string;
  let home: string;

  const release = (sequence: number): string => {
    const dir = join(scratch, `release-${sequence}`);
    if (existsSync(dir)) return dir;
    mkdirSync(dir);
    const harness = `harness ${sequence}`;
    writeFileSync(join(dir, `jig-${PLATFORM}`), harness);
    const tree = pluginTreeDigest(plugin);
    if (!tree.ok) throw new Error(tree.reason);
    writeFileSync(
      join(dir, "manifest.json"),
      signedManifest(
        {
          sequence,
          protocolVersion: 1,
          harness: {
            version: `0.${sequence}.0`,
            operations: [...OPERATIONS],
            builds: [{ platform: PLATFORM, digest: digestOf(harness) }],
          },
          tools: [
            {
              id: "claude-code",
              pluginVersion: "1.0.0",
              pluginDigest: tree.value,
              requires: ["harness.handshake"],
            },
          ],
        },
        privateKey,
      ),
    );
    return dir;
  };

  const first = (): NonNullable<DrivenUpdate["first"]> => ({
    key,
    tools: [{ id: "claude-code", pluginRoot: plugin, program }],
    programs: { git: program },
    forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
  });

  /** Runs one update of `home` in a process of its own; `steps` are the changes it came to. */
  function drive(sequence: number, edit: Partial<DrivenUpdate> = {}) {
    const update: DrivenUpdate = {
      home: join(home, ".jig"),
      cwd,
      platform: PLATFORM,
      executable: program,
      release: release(sequence),
      ...edit,
    };
    const ran = Bun.spawnSync(
      [process.execPath, "--no-env-file", DRIVER, JSON.stringify(update)],
      {
        cwd,
        env: { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: scratch },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const steps = ran.stdout
      .toString()
      .split("\n")
      .filter((line) => line.startsWith(STEP))
      .map((line) => line.slice(STEP.length));
    return { ran, steps };
  }

  const recordFile = () => recordPath(join(home, ".jig"));
  const harnessDir = () => dirname(recordFile());

  /** The sequence of the set in force when all of it verifies, or why it does not. */
  function inForce(): number | string {
    const { harness } = JSON.parse(
      readFileSync(recordFile(), "utf8"),
    ) as InstallationRecord;
    const installed = readInstalled({
      recordPath: recordFile(),
      caller: { cwd, uid: process.getuid?.() },
      running: { platform: PLATFORM, executable: harness.path },
    });
    return installed.ok ? installed.value.record.sequence : installed.reason;
  }

  const reset = (from?: string): void => {
    rmSync(home, { recursive: true, force: true });
    if (from === undefined) mkdirSync(home, { mode: 0o700 });
    else cpSync(from, home, { recursive: true });
  };

  /** Which change activates the new record: the one rename onto it. */
  const activation = (steps: readonly string[]): number => {
    const onto = steps.flatMap((step, at) =>
      step.startsWith("renameSync") && step.endsWith(` -> ${recordFile()}`)
        ? [at]
        : [],
    );
    expect(onto).toHaveLength(1);
    return onto[0] as number;
  };

  /** Every step, and once more for each write, cut off halfway. */
  const cuts = (steps: readonly string[]) =>
    steps.flatMap((step, killAt) => [
      { step, killAt, torn: false },
      ...(TORN.includes(step.split(" ", 1)[0] ?? "")
        ? [{ step, killAt, torn: true }]
        : []),
    ]);

  /** The next update after a kill: refused by a lock left behind, which says what to do, and complete without it. */
  function expectRecovery(edit: Partial<DrivenUpdate>, where: string): void {
    const lock = join(harnessDir(), "install.lock");
    if (existsSync(lock)) {
      const before = existsSync(recordFile())
        ? readFileSync(recordFile(), "utf8")
        : undefined;
      const { ran } = drive(4, edit);
      expectSpawnExit(ran, 4, `${where}: an update over the lock`);
      expect(ran.stderr.toString(), where).toContain(`remove ${lock}`);
      expect(
        existsSync(recordFile())
          ? readFileSync(recordFile(), "utf8")
          : undefined,
        where,
      ).toBe(before);
      rmSync(lock);
    }
    expectSpawnExit(drive(4, edit).ran, 0, `${where}: the update again`);
    expect(inForce(), where).toBe(4);
    expect(
      readdirSync(harnessDir()).filter((name) => name.startsWith(".staging-")),
      where,
    ).toEqual([]);
  }

  beforeAll(() => {
    scratch = realpathSync.native(
      mkdtempSync(join(tmpdir(), "jig-interrupted-")),
    );
    cwd = join(scratch, "work");
    mkdirSync(cwd);
    plugin = join(scratch, "plugin");
    mkdirSync(plugin);
    writeFileSync(join(plugin, "skill.md"), "a skill");
    program = join(scratch, "program");
    writeFileSync(program, "#!/bin/sh\n");
    chmodSync(program, 0o755);
    home = join(scratch, "home");
    seed = join(scratch, "seed");
    reset();
    expectSpawnExit(drive(2, { first: first() }).ran, 0, "release 2");
    expectSpawnExit(drive(3).ran, 0, "release 3");
    cpSync(home, seed, { recursive: true });
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  test("a successor: the verified set before it stays in force until the record's rename, and the successor holds from then on", () => {
    reset(seed);
    const before = readFileSync(recordFile(), "utf8");
    const { harness } = JSON.parse(before) as InstallationRecord;
    const whole = drive(4);
    expectSpawnExit(whole.ran, 0, "the update nobody interrupts");
    const activates = activation(whole.steps);
    // Copying comes before the activation, removing release 2 after it.
    expect(activates).toBeGreaterThan(5);
    expect(
      whole.steps.slice(activates + 1).some((s) => s.startsWith("rmSync")),
    ).toBe(true);

    for (const { step, killAt, torn } of cuts(whole.steps)) {
      const where = `killed ${torn ? "halfway through" : "before"} step ${killAt}, ${step}`;
      reset(seed);
      const { ran, steps } = drive(4, { killAt, torn });
      expect(ran.signalCode, where).toBe("SIGKILL");
      expect(steps, where).toHaveLength(killAt + 1);
      if (killAt <= activates)
        expect(readFileSync(recordFile(), "utf8"), where).toBe(before);
      expect(inForce(), where).toBe(killAt <= activates ? 3 : 4);
      // A harness that still runs from the earlier set finds its program.
      expect(readFileSync(harness.path, "utf8"), where).toBe("harness 3");
      expectRecovery({}, where);
    }
  }, 180_000);

  test("a first install: nothing is in force until the record's rename, and the release holds from then on", () => {
    reset();
    const whole = drive(4, { first: first() });
    expectSpawnExit(whole.ran, 0, "the install nobody interrupts");
    const activates = activation(whole.steps);
    for (const { step, killAt, torn } of cuts(whole.steps)) {
      const where = `killed ${torn ? "halfway through" : "before"} step ${killAt}, ${step}`;
      reset();
      const { ran } = drive(4, { first: first(), killAt, torn });
      expect(ran.signalCode, where).toBe("SIGKILL");
      expect(existsSync(recordFile()), where).toBe(killAt > activates);
      if (killAt > activates) expect(inForce(), where).toBe(4);
      expectRecovery({ first: first() }, where);
    }
  }, 180_000);
});
