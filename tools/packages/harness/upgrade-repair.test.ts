// Scope: who repairs an upgrade that was killed right after the switch, and
// what they decide: the deadline by the clock, two repairs at the same moment,
// a live change that is waited for, a record from a later release, and a disk
// that is full. Also a damaged release in force that may not return.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { switchInstallationTool } from "../../../packages/harness/src/clients/state.ts";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { DEADLINE_MS } from "../../../packages/harness/src/switch/pending.ts";
import {
  activation,
  expectNothingUnused,
  expectWhole,
  interruptedMachines,
  REPAIRS,
  startDispatcher,
  UPGRADE,
  upgrade,
} from "./interrupted-fixture.ts";
import { holdElsewhere, type SwitchMachine } from "./switch-fixture.ts";
import type { Cut } from "./switch-program.ts";
import {
  keyChange,
  makeKeys,
  trustMachine,
  withdrawal,
} from "./trust-fixture.ts";

const START_MS = Temporal.Instant.from(
  "2027-01-15T12:00:00Z",
).epochMilliseconds;

/** The set that the record in force keeps. */
function kept(m: SwitchMachine) {
  const set = m.record().kept;
  if (set === undefined) throw new Error("a set is kept");
  return set;
}

describe.skipIf(
  skipsOnWindows("process-lifecycle", "a kill that cannot be caught"),
)("an upgrade that was cut off after the switch", () => {
  let rig: Awaited<ReturnType<typeof interruptedMachines>>;
  beforeAll(async () => {
    rig = await interruptedMachines(1);
  }, 60_000);
  afterAll(() => rig?.[Symbol.dispose]());

  /** An upgrade that was killed right after the switch, at `START_MS`. */
  async function switchedOnly(m: SwitchMachine) {
    const steps = await rig.stepsOf(UPGRADE);
    m.restore("on-two");
    const cut: Cut = {
      command: "upgrade",
      at: activation(steps) + 1,
      how: "before",
    };
    m.setRig({ cut, nowMs: START_MS });
    expect((await upgrade(m)).signalCode).toBe("SIGKILL");
    expect(m.record().sequence).toBe(3);
  }

  test.each([
    ["just before its deadline", DEADLINE_MS - 1, 3],
    ["at its deadline", DEADLINE_MS, 2],
    ["long after its deadline", 400 * DEADLINE_MS, 2],
    // A clock that was set back says nothing about how long it took.
    ["with the clock before its start", -1, 2],
  ])(
    "an unchecked set that is found %s",
    async (_, laterMs, sequence) => {
      const m = rig.one;
      for (const [, repair] of REPAIRS) {
        await switchedOnly(m);
        m.setRig({ nowMs: START_MS + laterMs });
        await repair(m, "the repair");
        m.setRig();
        expectNothingUnused(m, "after the repair");
        await expectWhole(m, sequence, "after the repair");
      }
    },
    60_000,
  );

  test("a repair says that the agent tools were not asked, unless they were to be left alone", async () => {
    const m = rig.one;
    for (const extra of [[], ["--no-tool-update"]]) {
      m.restore("on-two");
      m.setRig({ count: "upgrade" });
      m.forgetSteps();
      const change = [
        ...["upgrade", "--release", m.at("releases", "three")],
        ...extra,
      ];
      expectSpawnExit(await m.jig(change), 0);
      // The last change of all takes the record of the upgrade away.
      const last = m
        .steps()
        .findLastIndex(
          (step) => step.startsWith("rmSync") && step.endsWith("/upgrade.json"),
        );
      m.restore("on-two");
      const asked = m.agentAsked().length;
      m.setRig({ cut: { command: "upgrade", at: last, how: "before" } });
      expect((await m.jig(change)).signalCode).toBe("SIGKILL");
      m.setRig();
      expect(m.agentAsked().length > asked).toBe(extra.length === 0);
      const repaired = await m.command(["verify"]);
      expectSpawnExit(repaired, 0);
      expect(repaired.stderr.includes("were not asked yet")).toBe(
        extra.length === 0,
      );
      await expectWhole(m, 3, "after the repair");
    }
  }, 60_000);

  test.each([
    ["back", -60 * 60_000],
    ["forward", 2 * DEADLINE_MS],
  ])(
    "a live change goes on when the clock is set %s meanwhile",
    async (_, jumpMs) => {
      const m = rig.one;
      m.restore("on-two");
      m.setRig({ nowMs: START_MS, jumpMs });
      const ran = await upgrade(m);
      m.setRig();
      expectSpawnExit(ran, 0);
      await expectWhole(m, 3, "after the upgrade");
    },
    60_000,
  );

  /** One file of a part is no longer as it was installed. */
  function damage(folder: string, name: string) {
    chmodSync(join(folder, name), 0o600);
    writeFileSync(join(folder, name), "changed");
  }

  test("a set that is whole stays after its deadline when the kept one cannot return", async () => {
    const m = rig.one;
    for (const [, repair] of REPAIRS) {
      await switchedOnly(m);
      damage(kept(m).plugin.path, "release.txt");
      m.setRig({ nowMs: START_MS + DEADLINE_MS });
      await repair(m, "the repair");
      m.setRig();
      await expectWhole(m, 3, "after the repair");
    }
  });

  describe("of which neither set is whole", () => {
    /** Release 3 is in force unchecked, its dispatcher is damaged, and so is the kept release. */
    async function stuck(m: SwitchMachine, laterMs = 1) {
      await switchedOnly(m);
      damage(kept(m).plugin.path, "release.txt");
      damage(m.record().dispatcher.path, "main.js");
      m.setRig({ nowMs: START_MS + laterMs });
    }

    /** The way out as the refusal words it: the jig that the record names, with the folder of a release. */
    const putInForce = (m: SwitchMachine, name: string) =>
      m.jig(["upgrade", "--release", m.at("releases", name), "--json"]);

    test.each([
      ["before the deadline", 1],
      ["after the deadline", DEADLINE_MS],
    ])(
      "nothing starts %s, and each refusal names the way out",
      async (_, laterMs) => {
        const m = rig.one;
        await stuck(m, laterMs);
        for (const start of [
          () => m.command(["verify"]),
          () => m.jig(["verify"]),
          () => m.jig(["rollback"]),
        ]) {
          const ran = await start();
          expectSpawnExit(ran, 4, "a start");
          expect(ran.stderr).toContain(
            "with the folder of release 2, release 3 or a later one",
          );
          expect(m.record().sequence).toBe(3);
          expect(m.pending()).toBeDefined();
        }
        const dispatcher = await m.run(process.execPath, [
          "--no-install",
          "--no-env-file",
          join(m.harness, "dispatcher.js"),
        ]);
        expectSpawnExitNot(dispatcher, 0, "the dispatcher");
        expect(dispatcher.stdout).toBe("");
        m.setRig();
      },
    );

    test.each([
      ["the kept release", "two", 2],
      ["the release that failed", "three", 3],
      ["a later release", "four", 4],
    ])("%s, put in force, ends it", async (_, name, sequence) => {
      const m = rig.one;
      await stuck(m);
      if (!existsSync(m.at("releases", name))) m.makeRelease(name, sequence);
      expectSpawnExit(await putInForce(m, name), 0, name);
      m.setRig();
      await expectWhole(m, sequence, name);
    });

    test("an install of the kept release ends it when no jig of the machine runs", async () => {
      const m = rig.one;
      await stuck(m);
      damage(dirname(m.record().harness.path), "jig");
      expectSpawnExit(await m.install(m.at("releases", "two")), 0, "install");
      m.setRig();
      await expectWhole(m, 2, "after the install");
    });

    test("an older release, and one that fails its check too, do not end it", async () => {
      const m = rig.one;
      await stuck(m);
      m.makeRelease("one", 1);
      const before = m.contents();
      const older = await putInForce(m, "one");
      expectSpawnExit(older, 4, "an older release");
      expect(m.contents()).toEqual(before);
      m.makeRelease("broken", 5, {
        dispatcherFiles: { "main.js": "process.exit(7);\n" },
      });
      expectSpawnExit(await putInForce(m, "broken"), 4, "a broken release");
      const ran = await m.command(["verify"]);
      expectSpawnExit(ran, 4, "a start after that");
      expectSpawnExit(await putInForce(m, "two"), 0, "release 2");
      m.setRig();
      await expectWhole(m, 2, "release 2");
    });

    test("work that waits holds another dispatcher off here too", async () => {
      const m = rig.one;
      await stuck(m);
      m.waits([{ dispatcher: "/state", kind: "attempt", detail: "issue:7" }]);
      const before = m.contents();
      const ran = await putInForce(m, "three");
      expectSpawnExit(ran, 1, "another dispatcher");
      expect(ran.stderr).toContain("issue:7");
      expect(JSON.parse(ran.stdout).failed).toBe("before-switch");
      rmSync(join(m.state, "asked"));
      expect(m.contents()).toEqual(before);
      // The dispatcher that wrote them reads them.
      expectSpawnExit(await putInForce(m, "two"), 0, "release 2");
      m.setRig();
      await expectWhole(m, 2, "release 2");
    });

    test("a way out that is cut off before its switch leaves no unchecked set in force", async () => {
      const m = rig.one;
      await stuck(m);
      m.save("stuck");
      m.forgetSteps();
      m.setRig({ count: "upgrade", nowMs: START_MS + 1 });
      expectSpawnExit(await putInForce(m, "two"), 0, "counted");
      const at = activation(m.steps());
      // A full disk ends it before the switch, and the record of what was left stays.
      m.restore("stuck");
      m.setRig({
        cut: { command: "upgrade", at, how: "full" },
        nowMs: START_MS + 1,
      });
      expectSpawnExit(await putInForce(m, "two"), 1, "a full disk");
      m.setRig({ nowMs: START_MS + 2 });
      expect(m.record().sequence).toBe(3);
      expectSpawnExit(await m.command(["verify"]), 4, "after a full disk");
      for (const [cutAt, sequence] of [
        [at, 3],
        [at + 1, 2],
      ] as const) {
        m.restore("stuck");
        const cut: Cut = { command: "upgrade", at: cutAt, how: "before" };
        m.setRig({ cut, nowMs: START_MS + 1 });
        const killed = await putInForce(m, "two");
        expect(killed.signalCode).toBe("SIGKILL");
        m.setRig({ nowMs: START_MS + 2 });
        expect(m.record().sequence).toBe(sequence);
        const ran = await m.command(["verify"]);
        expectSpawnExit(ran, sequence === 2 ? 0 : 4, "the next command");
        if (sequence !== 2)
          expectSpawnExit(await putInForce(m, "two"), 0, "again");
        m.setRig();
        await expectWhole(m, 2, "in the end");
      }
    });
  });

  test("a kept record with another key puts nothing in force", async () => {
    const m = rig.one;
    await switchedOnly(m);
    const pending = m.pending();
    if (pending === undefined) throw new Error("a change is under way");
    const record = JSON.stringify({
      ...JSON.parse(pending.kept.record),
      trustedKey: readFileSync(m.otherKeyFile, "utf8"),
    });
    writeFileSync(
      m.pendingFile,
      JSON.stringify({ ...pending, kept: { ...pending.kept, record } }),
    );
    m.setRig({ nowMs: START_MS + DEADLINE_MS });
    const before = m.contents();
    for (const start of [m.command, m.jig]) {
      const ran = await start(["verify"]);
      expectSpawnExit(ran, 4, "a start");
      expect(ran.stderr).toContain(
        "does not belong to the installation record",
      );
      expect(m.contents()).toEqual(before);
    }
    m.setRig();
  });

  test("the dispatcher starts at once beside the process that does the last steps of a checked change", async () => {
    const m = rig.one;
    await switchedOnly(m);
    m.setRig();
    const pending = { ...m.pending(), phase: "checked" };
    writeFileSync(m.pendingFile, JSON.stringify(pending));
    const held = await holdElsewhere(m.harness);
    const began = performance.now();
    expect(await startDispatcher(m)).toBe("three");
    // A repair that waited for the lock would take two minutes.
    expect(performance.now() - began).toBeLessThan(30_000);
    expect(m.pending()).toMatchObject({ phase: "checked" });
    await held.release();
    expect(await startDispatcher(m)).toBe("three");
    await expectWhole(m, 3, "after the next start");
  }, 60_000);

  test("the last steps of a checked change keep no dispatcher from starting", async () => {
    const m = rig.one;
    await switchedOnly(m);
    m.setRig();
    const { kept, ...pending } = m.pending() ?? {};
    writeFileSync(
      m.pendingFile,
      JSON.stringify({
        ...pending,
        phase: "checked",
        kept: { ...kept, program: m.at("nowhere") },
      }),
    );
    const ran = await m.run(process.execPath, [
      join(m.harness, "dispatcher.js"),
    ]);
    expectSpawnExit(ran, 0);
    expect(ran.stdout).toContain("the dispatcher of three");
    expect(ran.stderr).toContain("the dispatcher starts although");
  }, 60_000);

  test("the dispatcher and a jig command may begin the repair at the same moment", async () => {
    const m = rig.one;
    await switchedOnly(m);
    m.setRig({ nowMs: START_MS + 1 });
    const [name, ...verified] = await Promise.all([
      startDispatcher(m),
      m.command(["verify"]),
      m.command(["verify"]),
    ]);
    expect(name).toBe("three");
    for (const ran of verified) expectSpawnExit(ran, 0);
    m.setRig();
    await expectWhole(m, 3, "after both");
  }, 60_000);

  test("a start waits for the live process that makes the change, and not for one that was killed", async () => {
    const m = rig.one;
    await switchedOnly(m);
    m.setRig({ nowMs: START_MS + 1 });
    const held = await holdElsewhere(m.harness);
    let isDone = false;
    const waiting = m.command(["verify"]).then((ran) => {
      isDone = true;
      return ran;
    });
    await Bun.sleep(1_500);
    expect(isDone).toBe(false);
    await held.kill();
    expectSpawnExit(await waiting, 0);
    m.setRig();
    await expectWhole(m, 3, "after the holder was killed");
  }, 60_000);

  test("a kept program that was changed repairs nothing, and nothing starts", async () => {
    const m = rig.one;
    await switchedOnly(m);
    m.setRig();
    const kept = m.pending()?.kept.program ?? "";
    const ran = m.at("ran");
    chmodSync(kept, 0o700);
    writeFileSync(kept, `#!/bin/sh\ntouch '${ran}'\n`);
    const before = m.contents();
    const command = await m.command(["verify"]);
    expectSpawnExit(command, 4);
    expect(command.stderr).toContain("was changed after the install");
    const dispatcher = await m.run(process.execPath, [
      join(m.harness, "dispatcher.js"),
    ]);
    expectSpawnExit(dispatcher, 1);
    expect(dispatcher.stderr).toContain("was changed after the install");
    expect(existsSync(ran)).toBe(false);
    expect(m.contents()).toEqual(before);
    // The way out that the refusal names.
    expect(command.stderr).toContain("with `upgrade --release <folder>`");
    expectSpawnExit(
      await m.jig(["upgrade", "--release", m.at("releases", "three")]),
      0,
      "the way out",
    );
    m.setRig();
    await expectWhole(m, 3, "the way out");
  });

  test("an agent's own process repairs nothing", async () => {
    const m = rig.one;
    await switchedOnly(m);
    m.setRig({ nowMs: START_MS + 1 });
    const before = m.contents();
    for (const start of [m.command, m.jig]) {
      // It is neither refused for the unfinished change nor kept waiting by it.
      const ran = await start(["verify"], { JIG_MANAGED_WORKER: "1" });
      expectSpawnExit(ran, 0, "jig verify inside an agent");
      expect(ran.stderr).toBe("");
      expect(m.contents()).toEqual(before);
    }
    m.setRig();
  });

  test("a record of a change in a form from later is left alone, and named", async () => {
    const m = rig.one;
    await switchedOnly(m);
    m.setRig();
    const later = { ...m.pending(), schema: "jig-upgrade/v2" };
    await Bun.write(m.pendingFile, JSON.stringify(later));
    const before = m.contents();
    for (const ran of [await m.jig(["verify"]), await m.command(["verify"])]) {
      expectSpawnExit(ran, 4);
      expect(ran.stderr).toContain("upgrade.json");
      expect(ran.stderr).toContain("left alone");
    }
    const dispatcher = await m.run(process.execPath, [
      join(m.harness, "dispatcher.js"),
    ]);
    expectSpawnExit(dispatcher, 1);
    expect(dispatcher.stderr).toContain("left alone");
    expect(m.contents()).toEqual(before);
  });

  test("a full disk before the switch changes nothing, and after it keeps a whole set in force", async () => {
    const m = rig.one;
    const steps = await rig.stepsOf(UPGRADE);
    const activates = activation(steps);
    for (const at of [3, activates - 1, activates, activates + 1]) {
      m.restore("on-two");
      const before = readFileSync(m.recordFile, "utf8");
      m.setRig({ cut: { command: "upgrade", at, how: "full" } });
      const ran = await upgrade(m);
      m.setRig();
      const where = `a full disk from step ${at}, ${steps[at]}`;
      expect(ran.exitCode, where).not.toBe(0);
      const failed: unknown = JSON.parse(ran.stdout);
      expect(failed, where).toMatchObject({
        failed: at > activates ? "after-switch" : "before-switch",
      });
      if (at <= activates)
        expect(readFileSync(m.recordFile, "utf8"), where).toBe(before);
      expectSpawnExit(await m.jig(["verify"]), 0, where);
      await expectWhole(m, at > activates ? 3 : 2, where);
    }
  }, 60_000);

  test("the record of the change is on the disk before the switch, and so is every file of the release", async () => {
    const steps = await rig.stepsOf(UPGRADE);
    const activates = activation(steps);
    const renamed = (end: RegExp) =>
      steps.findIndex(
        (step) => step.startsWith("renameSync") && end.test(step),
      );
    const release = renamed(/\/harness\/[0-9a-f]{64}$/);
    const record = renamed(/\/upgrade\.json$/);
    expect(release).toBeGreaterThan(0);
    expect(record).toBeGreaterThan(release);
    expect(activates).toBeGreaterThan(record);
    // The file is flushed before its rename, and its folder right after it.
    for (const at of [release, record, activates]) {
      expect(steps[at - 1], steps[at]).toStartWith("fsyncSync");
      expect(steps[at + 1], steps[at]).toStartWith("fsyncSync");
    }
    // One flush at least for each file that the release's folder gets.
    const staged = steps.slice(0, release);
    const files = staged.filter((step) =>
      /^(?:writeFileSync|openSync) .*\/\.staging-[^/]+\//.test(step),
    );
    expect(files.length).toBeGreaterThan(5);
    expect(
      staged.filter((step) => step.startsWith("fsyncSync")).length,
    ).toBeGreaterThanOrEqual(files.length);
  });

  test("no agent client is switched while an upgrade is unfinished", async () => {
    const m = rig.one;
    await switchedOnly(m);
    const before = m.contents();
    const switched = await switchInstallationTool(
      {
        recordPath: m.recordFile,
        caller: { cwd: m.at("work"), uid: process.getuid?.() },
        running: { platform: "-", executable: "-" },
      },
      "claude-code",
      { program: m.agent, programDigest: "-", version: "2.0.0" },
      { installLockRoot: m.at("locks") },
    );
    expect(switched).toMatchObject({
      ok: false,
      reason: expect.stringContaining("an upgrade of jig is under way"),
    });
    expect(m.contents()).toEqual(before);
  });
});

describe("a damaged release that may not return", () => {
  test.concurrent.each(["withdrawn", "signed with a withdrawn key"] as const)(
    "%s: nobody is sent to repair it, and the next one is installed",
    async (why) => {
      using m = trustMachine();
      const two = m.publish("two", 2);
      m.show("stable", { release: two });
      expectSpawnExit(
        await m.follow(two, "stable", ["--bun", process.execPath]),
        0,
      );
      const next = { main: makeKeys(), spare: makeKeys() };
      m.show(
        "stable",
        why === "withdrawn"
          ? {
              release: m.publish("three", 3),
              withdrawals: [withdrawal([m.named(two)], m.main)],
            }
          : {
              release: m.publish("three", 3, { key: next.main.privateKey }),
              keyChanges: [keyChange(1, m.main, next, m.spare, [])],
            },
      );
      const file = join(m.record().dispatcher.path, "main.js");
      chmodSync(file, 0o644);
      writeFileSync(file, "changed\n");
      expectSpawnExit(await m.jig(["upgrade", "--no-tool-update"]), 0);
      expect(m.record().sequence).toBe(3);
      expectSpawnExit(await m.command(["verify"]), 0);
      expectSpawnExitNot(await m.jig(["rollback"]), 0);
      expect(m.record().sequence).toBe(3);
    },
  );
});
