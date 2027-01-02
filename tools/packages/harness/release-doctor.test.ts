// Scope: what `jig doctor` says of a whole release: the plugin and the
// dispatcher that work from a hub starts, and the copy of the plugin that an
// agent tool loads, which a marketplace may have updated by itself.
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { type SwitchMachine, switchMachine } from "./switch-fixture.ts";

interface Check {
  readonly id: string;
  readonly status: string;
  readonly detail: string;
  readonly fix?: string;
}

describe.skipIf(
  skipsOnWindows("file-system", "the installed files carry POSIX modes"),
)("the doctor of a whole release", () => {
  let m: SwitchMachine;
  afterEach(() => m?.[Symbol.dispose]());

  /** A machine on release 2 whose agent tool loads the copy in `folder`. */
  async function loading(folder: string) {
    m = switchMachine();
    expectSpawnExit(await m.install(m.makeRelease("two", 2)), 0);
    writeFileSync(
      m.plugins,
      JSON.stringify([
        {
          id: "jig@jig",
          scope: "user",
          version: "0.500.0",
          enabled: true,
          installPath: m.at("agent", folder),
        },
      ]),
    );
  }

  async function checks() {
    const ran = await m.jig(["doctor", "--json"]);
    const all = (JSON.parse(ran.stdout) as { checks: Check[] }).checks;
    return {
      ran,
      of: (id: string) => all.find((check) => check.id === id),
    };
  }

  /** What a marketplace leaves: a newer copy beside the recorded one. */
  function newerCopy(requires: readonly string[]) {
    cpSync(m.ownCopy, m.at("agent", "newer"), { recursive: true });
    writeFileSync(m.at("agent", "newer", "release.txt"), "a newer plugin\n");
    writeFileSync(
      m.at("agent", "newer", "runtime", "operations.json"),
      JSON.stringify({ requires }),
    );
  }

  test("names the release's own plugin and dispatcher, and the tested copy of the tool", async () => {
    await loading("plugin");
    const { of } = await checks();
    expect(of("release:plugin")).toMatchObject({ status: "pass" });
    expect(of("release:dispatcher")).toMatchObject({ status: "pass" });
    expect(of("plugin:claude-code")).toMatchObject({
      status: "pass",
      detail: `${m.ownCopy}, the copy claude-code loads`,
    });
  });

  test("a copy that a marketplace updated by itself passes while the release offers what it needs", async () => {
    await loading("newer");
    newerCopy(["harness.handshake"]);
    const { ran, of } = await checks();
    expectSpawnExitNot(ran, 4);
    expect(of("plugin:claude-code")).toMatchObject({ status: "pass" });
    expect(of("plugin:claude-code")?.detail).toContain("not the one");
    expectSpawnExit(await m.jig(["verify", "--managed"]), 0);
  });

  test("a later copy may need as much as this repository's own plugin does", async () => {
    await loading("newer");
    const needs = join(
      import.meta.dir,
      "../../../plugin/runtime/operations.json",
    );
    newerCopy(JSON.parse(readFileSync(needs, "utf8")).requires);
    const { of } = await checks();
    expect(of("plugin:claude-code")).toMatchObject({
      status: "pass",
      detail: expect.stringContaining("needs nothing the release lacks"),
    });
  });

  test("a copy behind a link is the folder it leads to", async () => {
    await loading("linked");
    symlinkSync(m.ownCopy, m.at("agent", "linked"));
    const { of } = await checks();
    expect(of("plugin:claude-code")).toMatchObject({
      status: "pass",
      detail: `${m.at("agent", "linked")}, the copy claude-code loads`,
    });
  });

  test("a copy that needs more than the release offers names the one command to run", async () => {
    await loading("newer");
    newerCopy(["harness.handshake", "harness.of-tomorrow"]);
    const { ran, of } = await checks();
    expectSpawnExit(ran, 4);
    expect(of("plugin:claude-code")).toMatchObject({
      status: "fail",
      fix: "jig upgrade --release <release folder>",
    });
    expect(of("plugin:claude-code")?.detail).toContain("harness.of-tomorrow");
    expect(ran.stderr).toBe(
      "jig: to repair: jig upgrade --release <release folder>\n",
    );
  });

  test("a copy that does not say what it needs fails", async () => {
    await loading("newer");
    newerCopy([]);
    rmSync(m.at("agent", "newer", "runtime", "operations.json"));
    const { ran, of } = await checks();
    expectSpawnExit(ran, 4);
    expect(of("plugin:claude-code")).toMatchObject({ status: "fail" });
  });

  test.each([
    ["plugin", "release.txt"],
    ["dispatcher", "main.js"],
  ] as const)(
    "a changed file in the release's own %s fails",
    async (part, name) => {
      await loading("plugin");
      const file = join(m.record()[part].path, name);
      chmodSync(file, 0o600);
      writeFileSync(file, "// changed\n");
      const { ran, of } = await checks();
      expectSpawnExit(ran, 4);
      expect(of(`release:${part}`)).toMatchObject({ status: "fail" });
    },
  );
});
