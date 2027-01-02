// Scope: `jig upgrade` from the compiled harness, installed outside this
// checkout: a signed successor moves the record, the gc job, the `jig`
// command's launcher copy and the Codex hook together; a successor that is
// refused, because it was tampered with, does not fit this harness, goes back
// or brings the frozen full plugin's layout, leaves the earlier set verified
// and the record's bytes as they were. An upgrade that is killed is
// `interrupted-upgrade.test.ts`'s.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  LAUNCHER_ENTRY,
  launcherDirectory,
  launcherRoot,
  staleLauncherFiles,
} from "../../../packages/harness/src/launcher-copy.ts";
import { HOOK_NAMES } from "../../../packages/harness/src/codex-hook.ts";
import { archiveFrozenPlugin } from "./frozen-plugin.ts";
import {
  installFor,
  installMachine,
  type Machine,
  makeMachine,
  programOf,
  runAs,
  scheduleJob,
} from "./jig-fixture.ts";
import { buildName, makeRelease, today } from "./release.ts";
import { releaseWith, startSuite, type Suite, SUITE_TOOLS } from "./suite.ts";

describe.skipIf(
  skipsOnWindows("file-system", "the installed files carry POSIX modes"),
)("jig upgrade in the installed harness", () => {
  let suite: Suite;
  beforeAll(async () => {
    suite = await startSuite();
  }, 600_000);
  afterAll(() => suite?.stop());

  const successor = (name: string, sequence: number) =>
    releaseWith(suite, name, (manifest) => ({ ...manifest, sequence }));

  /** Asserts the earlier set is still the verified one and its record untouched. */
  async function expectEarlierSet(m: Machine, bytes: string) {
    expect(readFileSync(m.recordFile, "utf8")).toBe(bytes);
    const verified = await runAs(suite, m, programOf(m), ["verify"]);
    expectSpawnExit(verified, 0, "verifying the earlier set");
    expect(verified.stdout).toContain("verified");
  }

  test("a signed successor moves the record, the gc job, the command's launcher copy and the Codex hook together", async () => {
    const m = makeMachine(suite, "success");
    await installMachine(suite, m, suite.release, [
      "--bun",
      m.bun,
      "--dependencies",
      "node_modules",
    ]);
    await scheduleJob(m);
    const before = m.record();
    expect(readFileSync(m.crontab, "utf8")).toContain(before.harness.path);
    // The earlier machine files are stale: a launcher file and the hook's pointer.
    const launcher = launcherDirectory(m.jigHome);
    const entry = join(launcher, LAUNCHER_ENTRY);
    chmodSync(entry, 0o644);
    writeFileSync(entry, "// stale\n");
    const hooks = join(m.home, ".local", "state", "jig", "hooks");
    const hookDir = join(hooks, readdirSync(hooks)[0] as string);
    writeFileSync(join(hookDir, HOOK_NAMES.POINTER), "/stale\n");
    expect(staleLauncherFiles(launcher)).toEqual([LAUNCHER_ENTRY]);

    const release = successor("success-4", 4);
    const ran = await runAs(suite, m, programOf(m), [
      "upgrade",
      "--release",
      release,
      "--json",
    ]);
    expectSpawnExit(ran, 0, "upgrading");
    const report = JSON.parse(ran.stdout) as {
      harness: { before: { sequence: number }; after: { sequence: number } };
      tools: { id: string; pluginRoot: string; program: string }[];
      jobs: { target: string; outcome: string; detail: string }[];
    };
    expect(report.harness.before.sequence).toBe(3);
    expect(report.harness.after.sequence).toBe(4);
    expect(report.tools).toEqual([
      { id: "codex", pluginRoot: m.plugin, program: m.agent },
    ]);
    expect(
      Object.fromEntries(report.jobs.map((j) => [j.target, j.outcome])),
    ).toEqual({
      "jig-gc job": "refreshed",
      "jig-clients job": "skipped",
      // The command and the dispatcher start from one copy, which the first of them wrote.
      "dispatcher entry": "refreshed",
      "jig command": "unchanged",
      "codex turn-budget hook": "refreshed",
    });
    const after = m.record();
    expect(after.sequence).toBe(4);
    expect(after.harness.path).not.toBe(before.harness.path);
    expect(after.trustedKey).toBe(before.trustedKey);
    expect(after.dependencyDirs).toEqual(["node_modules"]);
    expect(readFileSync(m.crontab, "utf8")).toContain(after.harness.path);
    expect(readFileSync(m.crontab, "utf8")).not.toContain(before.harness.path);
    expect(staleLauncherFiles(launcher)).toEqual([]);
    expect(readFileSync(join(hookDir, HOOK_NAMES.POINTER), "utf8")).toBe(
      `${join(after.plugin.path, "hooks", "turn-budget-guard.ts")}\n`,
    );
    const verified = await runAs(suite, m, after.harness.path, ["verify"]);
    expectSpawnExit(verified, 0, "verifying the successor");
    // The same release again repairs and refreshes nothing further.
    const again = await runAs(suite, m, after.harness.path, [
      "upgrade",
      "--release",
      release,
      "--json",
    ]);
    expectSpawnExit(again, 0, "repairing with the same release");
    expect(
      JSON.parse(again.stdout).jobs.map((j: { outcome: string }) => j.outcome),
    ).toEqual(["unchanged", "skipped", "unchanged", "unchanged", "unchanged"]);
  });

  test("a successor whose launcher differs brings its own launcher and leaves one copy in use", async () => {
    const m = makeMachine(suite, "new-launcher");
    await installMachine(suite, m);
    const earlier = launcherDirectory(m.jigHome);
    const entry = (directory: string) =>
      readFileSync(join(directory, LAUNCHER_ENTRY), "utf8");
    const [from, to] = [
      "The launcher of the standalone harness",
      "The next launcher of the standalone harness",
    ];
    expect(entry(earlier)).toContain(from);
    const release = join(suite.scratch, "releases", "new-launcher-4");
    await makeRelease({
      root: resolve(import.meta.dir, "..", "..", ".."),
      out: release,
      key: suite.key,
      sequence: 4,
      date: today(),
      plugin: suite.pluginRoot,
      tools: SUITE_TOOLS,
      edit: (bundle) => {
        expect(bundle).toContain(from);
        return bundle.replaceAll(from, to);
      },
    });

    const ran = await runAs(suite, m, programOf(m), [
      "upgrade",
      "--release",
      release,
    ]);
    expectSpawnExit(ran, 0, "upgrading to a changed launcher");
    expect(ran.stdout).toContain("jig command: refreshed");
    const script = readFileSync(m.command, "utf8");
    const used = /'([^']+)\/plugin\/runtime\/standalone-harness\.ts'/.exec(
      script,
    )?.[1];
    if (used === undefined) throw new Error(`no launcher in ${script}`);
    expect(used).not.toBe(earlier);
    expect(entry(used)).toContain(to);

    // The command starts the successor through it, whose doctor finds it current.
    const checked = await runAs(
      suite,
      m,
      "/bin/sh",
      [m.command, "doctor", "--json"],
      {},
      m.work,
    );
    const { checks } = JSON.parse(checked.stdout) as {
      checks: { id: string; status: string; detail: string }[];
    };
    for (const id of ["harness", "command", "codex-hook"])
      expect(checks.find((check) => check.id === id)).toMatchObject({
        status: "pass",
      });
    // The copy an earlier start may still read stays through an identical refresh.
    expect(readdirSync(launcherRoot(m.jigHome)).sort()).toEqual(
      [earlier, used].map((path) => basename(path)).sort(),
    );
    expectSpawnExit(
      await runAs(suite, m, programOf(m), ["upgrade", "--release", release]),
      0,
    );
    expect(readdirSync(launcherRoot(m.jigHome)).sort()).toEqual(
      [earlier, used].map((path) => basename(path)).sort(),
    );
  }, 300_000);

  test("upgrade reports an inaccessible scheduler when it cannot refresh an existing job", async () => {
    const m = makeMachine(suite, "scheduler-inaccessible");
    await installMachine(suite, m);
    await scheduleJob(m);
    const installedJob = readFileSync(m.crontab, "utf8");
    const release = successor("scheduler-inaccessible-4", 4);
    const ran = await runAs(
      suite,
      m,
      programOf(m),
      ["upgrade", "--release", release],
      {
        PATH: join(m.home, "nothing"),
      },
    );
    expectSpawnExit(ran, 1);
    expect(ran.stderr).toContain("jig-gc job: failed");
    expect(readFileSync(m.crontab, "utf8")).toBe(installedJob);
    expect(m.record().sequence).toBe(4);
  });

  test("upgrade refuses a changed recorded executable and keeps the existing record", async () => {
    const m = makeMachine(suite, "changed-program");
    await installMachine(suite, m);
    const before = readFileSync(m.recordFile, "utf8");
    writeFileSync(m.agent, `${readFileSync(m.agent, "utf8")}\n# changed\n`);
    const release = successor("changed-program-4", 4);
    const ran = await runAs(suite, m, programOf(m), [
      "upgrade",
      "--release",
      release,
    ]);
    expectSpawnExit(ran, 4);
    expect(ran.stderr).toContain("codex");
    expect(readFileSync(m.recordFile, "utf8")).toBe(before);
  });

  test("a release signed by another key, and one with a lower sequence, are refused with the earlier set in force", async () => {
    const m = makeMachine(suite, "refused");
    await installMachine(suite, m);
    const bytes = readFileSync(m.recordFile, "utf8");
    const other = generateKeyPairSync("ed25519").privateKey;
    const signedElsewhere = releaseWith(
      suite,
      "other-key",
      (manifest) => ({ ...manifest, sequence: 9 }),
      other,
    );
    const foreign = await runAs(suite, m, programOf(m), [
      "upgrade",
      "--release",
      signedElsewhere,
    ]);
    expectSpawnExit(foreign, 4, "a release signed by another key");
    expect(foreign.stderr).toContain("version-incompatible");
    await expectEarlierSet(m, bytes);
    const lower = await runAs(suite, m, programOf(m), [
      "upgrade",
      "--release",
      successor("lower", 2),
    ]);
    expectSpawnExit(lower, 4, "a release with a lower sequence");
    expect(lower.stderr).toContain("not newer");
    await expectEarlierSet(m, bytes);
  });

  test("a tampered release and one this harness does not fit are refused with the earlier set in force", async () => {
    const m = makeMachine(suite, "unfit");
    await installMachine(suite, m);
    const bytes = readFileSync(m.recordFile, "utf8");
    const versions = readdirSync(join(m.jigHome, "harness")).sort();
    const altered = successor("altered-manifest", 4);
    const manifest = join(altered, "manifest.json");
    writeFileSync(
      manifest,
      readFileSync(manifest, "utf8").replace('"sequence":4', '"sequence":5'),
    );
    const swapped = successor("swapped-program", 4);
    const program = join(swapped, buildName());
    // Removed first: the file is a link to the suite's own program.
    rmSync(program);
    writeFileSync(program, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const cases: readonly (readonly [string, string])[] = [
      [altered, "the release manifest's signature is wrong"],
      [swapped, "is not the build it signs"],
      [
        releaseWith(suite, "next-protocol", (from) => ({
          ...from,
          sequence: 4,
          protocolVersion: 2,
        })),
        "the release speaks protocol 2, this harness 1",
      ],
    ];
    for (const [release, reason] of cases) {
      const ran = await runAs(suite, m, programOf(m), [
        "upgrade",
        "--release",
        release,
      ]);
      expectSpawnExit(ran, 4, reason);
      expect(ran.stderr).toContain(reason);
      await expectEarlierSet(m, bytes);
      expect(readdirSync(join(m.jigHome, "harness")).sort()).toEqual(versions);
    }
  });

  test("the earlier release cannot come back through the program an upgrade kept", async () => {
    const m = makeMachine(suite, "back");
    await installMachine(suite, m);
    const earlier = programOf(m);
    // Another program, so that only the record tells which of the two is in force.
    const release = join(suite.scratch, "releases", "back-4");
    await makeRelease({
      root: resolve(import.meta.dir, "..", "..", ".."),
      out: release,
      key: suite.key,
      sequence: 4,
      date: today(),
      plugin: suite.pluginRoot,
      tools: SUITE_TOOLS,
      edit: (bundle) => `${bundle}\nglobalThis.name = "the next build";\n`,
    });
    expectSpawnExit(
      await runAs(suite, m, earlier, ["upgrade", "--release", release]),
      0,
      "upgrading",
    );
    const bytes = readFileSync(m.recordFile, "utf8");
    expect(existsSync(earlier)).toBe(true);
    expect(readFileSync(earlier).equals(readFileSync(programOf(m)))).toBe(
      false,
    );
    // The kept program may not run the set or upgrade it. An install takes any
    // program, so there the record's sequence is what refuses the way back.
    for (const [args, reason] of [
      [["verify"], "the running harness is not the installed one"],
      [
        ["upgrade", "--release", suite.release],
        "the running harness is not the installed one",
      ],
      [
        installFor(suite, m, suite.release),
        "release 3 is not newer than the installed release 4",
      ],
    ] as const) {
      const ran = await runAs(suite, m, earlier, args);
      expectSpawnExit(ran, 4, args[0]);
      expect(ran.stderr).toContain(reason);
      await expectEarlierSet(m, bytes);
    }
  }, 300_000);

  test("the frozen full plugin's layout is refused where an upgrade names it, and stops nothing where a marketplace brings it back", async () => {
    const m = makeMachine(suite, "full-layout");
    await installMachine(suite, m);
    const bytes = readFileSync(m.recordFile, "utf8");
    archiveFrozenPlugin(suite.scratch);
    const full = join(suite.scratch, "frozen", "plugin");
    // What tells the layouts apart: the full plugin has a command of its own and no launcher.
    expect(existsSync(join(full, "jig.ts"))).toBe(true);
    expect(existsSync(join(full, "runtime", "standalone-harness.ts"))).toBe(
      false,
    );
    const refused = async (args: readonly string[], what: string) => {
      const ran = await runAs(suite, m, programOf(m), args);
      expectSpawnExit(ran, 4, what);
      expect(ran.stderr).toContain("is not the one tested with this harness");
      await expectEarlierSet(m, bytes);
    };
    const upgrade = ["upgrade", "--release", successor("full-layout-4", 4)];
    await refused(
      [...upgrade, "--tool", `codex=${full},${m.agent}`],
      "an upgrade that names the full plugin",
    );
    // A marketplace that moves the plugin's folder back to the full layout.
    rmSync(m.plugin, { recursive: true });
    cpSync(full, m.plugin, { recursive: true });
    const ran = await runAs(suite, m, programOf(m), upgrade);
    expectSpawnExit(ran, 0, "an upgrade over the full plugin");
    expect(m.record().sequence).toBe(4);
    const managed = ["verify", "--managed"];
    expectSpawnExit(await runAs(suite, m, programOf(m), managed), 0);
  });

  test("an upgrade refuses a non-regular release program before changing the record", async () => {
    const m = makeMachine(suite, "release-directory");
    await installMachine(suite, m);
    const bytes = readFileSync(m.recordFile, "utf8");
    const release = successor("release-directory-4", 4);
    const build = join(release, buildName());
    rmSync(build);
    mkdirSync(build);
    const ran = await runAs(suite, m, programOf(m), [
      "upgrade",
      "--release",
      release,
    ]);
    expectSpawnExit(ran, 4);
    expect(ran.stderr).toContain("not a regular file");
    await expectEarlierSet(m, bytes);
  });
});
