// Scope: the checks of `jig doctor` beside the installed set: the repository's
// configuration fit, run by the compiled harness from a whole verified
// plugin; the Bun the `jig` command names; and Claude Code's project- and
// local-scope installs. Each fails with what fixes it and exit 1, not the 4 of
// a set that is not the tested one.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { scopesCheck } from "../../../packages/harness/src/doctor-command.ts";
import type { InstallationRecord } from "../../../packages/harness/src/record.ts";
import { buildName } from "./release.ts";
import {
  installFor,
  installMachine,
  type Machine,
  makeMachine,
  programOf,
  runAs,
  scheduleJob,
} from "./jig-fixture.ts";
import { startSuite, type Suite } from "./suite.ts";

interface Check {
  id: string;
  status: string;
  detail: string;
  fix?: string;
}

describe.skipIf(
  skipsOnWindows("file-system", "the installed files carry POSIX modes"),
)("the doctor's checks beside the installed set", () => {
  let suite: Suite;
  beforeAll(async () => {
    suite = await startSuite();
  }, 600_000);
  afterAll(() => suite?.stop());

  test("the bundled audit checks configuration fit against the verified plugin, and an error in it fails with exit 1", async () => {
    const m = makeMachine(suite, "config-fit");
    await installMachine(suite, m);
    expectSpawnExit(
      Bun.spawnSync(["git", "init", "-q", "-b", "main", m.repo], {
        stdout: "pipe",
        stderr: "pipe",
      }),
      0,
    );
    const file = join(m.repo, ".config", "jig.yaml");
    mkdirSync(join(m.repo, ".config"));
    const fit = async (config: string) => {
      writeFileSync(file, config);
      const ran = await runAs(
        suite,
        m,
        programOf(m),
        ["doctor", "--json"],
        {},
        m.repo,
      );
      const { checks } = JSON.parse(ran.stdout) as { checks: Check[] };
      return { ran, check: checks.find((c) => c.id === "config-fit") };
    };

    const good = await fit("gc: {kinds: [tool-state]}\n");
    expect(good.check).toMatchObject({ status: "pass" });
    expect(good.check?.detail).toContain("no errors");

    const audit = await runAs(
      suite,
      m,
      m.command,
      ["skill", "audit", "config-fit", "--offline", "--json"],
      {},
      m.repo,
    );
    expectSpawnExit(
      audit,
      0,
      "running the audit through the installed command",
    );
    expect(JSON.parse(audit.stdout)).toMatchObject({ configured: true });

    const bad = await fit("autonomy:\n  level: nonsense\n");
    expectSpawnExit(bad.ran, 1, "doctor over a configuration error");
    expect(bad.check).toMatchObject({ status: "fail" });
    expect(bad.check?.detail).toContain("config/");
    expect(bad.check?.detail).toContain("autonomy");
    expect(bad.check?.detail).not.toContain("did not complete");
  }, 240_000);

  test("a jig command whose Bun is gone fails the bun check, naming the install that writes it again", async () => {
    const m = makeMachine(suite, "bun-gone");
    const bun = join(m.home, "own-bun");
    symlinkSync(m.bun, bun);
    await installMachine(suite, m, suite.release, ["--bun", bun]);
    rmSync(bun);
    const ran = await runAs(
      suite,
      m,
      programOf(m),
      ["doctor", "--json"],
      {},
      m.work,
    );
    expectSpawnExit(ran, 1, "doctor over a command without its Bun");
    const { checks } = JSON.parse(ran.stdout) as { checks: Check[] };
    const check = checks.find((c) => c.id === "bun");
    expect(check).toMatchObject({ status: "fail" });
    expect(check?.detail).toContain(bun);
    // The fix asks for another Bun: an install refuses the one that is gone.
    expect(check?.fix).toContain("--bun <the absolute path of Bun");
    expect(check?.fix).not.toContain(bun);
  }, 120_000);

  const checksOf = async (m: Machine) => {
    const ran = await runAs(
      suite,
      m,
      programOf(m),
      ["doctor", "--json"],
      {},
      m.work,
    );
    const { checks } = JSON.parse(ran.stdout) as { checks: Check[] };
    return { ran, of: (id: string) => checks.find((c) => c.id === id) };
  };

  test("doctor reports an unprobed interpreter without marking its version verified", async () => {
    const m = makeMachine(suite, "wrapper-interpreter");
    await installMachine(suite, m);
    const { of } = await checksOf(m);
    expect(of("bun")).toMatchObject({ status: "skip" });
    expect(of("bun")?.detail).toContain("version not verified");
  });

  test("doctor diagnoses a changed wrapper without probing its interpreter", async () => {
    const m = makeMachine(suite, "wrapper-changed");
    await installMachine(suite, m);
    writeFileSync(m.command, `${readFileSync(m.command, "utf8")}\n# changed\n`);
    const { ran, of } = await checksOf(m);
    expectSpawnExit(ran, 1);
    expect(of("command")).toMatchObject({ status: "fail" });
    expect(of("bun")).toMatchObject({ status: "skip" });
  });

  test("an agent program that is not the recorded one answers 4 and is never run", async () => {
    const m = makeMachine(suite, "agent-replaced");
    await installMachine(suite, m);
    const ranFile = join(m.home, "replaced-ran");
    writeFileSync(m.agent, `#!/bin/sh\ntouch '${ranFile}'\necho '{}'\n`);
    const { ran, of } = await checksOf(m);
    expectSpawnExit(ran, 4, "doctor over a replaced agent program");
    expect(of("program:codex")).toMatchObject({ status: "fail" });
    expect(of("plugin:codex")).toMatchObject({ status: "skip" });
    expect(existsSync(ranFile)).toBe(false);
  }, 120_000);

  test("a command file that cannot be read is a failed check, beside every other one", async () => {
    const m = makeMachine(suite, "unreadable-command");
    await installMachine(suite, m);
    // A symbolic link loop in its place cannot be followed, whoever asks.
    const bin = dirname(m.command);
    rmSync(bin, { recursive: true });
    symlinkSync(bin, bin);
    const { ran, of } = await checksOf(m);
    expectSpawnExit(ran, 1, "doctor over an unreadable command");
    expect(of("command")).toMatchObject({ status: "fail" });
    expect(of("command")?.detail).toContain("cannot be read");
    expect(of("harness")).toMatchObject({ status: "pass" });
  }, 120_000);

  test("a trial install beside the user's own leaves the user's command out of its checks", async () => {
    const m = makeMachine(suite, "trial-doctor");
    await installMachine(suite, m);
    const trial = { JIG_HOME: join(m.home, "trial-jig") };
    expectSpawnExit(
      await runAs(
        suite,
        m,
        join(suite.release, buildName()),
        installFor(suite, m, suite.release),
        trial,
      ),
      0,
      "a trial install",
    );
    const ran = await runAs(
      suite,
      m,
      programOf(m),
      ["doctor", "--json"],
      trial,
      m.work,
    );
    const { checks } = JSON.parse(ran.stdout) as { checks: Check[] };
    const of = (id: string) => checks.find((c) => c.id === id);
    expect(of("command")).toMatchObject({ status: "skip" });
    expect(of("command")?.detail).toContain("another Jig home");
    expect(of("bun")).toMatchObject({ status: "skip" });
  }, 120_000);

  test("a Codex hook that was changed, and a job that runs another harness, each fail", async () => {
    const m = makeMachine(suite, "stale-files");
    await installMachine(suite, m);
    await scheduleJob(m);
    const healthy = await checksOf(m);
    expect(healthy.of("codex-hook")).toMatchObject({ status: "pass" });
    expect(healthy.of("gc:program")).toMatchObject({ status: "pass" });
    writeFileSync(join(m.codexHome, "hooks.json"), "{}\n");
    writeFileSync(
      m.crontab,
      readFileSync(m.crontab, "utf8").replaceAll(programOf(m), "/bin/sh"),
    );
    const { ran, of } = await checksOf(m);
    expectSpawnExit(ran, 1, "doctor over stale machine files");
    expect(of("codex-hook")?.detail).toContain("hooks.json");
    expect(of("codex-hook")?.fix).toContain("upgrade --release");
    expect(of("gc:program")?.detail).toContain("not the installed harness");
  }, 120_000);
});

describe.skipIf(
  skipsOnWindows("file-system", "the stand-in agent tool is a POSIX script"),
)("Claude Code's project- and local-scope installs", () => {
  let scratch: string;
  /** What each call of the stand-in found in the variable that keeps it quiet. */
  let asked: string;
  beforeAll(() => {
    scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-scopes-")));
    asked = join(scratch, "asked");
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  /** The check over a Claude Code that lists `scoped` beside a user-scope 2.0.0. */
  function check(scoped: readonly Record<string, unknown>[], offline = false) {
    const list = join(scratch, "list.json");
    const user = {
      id: "jig@jig",
      scope: "user",
      version: "2.0.0",
      enabled: true,
    };
    writeFileSync(list, JSON.stringify([user, ...scoped]));
    const program = join(scratch, "claude");
    writeFileSync(
      program,
      `#!/bin/sh\necho "\${CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC-unset}" >> '${asked}'\ncat '${list}'\n`,
    );
    chmodSync(program, 0o755);
    const tools = [{ id: "claude-code", program, pluginRoot: scratch }];
    return scopesCheck({ tools } as unknown as InstallationRecord, offline);
  }
  const project = (projectPath: string, version: string) => ({
    id: "jig@jig",
    scope: "project",
    version,
    enabled: true,
    projectPath,
  });

  test("none passes, and so does one at the user-scope version", () => {
    expect(check([]).status).toBe("pass");
    expect(check([project(scratch, "2.0.0")]).status).toBe("pass");
  });

  test("offline, each listing asks Claude Code to leave out its own traffic, and otherwise none does", () => {
    const set = process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
    delete process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
    try {
      const asks = (offline: boolean) => {
        rmSync(asked, { force: true });
        expect(check([project(scratch, "2.0.0")], offline).status).toBe("pass");
        return readFileSync(asked, "utf8");
      };
      expect(asks(true)).toBe("1\n1\n");
      expect(asks(false)).toBe("unset\nunset\n");
    } finally {
      if (set !== undefined)
        process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = set;
    }
  });

  test("a stale one and one whose directory is gone fail, each with the command that removes it", () => {
    const gone = join(scratch, "gone");
    const found = check([project(scratch, "1.9.0"), project(gone, "2.0.0")]);
    expect(found.status).toBe("fail");
    expect(found.detail).toContain("older than the user-scope 2.0.0");
    expect(found.detail).toContain("its directory no longer exists");
    const uninstall = `${join(scratch, "claude")} plugin uninstall jig@jig --scope project`;
    expect(found.fix).toBe(
      `in ${scratch}: ${uninstall}; make ${gone} again, then in it: ${uninstall}`,
    );
  });
});
