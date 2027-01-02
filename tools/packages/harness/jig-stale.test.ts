// Scope: a set that is not the tested one is never carried on from. When the
// installed harness is not the one the record names, every command answers exit
// 4 with the reinstall instructions, one typed through the `jig` command on
// PATH included; the earlier set stays in force and the record's bytes do not
// change. The agent tool's own copy of the plugin is no part of that set: a
// marketplace may change it, and `jig doctor` says only whether its skills fit.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  cpSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  codexList,
  installMachine,
  loads,
  type Machine,
  makeMachine,
  programOf,
  runAs,
} from "./jig-fixture.ts";
import { buildName } from "./release.ts";
import { releaseWith, startSuite, type Suite } from "./suite.ts";

const REINSTALL = "install the tested set again";

interface Check {
  id: string;
  status: string;
  detail: string;
}

describe.skipIf(
  skipsOnWindows("file-system", "the installed files carry POSIX modes"),
)("a set that is not the tested one", () => {
  let suite: Suite;
  beforeAll(async () => {
    suite = await startSuite();
  }, 600_000);
  afterAll(() => suite?.stop());

  const next = (name: string) =>
    releaseWith(suite, name, (manifest) => ({ ...manifest, sequence: 4 }));

  const doctor = async (m: Machine, program = programOf(m)) => {
    const ran = await runAs(
      suite,
      m,
      program,
      ["doctor", "--json"],
      {},
      m.work,
    );
    const checks: Check[] =
      ran.stdout === "" ? [] : (JSON.parse(ran.stdout).checks as Check[]);
    return { ran, byId: new Map(checks.map((c) => [c.id, c])) };
  };

  test("a healthy machine's installed-set checks pass and doctor does not answer 4", async () => {
    const m = makeMachine(suite, "healthy");
    await installMachine(suite, m);
    const { ran, byId } = await doctor(m);
    expectSpawnExitNot(ran, 4, "doctor on a healthy machine");
    for (const id of ["harness", "program:codex", "plugin:codex", "command"])
      expect(byId.get(id)?.status, `${id}: ${byId.get(id)?.detail}`).toBe(
        "pass",
      );
    expect(byId.get("bun")).toMatchObject({
      status: "skip",
      detail: expect.stringContaining("version not verified"),
    });
    expect(byId.get("plugin:claude:scopes")?.status).toBe("skip");
    expect(byId.get("config-fit")?.status).toBe("skip");
    // The retired checks have no ids.
    for (const id of byId.keys())
      expect(id).not.toMatch(/^(path:|upgrade$|command:launcher)/);
  });

  test("an upgrade goes ahead over a tool's copy that a marketplace changed in place", async () => {
    const m = makeMachine(suite, "changed-in-place");
    await installMachine(suite, m);
    appendFileSync(join(m.plugin, "runtime", "bunfig.toml"), "# updated\n");
    const ran = await runAs(suite, m, programOf(m), [
      "upgrade",
      "--release",
      next("in-place-4"),
    ]);
    expectSpawnExit(ran, 0, "upgrading over a changed copy");
    expect(m.record().sequence).toBe(4);
    const verified = await runAs(suite, m, programOf(m), [
      "verify",
      "--managed",
    ]);
    expectSpawnExit(verified, 0, "the next set is whole without the copy");
  });

  test("doctor answers 4 when the agent tool loads a later copy whose skills this release cannot serve", async () => {
    const m = makeMachine(suite, "another-folder");
    await installMachine(suite, m);
    const bytes = readFileSync(m.recordFile, "utf8");
    // A marketplace update installs beside the old folder and the tool moves to it.
    const updated = join(m.codexHome, "updated-copy");
    cpSync(m.plugin, updated, { recursive: true });
    const needs = join(updated, "runtime", "operations.json");
    const { requires } = JSON.parse(readFileSync(needs, "utf8"));
    loads(m, "2.0.0", updated);
    writeFileSync(m.list, codexList("2.0.0"));
    // The same needs as the tested copy's: everything still works.
    writeFileSync(join(updated, "release.txt"), "later\n");
    const fits = await doctor(m);
    expectSpawnExitNot(fits.ran, 4, "doctor over a later copy that fits");
    expect(fits.byId.get("plugin:codex")?.status).toBe("pass");
    writeFileSync(
      needs,
      JSON.stringify({ requires: [...requires, "skill.of.tomorrow"] }),
    );
    const { ran, byId } = await doctor(m);
    expectSpawnExit(ran, 4, "doctor over a later copy that does not fit");
    expect(byId.get("harness")?.status).toBe("pass");
    expect(byId.get("plugin:codex")?.status).toBe("fail");
    expect(byId.get("plugin:codex")?.detail).toContain(
      join(m.codexHome, "plugins", "cache", "jig", "jig", "2.0.0"),
    );
    expect(byId.get("plugin:codex")?.detail).toContain("skill.of.tomorrow");
    expect(ran.stderr).toContain("jig upgrade --release");
    expect(readFileSync(m.recordFile, "utf8")).toBe(bytes);
  });

  describe("when the installed program was replaced", () => {
    let m: Machine;
    let bytes: string;
    beforeAll(async () => {
      m = makeMachine(suite, "replaced");
      await installMachine(suite, m);
      bytes = readFileSync(m.recordFile, "utf8");
      // Run from the release's own copy, after the installed one changed.
      const installed = programOf(m);
      const changed = Buffer.concat([
        readFileSync(installed),
        Buffer.from("tampered"),
      ]);
      rmSync(installed);
      writeFileSync(installed, changed, { mode: 0o555 });
    });

    const release = () => join(suite.release, buildName());

    test("upgrade refuses with exit 4 and changes nothing", async () => {
      const ran = await runAs(suite, m, release(), [
        "upgrade",
        "--release",
        next("replaced-4"),
      ]);
      expectSpawnExit(ran, 4, "upgrading from a replaced program");
      expect(ran.stderr).toContain(REINSTALL);
      expect(readFileSync(m.recordFile, "utf8")).toBe(bytes);
    });

    test("doctor fails the harness check and answers 4, skipping the checks that need it", async () => {
      const { ran, byId } = await doctor(m, release());
      expectSpawnExit(ran, 4, "doctor over a replaced program");
      expect(byId.get("harness")?.status).toBe("fail");
      expect(byId.get("program:codex")?.status).toBe("skip");
      expect(byId.get("plugin:codex")?.status).toBe("skip");
      expect(ran.stderr).toContain(REINSTALL);
      expect(readFileSync(m.recordFile, "utf8")).toBe(bytes);
    });

    test("a command typed through the jig command on PATH is stopped with exit 4 before anything runs", async () => {
      expect(existsSync(m.command)).toBe(true);
      const ran = await runAs(
        suite,
        m,
        "/bin/sh",
        [m.command, "gc", "--json"],
        {},
        m.work,
      );
      expectSpawnExit(ran, 4, "a command through the PATH script");
      expect(ran.stdout).toBe("");
      expect(ran.stderr).toContain("version-incompatible");
      expect(ran.stderr).toContain("reinstall");
      expect(readFileSync(m.recordFile, "utf8")).toBe(bytes);
    });
  });
});
