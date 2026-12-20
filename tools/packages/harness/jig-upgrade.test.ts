// Scope: `jig upgrade` from the compiled harness, installed outside this
// checkout: a signed successor moves the record, the gc job, the `jig`
// command's launcher copy and the Codex hook together; a successor that is
// refused or an upgrade that is interrupted before the record is renamed
// leaves the earlier set verified and the record's bytes as they were.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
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
import {
  installMachine,
  type Machine,
  makeMachine,
  programOf,
  runAs,
  scheduleJob,
} from "./jig-fixture.ts";
import { buildName, makeRelease } from "./release.ts";
import { releaseWith, startSuite, type Suite } from "./suite.ts";

/** Polls until `found` returns a value, or the deadline passes. */
async function until<T>(found: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const value = found();
    if (value !== undefined) return value;
    await Bun.sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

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
      "jig command": "refreshed",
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
      `${join(m.plugin, "hooks", "turn-budget-guard.ts")}\n`,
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
    ).toEqual(["unchanged", "unchanged", "unchanged"]);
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
      tools: suite.manifest.tools,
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
    // The copy an earlier start may still read goes with the next refresh.
    expect(readdirSync(launcherRoot(m.jigHome)).sort()).toEqual(
      [earlier, used].map((path) => basename(path)).sort(),
    );
    expectSpawnExit(
      await runAs(suite, m, programOf(m), ["upgrade", "--release", release]),
      0,
    );
    expect(readdirSync(launcherRoot(m.jigHome))).toEqual([basename(used)]);
  }, 300_000);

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

  test("an upgrade interrupted before the record is renamed leaves the earlier set verified", async () => {
    const m = makeMachine(suite, "interrupted");
    await installMachine(suite, m);
    const bytes = readFileSync(m.recordFile, "utf8");
    // The successor's program is a pipe nobody writes to: copying it blocks.
    const release = successor("interrupted-4", 4);
    rmSync(join(release, buildName()));
    expectSpawnExit(
      Bun.spawnSync(["mkfifo", join(release, buildName())], {
        stdout: "pipe",
        stderr: "pipe",
      }),
      0,
      "making the pipe",
    );
    const harnessDir = join(m.jigHome, "harness");
    const child = Bun.spawn([programOf(m), "upgrade", "--release", release], {
      cwd: suite.checkout,
      env: m.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    await until(
      () =>
        readdirSync(harnessDir).some((name) => name.startsWith(".staging-"))
          ? true
          : undefined,
      "the upgrade to stage the release",
    );
    child.kill("SIGKILL");
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
    await expectEarlierSet(m, bytes);
    // The interrupted install left its lock: the next one says so and changes nothing.
    const lock = join(harnessDir, "install.lock");
    expect(existsSync(lock)).toBe(true);
    const next = successor("after-4", 4);
    const blocked = await runAs(suite, m, programOf(m), [
      "upgrade",
      "--release",
      next,
    ]);
    expectSpawnExit(blocked, 1, "an upgrade over a stale lock");
    expect(blocked.stderr).toContain("interrupted");
    await expectEarlierSet(m, bytes);
    rmSync(lock);
    const finished = await runAs(suite, m, programOf(m), [
      "upgrade",
      "--release",
      next,
    ]);
    expectSpawnExit(finished, 0, "an upgrade after the lock is removed");
    expect(m.record().sequence).toBe(4);
    expect(
      readdirSync(harnessDir).filter((name) => name.startsWith(".staging-")),
    ).toEqual([]);
  });
});
