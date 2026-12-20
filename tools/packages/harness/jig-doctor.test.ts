// Scope: the checks of `jig doctor` beside the installed set: the repository's
// configuration fit, run by the compiled harness from a whole verified
// plugin; the Bun the `jig` command names; and Claude Code's project- and
// local-scope installs. Each fails with what fixes it and exit 1, not the 4 of
// a set that is not the tested one.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { scopesCheck } from "../../../packages/harness/src/doctor-command.ts";
import type { InstallationRecord } from "../../../packages/harness/src/record.ts";
import {
  installMachine,
  makeMachine,
  programOf,
  runAs,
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
    suite = await startSuite(["plugin"]);
  }, 600_000);
  afterAll(() => suite?.stop());

  test("the configuration fit is read by the verified plugin's own check, and an error in it fails with exit 1", async () => {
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
    expect(check?.fix).toContain(`--bun ${bun}`);
  }, 120_000);
});

describe.skipIf(
  skipsOnWindows("file-system", "the stand-in agent tool is a POSIX script"),
)("Claude Code's project- and local-scope installs", () => {
  let scratch: string;
  beforeAll(() => {
    scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-scopes-")));
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  /** The check over a Claude Code that lists `scoped` beside a user-scope 2.0.0. */
  function check(scoped: readonly Record<string, unknown>[]) {
    const list = join(scratch, "list.json");
    const user = {
      id: "jig@jig",
      scope: "user",
      version: "2.0.0",
      enabled: true,
    };
    writeFileSync(list, JSON.stringify([user, ...scoped]));
    const program = join(scratch, "claude");
    writeFileSync(program, `#!/bin/sh\ncat '${list}'\n`);
    chmodSync(program, 0o755);
    const tools = [{ id: "claude-code", program, pluginRoot: scratch }];
    return scopesCheck({ tools } as unknown as InstallationRecord);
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
