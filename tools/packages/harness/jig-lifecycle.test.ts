// Scope: what `jig status`, `jig receipts` and `jig uninstall` do from the
// compiled harness, installed outside this checkout. The first two print what
// the frozen plugin prints on the same machine; uninstall previews, then
// removes the gc job, the command, the Codex hook and the installed set.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { launcherDirectory } from "../../../packages/harness/src/launcher-copy.ts";
import { archiveFrozenPlugin, type FrozenPlugin } from "./frozen-plugin.ts";
import {
  installMachine,
  type Machine,
  makeMachine,
  programOf,
  runAs,
  scheduleJob,
} from "./jig-fixture.ts";
import { startSuite, type Suite } from "./suite.ts";

/** The file name that marks the Codex hook entry as Jig's. */
const HOOK_SHIM = "codex-turn-budget-guard.ts";

describe.skipIf(
  skipsOnWindows("file-system", "the scheduler and the fixtures are POSIX"),
)("what the installed harness's lifecycle verbs do", () => {
  let suite: Suite;
  let frozen: FrozenPlugin;
  let m: Machine;

  beforeAll(async () => {
    suite = await startSuite();
    frozen = archiveFrozenPlugin(suite.scratch);
    m = makeMachine(suite, "lifecycle");
    await installMachine(suite, m);
  }, 600_000);
  afterAll(() => suite?.stop());

  const run = (args: string[]) =>
    runAs(suite, m, programOf(m), args, {}, m.repo);

  /** Asserts the harness and the frozen plugin answer `args` alike on this machine, and returns the answer. */
  async function alike(args: string[]): Promise<string> {
    const after = await run(args);
    const before = frozen.run(args, m.repo, m.env);
    expect(after).toEqual(before);
    return after.stdout;
  }

  test("status and receipts answer as the frozen plugin does before a job, with one and after a run", async () => {
    expect(await alike(["status", "gc"])).toContain("not installed");
    await alike(["status", "gc", "--json"]);
    expect((await alike(["receipts", "gc"])).trim()).toBe("");

    await scheduleJob(m);
    expect(JSON.parse(await alike(["status", "gc", "--json"]))).toMatchObject([
      { component: "gc", installed: true, lastRun: null },
    ]);

    expectSpawnExit(await run(["gc", "--kind", "tool-state"]), 0, "a run");
    const [receipt] = (await alike(["receipts", "gc"])).trim().split("\n");
    if (!receipt) throw new Error("the run left no receipt");
    const { runId } = JSON.parse(readFileSync(receipt, "utf8"));
    expect(JSON.parse(await alike(["receipts", "gc", runId]))).toMatchObject({
      runId,
    });
    expect(
      JSON.parse(await alike(["status", "gc", "--json"]))[0].lastRun.runId,
    ).toBe(runId);
    const missing = await run(["receipts", "gc", "no-such-run"]);
    expectSpawnExit(missing, 2, "a run that has no receipt");
  }, 120_000);

  test("uninstall under another Jig home leaves this home's job, command and hook", async () => {
    const before = readFileSync(m.crontab, "utf8");
    const ran = await runAs(
      suite,
      m,
      programOf(m),
      ["uninstall", "--machine", "--yes"],
      { JIG_HOME: join(m.home, "trial-jig") },
      m.repo,
    );
    expectSpawnExit(ran, 0, "a trial uninstall");
    expect(ran.stdout).toContain("the job belongs to another Jig home");
    expect(readFileSync(m.crontab, "utf8")).toBe(before);
    expect(existsSync(m.command)).toBe(true);
    expect(existsSync(join(m.codexHome, "hooks.json"))).toBe(true);
  }, 120_000);

  test("uninstall under another Jig home leaves a job whose home cannot be read, and fails", async () => {
    const before = readFileSync(m.crontab, "utf8");
    // A hand-edited line: the marker is there, the environment it named is not.
    const edited = `0 4 * * * ${programOf(m)} gc --scheduled # jig-gc\n`;
    writeFileSync(m.crontab, edited);
    try {
      const ran = await runAs(
        suite,
        m,
        programOf(m),
        ["uninstall", "--machine", "--yes"],
        { JIG_HOME: join(m.home, "trial-jig") },
        m.repo,
      );
      expectSpawnExit(ran, 1, "a trial uninstall over an unreadable job");
      expect(ran.stdout).toContain("cannot be read, so it stays");
      expect(readFileSync(m.crontab, "utf8")).toBe(edited);
    } finally {
      writeFileSync(m.crontab, before);
    }
  }, 120_000);

  test("an uninstall that cannot take the lock on the machine files changes nothing", async () => {
    const locks = join(m.home, ".local", "state", "jig", "gc-locks", "install");
    const writer = join(locks, "writer");
    mkdirSync(locks, { recursive: true });
    // This test's own process holds it, in the form that names a bare pid.
    writeFileSync(writer, String(process.pid));
    try {
      const jobs = readFileSync(m.crontab, "utf8");
      const ran = await run(["uninstall", "--machine", "--yes"]);
      expectSpawnExit(ran, 1, "an uninstall while an install holds the lock");
      expect(ran.stderr).toContain("cannot be taken out of force");
      expect(ran.stderr).toContain("another collection holds");
      expect(ran.stdout).toBe("");
      expect(existsSync(m.command)).toBe(true);
      expect(readFileSync(m.crontab, "utf8")).toBe(jobs);
      expectSpawnExit(await run(["verify"]), 0, "jig verify afterwards");
    } finally {
      rmSync(writer, { force: true });
    }
  }, 120_000);

  test("uninstall on a machine without a scheduler still removes the command and the hook", async () => {
    const bare = makeMachine(suite, "no-scheduler");
    await installMachine(suite, bare);
    const ran = await runAs(
      suite,
      bare,
      programOf(bare),
      ["uninstall", "--machine", "--yes"],
      { PATH: join(bare.home, "nothing") },
      bare.work,
    );
    expectSpawnExit(ran, 1, "uninstalling without a scheduler");
    expect(ran.stdout).toContain("no scheduler on this machine");
    expect(existsSync(bare.command)).toBe(false);
  }, 120_000);

  test("uninstall previews, then removes the job, the command, the hook and the installed set", async () => {
    const hook = join(m.codexHome, "hooks.json");
    const program = programOf(m);
    const job = () => readFileSync(m.crontab, "utf8");
    expect(job()).toContain(program);
    expect(existsSync(m.command)).toBe(true);
    expect(readFileSync(hook, "utf8")).toContain(HOOK_SHIM);

    const without = await run(["uninstall"]);
    expectSpawnExit(without, 0);
    const preview = await run(["uninstall", "--machine"]);
    expectSpawnExit(preview, 0);
    expect(preview.stdout).toContain("Repeat with --yes");
    expect(job()).toContain(program);
    expect(existsSync(m.command)).toBe(true);
    expect(readFileSync(hook, "utf8")).toContain(HOOK_SHIM);

    expectSpawnExit(await run(["uninstall", "--machine", "--yes"]), 0);
    expect(job()).not.toContain(program);
    expect(existsSync(m.command)).toBe(false);
    expect(existsSync(launcherDirectory(m.jigHome))).toBe(false);
    expect(
      existsSync(hook) && readFileSync(hook, "utf8").includes(HOOK_SHIM),
    ).toBe(false);

    expect(existsSync(join(m.jigHome, "harness"))).toBe(false);
  }, 120_000);
});
