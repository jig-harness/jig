// Scope: switching a machine between whole releases: an upgrade, the way back,
// what stops either of them before anything changes, and what a failure after
// the switch leaves in force. What a cut-off one leaves is
// `interrupted-upgrade.test.ts`'s.
import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { buildName } from "./release.ts";
import {
  holdElsewhere,
  type Ran,
  type SwitchMachine,
  switchMachine,
} from "./switch-fixture.ts";

/** What `--json` prints, as far as these tests read it. */
interface Said {
  readonly outcome: string;
  readonly failed?: string;
  readonly inForce?: string;
  readonly reason?: string;
  readonly waiting?: readonly object[];
  readonly harness: {
    readonly before: { readonly sequence: number };
    readonly after?: { readonly sequence: number };
  };
  readonly toolUpdates?: readonly { readonly outcome: string }[];
}
const LOCK = join(
  import.meta.dir,
  "../../../packages/harness/src/switch/lock.ts",
);
const said = (ran: Ran): Said => JSON.parse(ran.stdout);

const WAITS = [
  { dispatcher: "/state/hub", kind: "attempt", detail: "issue:7 is launched" },
  {
    dispatcher: "/state",
    kind: "result",
    detail: "issue:8 waits for approval",
  },
];

describe.skipIf(
  skipsOnWindows("file-system", "the installed files carry POSIX modes"),
)("switching between releases", () => {
  let m: SwitchMachine;
  afterEach(() => m?.[Symbol.dispose]());

  /** A machine on release 2. */
  async function installed(extra: readonly string[] = []) {
    m = switchMachine();
    expectSpawnExit(await m.install(m.makeRelease("two", 2), extra), 0);
    return m;
  }
  const upgrade = (release: string, ...extra: string[]) =>
    m.jig(["upgrade", "--release", release, "--json", ...extra]);
  const back = () => m.jig(["rollback", "--json"]);

  /** The set in force is whole, and nothing of a change is left. */
  async function expectInForce(sequence: number) {
    expectSpawnExit(await m.jig(["verify", "--managed"]), 0);
    expectSpawnExit(await m.jig(["check-release"]), 0);
    expect(m.record().sequence).toBe(sequence);
    expect(m.pending()).toBeUndefined();
    expect(
      readdirSync(m.harness).filter((name) => name.startsWith(".staging-")),
    ).toEqual([]);
  }

  test("an upgrade and the way back each move jig, the plugin and the dispatcher together", async () => {
    await installed();
    const first = m.record();
    const up = await upgrade(m.makeRelease("three", 3));
    expectSpawnExit(up, 0);
    expect(said(up)).toMatchObject({
      outcome: "done",
      harness: { before: { sequence: 2 }, after: { sequence: 3 } },
    });
    await expectInForce(3);
    const second = m.record();
    for (const part of ["harness", "plugin", "dispatcher"] as const) {
      expect(second[part].digest).not.toBe(first[part].digest);
      expect(dirname(second[part].path)).toBe(dirname(second.manifest.path));
    }
    expect(
      readFileSync(join(second.plugin.path, "release.txt"), "utf8"),
    ).toContain("three");
    expect(statSync(second.plugin.path).isDirectory()).toBe(true);
    expect(statSync(second.harness.path).mode & 0o222).toBe(0);
    expect(second.kept).toMatchObject({ sequence: 2 });
    expect(second.tools).toEqual(first.tools);

    const down = await back();
    expectSpawnExit(down, 0);
    expect(said(down)).toMatchObject({
      outcome: "done",
      harness: { before: { sequence: 3 }, after: { sequence: 2 } },
    });
    await expectInForce(2);
    const { left, ...again } = m.record();
    expect(left).toBe(3);
    expect(again).toEqual(first);
    // Nothing is kept beside it now, so there is no second way back.
    const further = await back();
    expectSpawnExit(further, 1);
    expect(said(further)).toMatchObject({ failed: "before-switch" });
    // And forward again, by a person's own command.
    expectSpawnExit(await upgrade(m.at("releases", "three")), 0);
    await expectInForce(3);
    expect(m.record().left).toBeUndefined();
  });

  test.each([
    [
      "a program whose check fails",
      {
        program:
          '#!/bin/sh\n[ "$1" != check-release ] || { echo broken >&2; exit 4; }\n',
      },
      "broken",
    ],
    [
      "a program that does not start",
      { program: "#!/nowhere/interpreter\n" },
      "check",
    ],
    [
      "a dispatcher that does not start",
      {
        dispatcherFiles: {
          "main.js": "process.exit(7);\n",
          "package.json": "{}\n",
        },
      },
      "the installed dispatcher does not start",
    ],
  ])("%s gives way to the kept set", async (_, edit, why) => {
    await installed();
    const before = readFileSync(m.recordFile, "utf8");
    const ran = await upgrade(m.makeRelease("three", 3, edit));
    expectSpawnExit(ran, 4);
    expect(said(ran)).toMatchObject({
      outcome: "failed",
      failed: "after-switch",
      inForce: "before",
    });
    expect(said(ran).reason).toContain(why);
    expect(readFileSync(m.recordFile, "utf8")).toBe(before);
    await expectInForce(2);
  });

  describe("with work waiting in the journal", () => {
    test("another dispatcher stops an upgrade before anything changes, and lists what waits", async () => {
      await installed();
      m.waits(WAITS);
      const release = m.makeRelease("three", 3);
      const before = m.contents();
      const ran = await upgrade(release);
      expectSpawnExit(ran, 1);
      expect(said(ran)).toMatchObject({
        failed: "before-switch",
        inForce: "before",
        waiting: WAITS,
      });
      for (const { detail } of WAITS) expect(ran.stderr).toContain(detail);
      rmSync(join(m.state, "asked"));
      expect(m.contents()).toEqual(before);
    });

    test("another dispatcher stops the way back too, and the one in force is the one asked", async () => {
      await installed();
      expectSpawnExit(await upgrade(m.makeRelease("three", 3)), 0);
      m.waits(WAITS);
      const before = m.contents();
      const ran = await back();
      expectSpawnExit(ran, 1);
      expect(said(ran)).toMatchObject({
        failed: "before-switch",
        waiting: WAITS,
      });
      expect(readFileSync(join(m.state, "asked"), "utf8")).toBe(
        "the dispatcher of three\n",
      );
      rmSync(join(m.state, "asked"));
      expect(m.contents()).toEqual(before);
    });

    test("the same dispatcher lets both go ahead", async () => {
      await installed();
      m.waits(WAITS);
      expectSpawnExit(
        await upgrade(m.makeRelease("three", 3, { dispatcher: "two" })),
        0,
      );
      await expectInForce(3);
      expectSpawnExit(await back(), 0);
      await expectInForce(2);
    });

    test("a dispatcher that cannot say what waits stops the upgrade", async () => {
      await installed();
      m.waits([]);
      const main = join(m.record().dispatcher.path, "main.js");
      chmodSync(main, 0o600);
      writeFileSync(main, "process.exit(0);\n");
      const before = m.contents();
      const ran = await upgrade(m.makeRelease("three", 3));
      expect(said(ran)).toMatchObject({ failed: "before-switch" });
      expect(said(ran).reason).toContain("was changed after the install");
      // The way out for a person: the same release again makes it whole.
      expect(said(ran).reason).toContain("jig upgrade --release");
      expect(m.contents()).toEqual(before);
      expectSpawnExit(await upgrade(m.at("releases", "two")), 0);
      expectSpawnExit(await upgrade(m.at("releases", "three")), 0);
      await expectInForce(3);
    });
  });

  /** Changes one file of a part as somebody else might. */
  const PLUGIN_FILE = (set: { plugin: { path: string } }) =>
    chmodSync(join(set.plugin.path, "release.txt"), 0o664);
  const CHANGED_PLUGIN_FILE = (set: { plugin: { path: string } }) => {
    const file = join(set.plugin.path, "release.txt");
    chmodSync(file, 0o600);
    writeFileSync(file, "changed");
  };
  const DISPATCHER_FILE = (set: { dispatcher: { path: string } }) => {
    const file = join(set.dispatcher.path, "package.json");
    chmodSync(file, 0o600);
    writeFileSync(file, "{}");
  };

  test.each([
    ["a file of its plugin that its group can write", PLUGIN_FILE],
    ["a changed file of its plugin", CHANGED_PLUGIN_FILE],
    ["a changed file of its dispatcher", DISPATCHER_FILE],
  ])(
    "an upgrade does not begin while the release it would keep has %s",
    async (_, damage) => {
      await installed();
      damage(m.record());
      // With the same dispatcher, so that nobody is asked what waits.
      const release = m.makeRelease("three", 3, { dispatcher: "two" });
      const before = m.contents();
      const ran = await upgrade(release);
      expectSpawnExit(ran, 4);
      expect(said(ran)).toMatchObject({
        failed: "before-switch",
        inForce: "before",
      });
      expect(said(ran).reason).toContain(
        "jig upgrade --release <the folder of release 2>",
      );
      expect(m.contents()).toEqual(before);
      expectSpawnExit(await upgrade(m.at("releases", "two")), 0);
      expectSpawnExit(await upgrade(release), 0);
      await expectInForce(3);
    },
  );

  test.each([
    ["a file of its plugin that its group can write", PLUGIN_FILE],
    ["a changed file of its dispatcher", DISPATCHER_FILE],
  ])(
    "there is no way back to a kept release with %s, and there is one from it",
    async (_, damage) => {
      await installed();
      expectSpawnExit(await upgrade(m.makeRelease("three", 3)), 0);
      m.save("on-three");
      const { kept } = m.record();
      if (kept === undefined) throw new Error("release 2 is kept");
      damage(kept);
      const before = m.contents();
      const ran = await back();
      expectSpawnExit(ran, 4);
      expect(said(ran)).toMatchObject({ failed: "before-switch" });
      expect(said(ran).reason).toContain("the kept release 2 cannot return");
      expect(m.contents()).toEqual(before);
      m.restore("on-three");
      PLUGIN_FILE(m.record());
      expectSpawnExit(await back(), 0);
      await expectInForce(2);
    },
  );

  test("no dispatcher can start until the other release is in force", async () => {
    await installed();
    m.waits([]);
    const watch = join(m.state, "watch");
    writeFileSync(watch, "");
    expectSpawnExit(await upgrade(m.makeRelease("three", 3)), 0);
    // What was in force each time the hold was let go: first after the early question.
    expect(readFileSync(watch, "utf8")).toBe("2\n3\n");
  });

  test("a dispatcher that starts for the first time during an upgrade is waited for, and then asked", async () => {
    await installed();
    const release = m.makeRelease("three", 3);
    const state = m.at("elsewhere");
    mkdirSync(state);
    const before = m.record();
    // As the dispatcher's own start does, only slower.
    const script = `
      const { holdStarts } = await import(${JSON.stringify(LOCK)});
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const held = await holdStarts(${JSON.stringify(m.harness)});
      console.log(held.ok);
      await Bun.sleep(2_000);
      const folder = ${JSON.stringify(join(m.harness, "dispatchers"))};
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(${JSON.stringify(join(state, "waits.json"))}, JSON.stringify([{ dispatcher: "hub", kind: "attempt", detail: "issue:9 is granted" }]));
      writeFileSync(folder + "/hub.json", JSON.stringify({ schema: "jig-dispatcher-registration/v1", state: ${JSON.stringify(state)} }), { mode: 0o600 });
      held.value[Symbol.dispose]();`;
    const starting = Bun.spawn([process.execPath, "-e", script], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    const { value } = await starting.stdout.getReader().read();
    expect(new TextDecoder().decode(value)).toBe("true\n");
    const ran = await upgrade(release);
    await starting.exited;
    expectSpawnExit(ran, 1);
    expect(ran.stderr).toContain("issue:9 is granted");
    expect(m.record()).toEqual(before);
  }, 60_000);

  test("a registered state folder that is gone is named, not passed over", async () => {
    await installed();
    const folder = join(m.harness, "dispatchers");
    mkdirSync(folder, { mode: 0o700 });
    const file = join(folder, "hub.json");
    writeFileSync(
      file,
      JSON.stringify({
        schema: "jig-dispatcher-registration/v1",
        state: m.at("gone"),
      }),
      { mode: 0o600 },
    );
    const ran = await upgrade(m.makeRelease("three", 3));
    expect(said(ran)).toMatchObject({ failed: "before-switch" });
    expect(said(ran).reason).toContain(`remove ${file}`);
    rmSync(file);
    expectSpawnExit(await upgrade(m.at("releases", "three")), 0);
  });

  test("an upgrade asks each agent tool for its own copy, unless it is told to leave them alone", async () => {
    await installed();
    writeFileSync(
      m.plugins,
      JSON.stringify([
        { id: "jig@jig", scope: "user", version: "0.500.0", enabled: true },
      ]),
    );
    const left = await upgrade(m.makeRelease("three", 3), "--no-tool-update");
    expectSpawnExit(left, 0);
    expect(said(left).toolUpdates).toEqual([]);
    expect(m.agentAsked()).toEqual([]);
    const asked = await upgrade(m.makeRelease("four", 4));
    expectSpawnExit(asked, 0);
    expect(said(asked).toolUpdates).toMatchObject([{ outcome: "unchanged" }]);
    expect(m.agentAsked()).toContain("plugin update jig@jig --scope user");
  });

  test("an agent tool that cannot say what it has is reported as failed", async () => {
    await installed();
    writeFileSync(m.plugins, "no list");
    const ran = await upgrade(m.makeRelease("three", 3));
    expectSpawnExit(ran, 1);
    expect(said(ran)).toMatchObject({
      outcome: "done",
      toolUpdates: [{ outcome: "failed" }],
    });
    await expectInForce(3);
  });

  test("an upgrade gives an agent tool no plugin that it does not have", async () => {
    await installed();
    const ran = await upgrade(m.makeRelease("three", 3));
    expectSpawnExit(ran, 0);
    expect(said(ran).toolUpdates).toMatchObject([{ outcome: "skipped" }]);
    expect(m.agentAsked().join("\n")).not.toMatch(/install|update/);
  });

  test("hub work and the next upgrade go on after a marketplace updated its copy by itself", async () => {
    await installed();
    writeFileSync(join(m.ownCopy, "release.txt"), "a newer plugin\n");
    expectSpawnExit(await m.jig(["verify", "--managed"]), 0);
    expectSpawnExit(await upgrade(m.makeRelease("three", 3)), 0);
    await expectInForce(3);
    expectSpawnExit(await back(), 0);
    await expectInForce(2);
  });

  test("the folder of a run stays through two upgrades, and goes once nothing runs from it", async () => {
    await installed();
    const folder = dirname(m.record().harness.path);
    const run = Bun.spawn(["/bin/sleep", "600"], {
      cwd: join(folder, "plugin"),
      stdio: ["ignore", "ignore", "ignore"],
    });
    try {
      expectSpawnExit(await upgrade(m.makeRelease("three", 3)), 0);
      expectSpawnExit(await upgrade(m.makeRelease("four", 4)), 0);
      expect(m.record().kept).toMatchObject({ sequence: 3 });
      expect(existsSync(join(folder, "plugin", "release.txt"))).toBe(true);
    } finally {
      run.kill("SIGKILL");
      await run.exited;
    }
    expectSpawnExit(await upgrade(m.makeRelease("five", 5)), 0);
    expect(existsSync(folder)).toBe(false);
    await expectInForce(5);
  });

  test("the scheduled collection removes the folder of a run that has ended", async () => {
    await installed();
    // The stand-in program cannot start itself again under the heavy-run lock.
    const collect = () =>
      m.jig(["gc", "--collect"], { JIG_GC_HEAVY_LOCK: "held" });
    const folder = dirname(m.record().harness.path);
    const run = Bun.spawn(["/bin/sleep", "600"], {
      cwd: join(folder, "plugin"),
      stdio: ["ignore", "ignore", "ignore"],
    });
    try {
      for (const [name, sequence] of [
        ["three", 3],
        ["four", 4],
      ] as const)
        expectSpawnExit(await upgrade(m.makeRelease(name, sequence)), 0);
      expectSpawnExit(await collect(), 0);
      expect(existsSync(folder)).toBe(true);
    } finally {
      run.kill("SIGKILL");
      await run.exited;
    }
    // A report changes nothing, and neither does a collection beside an install.
    expectSpawnExit(await m.jig(["gc"]), 0);
    const held = await holdElsewhere(m.harness);
    expectSpawnExit(await collect(), 0);
    expect(existsSync(folder)).toBe(true);
    await held.release();
    const ran = await collect();
    expectSpawnExit(ran, 0);
    expect(ran.stderr).toContain(`removed the earlier release ${folder}`);
    expect(existsSync(folder)).toBe(false);
    expect(m.record().kept).toMatchObject({ sequence: 3 });
    await expectInForce(4);
  }, 60_000);

  test("the scheduled collection removes what an install left that was cut off before it changed anything", async () => {
    await installed();
    const left = [
      join(m.harness, ".staging-AbC123"),
      join(m.harness, "0".repeat(64)),
    ];
    for (const folder of left) {
      mkdirSync(folder);
      writeFileSync(join(folder, "jig"), "half of it");
    }
    const ran = await m.jig(["gc", "--collect"], { JIG_GC_HEAVY_LOCK: "held" });
    expectSpawnExit(ran, 0);
    expect(left.filter((folder) => existsSync(folder))).toEqual([]);
    await expectInForce(2);
  }, 60_000);

  test("a lock that a live process holds stops an upgrade; one that was left behind does not", async () => {
    await installed();
    const release = m.makeRelease("three", 3);
    const lock = join(m.harness, "install.lock");
    const held = await holdElsewhere(m.harness);
    const before = m.contents();
    const refused = await upgrade(release);
    expect(said(refused)).toMatchObject({ failed: "before-switch" });
    expect(said(refused).reason).toContain("is running on this machine");
    expect(m.contents()).toEqual(before);
    await held.release();
    // What an earlier release left when it was killed: its number, which a
    // stranger has by now.
    writeFileSync(lock, "");
    appendFileSync(lock, `${process.pid}\n`);
    expectSpawnExit(await upgrade(release), 0);
    await expectInForce(3);
  });

  test("of two upgrades at the same moment one is refused or both succeed in turn, and a whole set is in force", async () => {
    await installed();
    const release = m.makeRelease("three", 3);
    const both = await Promise.all([upgrade(release), upgrade(release)]);
    expect(both.filter(({ exitCode }) => exitCode === 0)).not.toEqual([]);
    for (const ran of both)
      if (ran.exitCode !== 0)
        expect(said(ran)).toMatchObject({ failed: "before-switch" });
    await expectInForce(3);
  });

  describe("refuses, with nothing changed on the machine,", () => {
    type Damage = (release: string) => void;
    const replace =
      (name: string, text: string): Damage =>
      (release) => {
        rmSync(join(release, name));
        writeFileSync(join(release, name), text, { mode: 0o755 });
      };
    const change =
      (name: string): Damage =>
      (release) => {
        const path = join(release, name);
        const bytes = readFileSync(path);
        const at = bytes.length >> 1;
        bytes[at] = (bytes[at] ?? 0) ^ 1;
        writeFileSync(path, bytes);
      };
    const cases: readonly (readonly [string, Damage, string])[] = [
      ["a changed program", change(buildName()), "is not the build it signs"],
      ["a changed plugin", change("jig-plugin.tar"), "is not the one it signs"],
      [
        "a changed dispatcher",
        change("jig-dispatcher.tar"),
        "is not the one it signs",
      ],
      ["a changed list", change("manifest.json"), "manifest"],
      ["a list that is none", replace("manifest.json", "{}"), "manifest"],
      [
        "no dispatcher",
        (release) => rmSync(join(release, "jig-dispatcher.tar")),
        "jig-dispatcher.tar",
      ],
      [
        "a folder for the program",
        (release) => {
          rmSync(join(release, buildName()));
          mkdirSync(join(release, buildName()));
        },
        "not a regular file",
      ],
      [
        "a link for the program",
        (release) => {
          const path = join(release, buildName());
          rmSync(path);
          symlinkSync(join(release, "manifest.json"), path);
        },
        "is not the build it signs",
      ],
    ];
    test.each(cases)("a release with %s", async (_, damage, why) => {
      await installed();
      const release = m.makeRelease("three", 3);
      damage(release);
      const before = m.contents();
      const ran = await upgrade(release);
      expectSpawnExit(ran, 4);
      expect(said(ran)).toMatchObject({
        failed: "before-switch",
        inForce: "before",
      });
      expect(said(ran).reason).toContain(why);
      expect(m.contents()).toEqual(before);
    });

    test.each([
      [
        "signed by an unknown key",
        3,
        { foreign: true },
        "signed by another key",
      ],
      ["with a lower number", 1, {}, "not newer"],
      ["with the same number and another content", 2, {}, "not newer"],
    ] as const)("a release %s", async (_, sequence, edit, why) => {
      await installed();
      // The same plugin, so that an install has nothing else to refuse.
      const release = m.makeRelease("other", sequence, {
        ...edit,
        plugin: { "release.txt": "the plugin of two\n" },
      });
      const before = m.contents();
      for (const ran of [await upgrade(release), await m.install(release)]) {
        expectSpawnExit(ran, 4);
        expect(ran.stderr).toContain(why);
        expect(m.contents()).toEqual(before);
      }
    });

    test("a later release that an install names together with its own key", async () => {
      await installed();
      const release = m.makeRelease("other", 9, {
        foreign: true,
        plugin: { "release.txt": "the plugin of two\n" },
      });
      const before = m.contents();
      const ran = await m.install(release, [], m.otherKeyFile);
      expectSpawnExit(ran, 4);
      expect(ran.stderr).toContain("the key this machine trusts");
      expect(m.contents()).toEqual(before);
    });

    test("a way back to a kept set that was changed", async () => {
      await installed();
      expectSpawnExit(await upgrade(m.makeRelease("three", 3)), 0);
      const kept = join(m.record().kept?.plugin.path ?? "", "release.txt");
      chmodSync(kept, 0o600);
      writeFileSync(kept, "changed\n");
      const before = m.contents();
      const ran = await back();
      expectSpawnExit(ran, 4);
      expect(said(ran).reason).toContain("was changed after the install");
      expect(m.contents()).toEqual(before);
      await expectInForce(3);
    });
  });
});
