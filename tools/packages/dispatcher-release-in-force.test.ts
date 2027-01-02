// Scope: what a dispatcher starts on a machine whose releases change under it.
// Its configuration names the installation record and stays as it is; each start
// takes the release that is in force at that moment, held to its signed list.
import { expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { parseHostConfig } from "../../packages/dispatcher/src/host/config.ts";
import { startHarness } from "../../packages/dispatcher/src/host/harness.ts";
import { tierOf } from "../../packages/dispatcher/src/host/pickup-tier.ts";
import { holdAlone } from "../../packages/dispatcher/src/host/process.ts";
import {
  admitted,
  checkOwn,
  handOver,
  harnessInForce,
  harnessOf,
  register,
  releaseName,
  reportUnusedPins,
} from "../../packages/dispatcher/src/host/release-in-force.ts";
import { openRunners } from "../../packages/dispatcher/src/host/runners.ts";
import {
  howToStop,
  wordsFor,
} from "../../packages/dispatcher/src/host/stop-words.ts";
import { openToolHolds } from "../../packages/dispatcher/src/host/tool-holds.ts";
import type { MergeSettings } from "../../packages/dispatcher/src/publisher/merge-settings.ts";
import { proveMergeIsolation } from "../../packages/dispatcher/src/publisher/merge-proof.ts";
import { type SwitchMachine, switchMachine } from "./harness/switch-fixture.ts";

const STALE = `sha256:${"0".repeat(64)}`;
const SOURCE = join(
  import.meta.dir,
  "../../packages/dispatcher/src/host/release-in-force.ts",
);

/** The configuration of a host that was set up once, with digests nothing has any more. */
const configOf = (m: SwitchMachine, extra: object = {}) =>
  parseHostConfig({
    instance: "hub",
    state: m.state,
    harness: {
      program: "/nowhere/jig",
      manifestDigest: STALE,
      packageDigest: STALE,
    },
    installation: m.recordFile,
    repositories: {},
    execution: { model: "claude-opus-5-5", procedure: "do-item", minutes: 5 },
    git: "/usr/bin/git",
    gh: "/usr/bin/gh",
    ...extra,
  });

async function installed() {
  const m = switchMachine();
  expectSpawnExit(await m.install(m.makeRelease("two", 2)), 0);
  return m;
}
const upgrade = (m: SwitchMachine) =>
  m.jig(["upgrade", "--release", m.makeRelease("three", 3)]);

const inRecord = (m: SwitchMachine) => {
  const { harness, manifest } = m.record();
  return {
    program: harness.path,
    packageDigest: harness.digest,
    manifestDigest: manifest.digest,
    home: m.jigHome,
  };
};

test("an unchanged configuration starts the release in force, after an upgrade and after the way back", async () => {
  using m = await installed();
  const config = configOf(m);
  const first = inRecord(m);
  expect(await harnessInForce(config)).toEqual(first);
  expectSpawnExit(await upgrade(m), 0);
  const second = await harnessInForce(config);
  expect(second).toEqual(inRecord(m));
  expect(second.packageDigest).not.toBe(first.packageDigest);
  expectSpawnExit(await m.jig(["rollback"]), 0);
  expect(await harnessInForce(config)).toEqual(first);
  // A new host needs no digests at all.
  expect(await harnessInForce(configOf(m, { harness: undefined }))).toEqual(
    first,
  );
}, 60_000);

/** A repository with one commit, and that commit. */
function aClone(folder: string): string {
  const git = (...args: string[]) => {
    const ran = Bun.spawnSync(
      [
        "/usr/bin/git",
        "-c",
        "user.name=Jig",
        "-c",
        "user.email=jig@example.test",
        "-C",
        folder,
        ...args,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(ran, 0, args.join(" "));
    return ran.stdout.toString().trim();
  };
  mkdirSync(folder);
  git("init", "--quiet");
  git("commit", "--quiet", "--allow-empty", "--message", "the base");
  return git("rev-parse", "HEAD");
}

test("each start of the harness is told the home of the record that the configuration names", async () => {
  using m = await installed();
  const told = m.at("told");
  // It passes its check and writes down which home it was given.
  const program = `#!/bin/sh\n[ "$1" = check-release ] || echo "$1 $JIG_HOME" >> '${told}'\n`;
  await m.jig(["upgrade", "--release", m.makeRelease("three", 3, { program })]);
  expect(m.record().sequence).toBe(3);
  rmSync(told, { force: true });
  const config = configOf(m);
  const session = await startHarness(harnessOf(config), m.scratch);
  await session.end();
  const file = m.at("gate.key");
  writeFileSync(file, "");
  const { signal } = new AbortController();
  await proveMergeIsolation(
    config,
    { dashboardOrigin: "https://hub.example.test" } as MergeSettings,
    [file],
    signal,
  );
  const clone = m.at("clone");
  const sha = aClone(clone);
  await tierOf(
    { ...config, repositories: { "example/app": clone } },
    "example/app",
    sha,
    { title: "An issue", body: "", labels: [], nativeType: null } as never,
    () => Promise.resolve({}),
    signal,
  );
  await openRunners({
    config: {
      ...config,
      runners: [
        {
          name: "claude",
          kind: "claude",
          model: "claude-opus-5-5",
          procedure: "do-item",
          minutes: 5,
          slots: 1,
        },
      ],
    },
    unitSignIn: { CLAUDE_CODE_OAUTH_TOKEN: "a-test-value" },
    clock: { now: () => 1_800_000_000_000, sleep: () => Promise.resolve() },
    log: () => undefined,
    changed: () => undefined,
  }).refreshBudgets(signal);
  expect(readFileSync(told, "utf8").trim().split("\n")).toEqual([
    `stdio ${m.jigHome}`,
    `merge-isolation-probe ${m.jigHome}`,
    `skill ${m.jigHome}`,
    `limits ${m.jigHome}`,
  ]);
}, 60_000);

test("without the record the digests of the configuration count", async () => {
  using m = await installed();
  const { harness } = configOf(m);
  expect(
    await harnessInForce(configOf(m, { installation: undefined })),
  ).toEqual(harness as never);
  expect(() =>
    configOf(m, { installation: undefined, harness: undefined }),
  ).toThrow("harness");
}, 30_000);

test("a start says that digests beside the installation record are not used, and only then", async () => {
  using m = await installed();
  const said = (extra?: object): unknown[][] => {
    const lines: unknown[][] = [];
    reportUnusedPins(configOf(m, extra), (...line) => lines.push(line));
    return lines;
  };
  expect(said()).toEqual([
    [
      "harness-pins-unused",
      { reason: expect.stringContaining("leave out `installation`") },
    ],
  ]);
  expect(said({ installation: undefined })).toEqual([]);
  expect(said({ harness: undefined })).toEqual([]);
}, 30_000);

test("nothing starts from files that the signed list does not name", async () => {
  using m = await installed();
  const config = configOf(m);
  const { harness, manifest } = m.record();
  const spoil = async (path: string, why: string) => {
    const before = readFileSync(path);
    chmodSync(path, 0o700);
    appendFileSync(path, " ");
    await expect(harnessInForce(config)).rejects.toThrow(why);
    writeFileSync(path, before);
    expect(await harnessInForce(config)).toEqual(inRecord(m));
  };
  await spoil(harness.path, "has the digest");
  await spoil(manifest.path, "has the digest");
  // Somebody writes the digests of another program into the record.
  const other = m.at("other");
  writeFileSync(other, "#!/bin/sh\n", { mode: 0o755 });
  const digest = `sha256:${new Bun.CryptoHasher("sha256").update("#!/bin/sh\n").digest("hex")}`;
  const text = readFileSync(m.recordFile, "utf8");
  writeFileSync(
    m.recordFile,
    JSON.stringify({
      ...m.record(),
      harness: { ...harness, path: other, digest },
    }),
  );
  await expect(harnessInForce(config)).rejects.toThrow(
    "names another harness build",
  );
  writeFileSync(m.recordFile, text);
  chmodSync(m.recordFile, 0o666);
  await expect(harnessInForce(config)).rejects.toThrow("can be written by");
}, 60_000);

test("a start during an unchecked change waits for its repair, and then runs a whole set", async () => {
  using m = await installed();
  const config = configOf(m);
  // The upgrade is cut off right after the switch.
  m.setRig({ count: "upgrade" });
  m.save("before");
  expectSpawnExit(await upgrade(m), 0);
  const after = m
    .steps()
    .findIndex((step) => step.endsWith(`-> ${m.recordFile}`));
  expect(after).toBeGreaterThan(0);
  m.restore("before");
  m.setRig({ cut: { command: "upgrade", at: after + 1, how: "before" } });
  const cut = await m.jig(["upgrade", "--release", m.at("releases", "three")]);
  expect(cut.signalCode).toBe("SIGKILL");
  m.setRig();
  expect(m.pending()?.phase).not.toBe("checked");
  expect(m.record().sequence).toBe(3);

  // Three starts at once make one repair.
  const env = { ...process.env };
  Object.assign(process.env, m.env());
  try {
    const started = await Promise.all([
      harnessInForce(config),
      harnessInForce(config),
      harnessInForce(config),
    ]);
    expect(m.pending()).toBeUndefined();
    expect(started).toEqual([inRecord(m), inRecord(m), inRecord(m)]);
  } finally {
    for (const name of Object.keys(m.env()))
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
  }
  expectSpawnExit(await m.jig(["check-release"]), 0);
}, 60_000);

test("a change that nobody can finish starts nothing", async () => {
  using m = await installed();
  writeFileSync(m.pendingFile, "{}", { mode: 0o600 });
  await expect(harnessInForce(configOf(m))).rejects.toThrow(
    "record of the upgrade",
  );
}, 30_000);

test("a dispatcher of another release ends, and one started from its folder becomes the installed one", async () => {
  using m = await installed();
  const first = m.record().dispatcher;
  const own = first.digest.slice("sha256:".length);
  checkOwn({ installation: m.recordFile }, own);
  expectSpawnExit(await upgrade(m), 0);
  expect(() => checkOwn({ installation: m.recordFile }, own)).toThrow(
    "Another release's dispatcher is in force",
  );
  // A host without the record is not asked.
  checkOwn({}, own);

  const script = m.at("dispatcher-of-two.ts");
  writeFileSync(
    script,
    `import { handOver } from ${JSON.stringify(SOURCE)};
     console.log(process.pid);
     handOver({ installation: ${JSON.stringify(m.recordFile)} }, import.meta.path);
     console.log("stayed");`,
  );
  // Nothing that the working folder names is loaded on the way.
  const preloaded = m.at("preloaded");
  writeFileSync(m.at("work", "bunfig.toml"), 'preload = ["./first.js"]\n');
  writeFileSync(
    m.at("work", "first.js"),
    `require("node:fs").writeFileSync(${JSON.stringify(preloaded)}, "");\n`,
  );
  const run = () =>
    m.run(process.execPath, ["--no-env-file", "--config=/dev/null", script], {
      MARK: "kept",
    });
  const handed = await run();
  expect(existsSync(preloaded)).toBe(false);
  expectSpawnExit(handed, 0);
  expect(handed.stdout).toContain("the dispatcher of three");
  expect(handed.stdout).not.toContain("stayed");
  // The dispatcher that the entry started is the installed one: it goes on.
  handOver(
    { installation: m.recordFile },
    join(m.record().dispatcher.path, "main.js"),
  );
  // Without the entry it says what writes it again.
  rmSync(join(m.harness, "dispatcher.js"));
  const lost = await run();
  expectSpawnExit(lost, 1);
  expect(lost.stderr).toContain("jig upgrade --release");
}, 60_000);

test("a dispatcher that starts during a switch waits, and ends when another one is in force then", async () => {
  using m = await installed();
  const own = m.record().dispatcher.digest.slice("sha256:".length);
  mkdirSync(m.state);
  const config = {
    installation: m.recordFile,
    state: m.state,
    instance: "hub",
  };
  let slept = 0;
  const clock = {
    now: () => slept,
    sleep: (ms: number) => {
      slept += ms;
      return Bun.sleep(5);
    },
  };
  const start = join(m.harness, "start.lock");
  (await admitted(config, own, clock))[Symbol.dispose]();
  expect(slept).toBe(0);
  rmSync(join(m.harness, "dispatchers"), { recursive: true });

  const switching = holdAlone(start);
  const starting = admitted(config, own, clock);
  await Bun.sleep(100);
  expect(slept).toBeGreaterThan(0);
  // It has not said where its state is, and holds nothing yet.
  expect(existsSync(join(m.harness, "dispatchers"))).toBe(false);
  holdAlone(join(m.state, "hub.lock"))[Symbol.dispose]();
  const record = m.record();
  const digest = `sha256:${"1".repeat(64)}`;
  writeFileSync(
    m.recordFile,
    JSON.stringify({
      ...record,
      dispatcher: { ...record.dispatcher, digest },
    }),
  );
  switching[Symbol.dispose]();
  await expect(starting).rejects.toThrow();
  expect(existsSync(join(m.harness, "dispatchers"))).toBe(false);
  holdAlone(join(m.state, "hub.lock"))[Symbol.dispose]();

  using _endless = holdAlone(start);
  await expect(admitted(config, own, clock)).rejects.toThrow(
    "A switch to another release keeps this dispatcher from starting",
  );
}, 60_000);

test("a dispatcher says once where its state is, and an upgrade then asks there", async () => {
  using m = await installed();
  const state = m.at("elsewhere");
  mkdirSync(state);
  register({ installation: m.recordFile }, state);
  register({ installation: m.recordFile }, state);
  register({}, state);
  const folder = join(m.harness, "dispatchers");
  expect(readdirSync(folder)).toHaveLength(1);
  writeFileSync(
    join(state, "waits.json"),
    JSON.stringify([
      { dispatcher: state, kind: "result", detail: "issue:8 waits" },
    ]),
  );
  const ran = await upgrade(m);
  expectSpawnExit(ran, 1);
  expect(ran.stderr).toContain("issue:8 waits");
  expect(m.record().sequence).toBe(2);
}, 60_000);

test("what one release could not start says nothing of the next", () => {
  let release = "one";
  const holds = openToolHolds(
    () => release,
    undefined,
    () => 0,
    () => undefined,
    () => undefined,
  );
  holds.learn({
    runner: "claude",
    installationTool: "claude-code",
    retryAtMs: 1_000,
    reason: "gone",
  } as never);
  holds.lookAgain();
  expect(holds.retryAt("claude")).toBe(1_000);
  release = "two";
  holds.lookAgain();
  expect(holds.retryAt("claude")).toBeUndefined();
});

test("the name of a release that cannot be read is empty", () => {
  expect(releaseName({ installation: "/nowhere/installation.json" })).toBe("");
});

const UNIT = "jig-dispatcher.service";
test.each([
  [
    "a unit of this account",
    `0::/user.slice/user-1000.slice/user@1000.service/app.slice/${UNIT}/dispatcher`,
    1000,
    `\`systemctl --user stop ${UNIT}\`, and start it again with \`systemctl --user start ${UNIT}\``,
  ],
  [
    "a unit of the machine",
    `0::/system.slice/${UNIT}`,
    1000,
    `\`sudo systemctl stop ${UNIT}\``,
  ],
  [
    "a unit of another account",
    `0::/user.slice/user-1001.slice/user@1001.service/app.slice/${UNIT}`,
    1001,
    `\`sudo -u '#1001' XDG_RUNTIME_DIR=/run/user/1001 systemctl --user stop ${UNIT}\``,
  ],
  [
    "no unit",
    "0::/user.slice/user-1000.slice/session-3.scope",
    1000,
    "`kill 77`",
  ],
  ["no unit and another account", "0::/", 1001, "`sudo kill 77`"],
  [
    "a unit whose name a shell would read",
    "0::/system.slice/jig\\x2dhub.service",
    1000,
    "`sudo systemctl stop 'jig\\x2dhub.service'`",
  ],
])(
  "a dispatcher in %s is stopped by its own command",
  (_, groups, uid, words) => {
    expect(wordsFor(77, uid, groups, 1000)).toContain(words);
  },
);

test("the one that holds the lock is found by the lock itself", async () => {
  using m = switchMachine();
  const lock = m.at("hub.lock");
  {
    using _held = holdAlone(lock);
    const words = howToStop(lock);
    if (process.platform === "linux")
      expect(words).toMatch(
        new RegExp(`kill ${process.pid}\`|systemctl .*stop `),
      );
    else expect(words).toContain(`lsof ${lock}`);
  }
  // Nobody holds it now, so the words say how to look.
  expect(existsSync(lock)).toBe(true);
  expect(howToStop(lock)).toContain("lsof");
});

test("the service's one path becomes the installed dispatcher, under the same process number", async () => {
  using m = switchMachine();
  const dispatcherFiles = {
    "main.js":
      "if (process.argv[2] === undefined) console.log(JSON.stringify({ package: '@jig/dispatcher' }));\nelse console.log(process.pid, process.argv.slice(2).join(' '), process.env.MARK);\n",
    "package.json": '{"type":"module"}\n',
  };
  expectSpawnExit(
    await m.install(m.makeRelease("two", 2, { dispatcherFiles })),
    0,
  );
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      join(m.harness, "dispatcher.js"),
      "run",
      "--config",
      "a b",
    ],
    {
      cwd: m.at("work"),
      env: { ...m.env(), MARK: "kept" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
  ]);
  const exitCode = await child.exited;
  expectSpawnExit({ exitCode, stdout, stderr }, 0);
  expect(stdout.trim()).toBe(`${child.pid} run --config a b kept`);
}, 60_000);

test("a dispatcher whose files were changed is not started", async () => {
  using m = await installed();
  const ran = m.at("ran");
  const main = join(m.record().dispatcher.path, "main.js");
  chmodSync(main, 0o700);
  writeFileSync(
    main,
    `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "");\n`,
  );
  const started = await m.run(process.execPath, [
    join(m.harness, "dispatcher.js"),
  ]);
  expectSpawnExit(started, 1);
  expect(started.stderr).toContain("was changed after the install");
  expect(existsSync(ran)).toBe(false);
}, 30_000);

test("a configuration for Bun in the working folder loads nothing into the dispatcher", async () => {
  using m = await installed();
  const ran = m.at("ran");
  writeFileSync(m.at("work", "bunfig.toml"), 'preload = ["./first.js"]\n');
  writeFileSync(
    m.at("work", "first.js"),
    `require("node:fs").appendFileSync(${JSON.stringify(ran)}, process.argv[1] + "\\n");\n`,
  );
  const started = await m.run(process.execPath, [
    "--config=/dev/null",
    join(m.harness, "dispatcher.js"),
  ]);
  expectSpawnExit(started, 0);
  expect(existsSync(ran)).toBe(false);
}, 30_000);
