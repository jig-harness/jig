// Scope: `jig uninstall` leaves nothing that an install or an upgrade wrote,
// and stops before anything changes while a program runs from a release.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  contentsOf,
  holdElsewhere,
  type SwitchMachine,
  switchMachine,
} from "./switch-fixture.ts";

const REMOVE = ["uninstall", "--machine", "--yes"];

describe.skipIf(
  skipsOnWindows("file-system", "the installed files carry POSIX modes"),
)("removing a whole installation", () => {
  let m: SwitchMachine;
  afterEach(() => m?.[Symbol.dispose]());

  /** A machine on release 3 that keeps release 2, with the command, the hook and a job. */
  async function upgraded() {
    m = switchMachine();
    for (const folder of [".codex", ".local/bin", ".local/state"])
      mkdirSync(join(m.home, folder), { recursive: true });
    const before = m.contents();
    const bun = ["--bun", process.execPath];
    expectSpawnExit(await m.install(m.makeRelease("two", 2), bun), 0);
    writeFileSync(
      m.crontab,
      `0 3 * * * env JIG_HOME=${m.jigHome} ${m.record().harness.path} clients update --scheduled --prune-days 30 # jig-clients\n`,
    );
    expectSpawnExit(
      await m.jig(["upgrade", "--release", m.makeRelease("three", 3)]),
      0,
    );
    expect(existsSync(join(m.home, ".local", "bin", "jig"))).toBe(true);
    return before;
  }

  test("nothing of an install and an upgrade is left", async () => {
    const before = await upgraded();
    const preview = await m.jig(["uninstall", "--machine"]);
    expectSpawnExit(preview, 0);
    expect(preview.stdout).toContain(`${m.harness} would be removed`);
    expect(existsSync(m.recordFile)).toBe(true);

    const ran = await m.jig(REMOVE);
    expectSpawnExit(ran, 0);
    expect(m.contents()).toEqual(before);
    expect(readFileSync(m.crontab, "utf8")).not.toContain("jig-");
  }, 60_000);

  test("what an operator wrote beside it stays and is named", async () => {
    await upgraded();
    const file = join(m.harness, "registries.json");
    writeFileSync(file, "{}");
    const ran = await m.jig(REMOVE);
    expectSpawnExit(ran, 0);
    expect(ran.stdout).toContain(`no install wrote ${file}`);
    expect(contentsOf(m.harness)).toEqual({
      "registries.json": expect.any(String),
    });
  }, 60_000);

  test("a program that runs from a kept release stops it before anything changes", async () => {
    await upgraded();
    const kept = m.record().kept;
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        "console.log(1); for await (const _ of process.stdin);",
        join(kept?.dispatcher.path ?? "", "main.js"),
      ],
      { stdin: "pipe", stdout: "pipe" },
    );
    await child.stdout.getReader().read();
    const before = m.contents();
    const jobs = readFileSync(m.crontab, "utf8");
    const ran = await m.jig(REMOVE);
    expectSpawnExit(ran, 1);
    expect(ran.stderr).toContain(`process ${child.pid} still runs`);
    expect(m.contents()).toEqual(before);
    expect(readFileSync(m.crontab, "utf8")).toBe(jobs);
    child.stdin.end();
    await child.exited;
    expectSpawnExit(await m.jig(REMOVE), 0);
  }, 60_000);

  test.each([
    ["becomes a program of the release", true],
    ["ends", false],
  ])(
    "a start that read the record just before, and then %s, is waited for",
    async (_, runs) => {
      await upgraded();
      const release = m.record().dispatcher.path;
      // As the service's entry does: it reads the record, and then becomes the dispatcher.
      const starting = Bun.spawn(
        [
          "/bin/sh",
          "-c",
          runs
            ? 'sleep 1.5; exec /bin/sh -c "sleep 60; :" "$(echo "$1" | sed s,/[.]/,/,)"'
            : "sleep 1.5; :",
          join(m.harness, "dispatcher.js"),
          join(release, "main.js").replace(m.harness, `${m.harness}/.`),
        ],
        { stdio: ["ignore", "ignore", "ignore"] },
      );
      try {
        const before = m.contents();
        const jobs = readFileSync(m.crontab, "utf8");
        const ran = await m.jig(REMOVE);
        expectSpawnExit(ran, runs ? 1 : 0);
        if (!runs) return;
        expect(ran.stderr).toContain(`process ${starting.pid} still runs`);
        expect(m.contents()).toEqual(before);
        expect(readFileSync(m.crontab, "utf8")).toBe(jobs);
      } finally {
        starting.kill("SIGKILL");
        await starting.exited;
      }
    },
    60_000,
  );

  test("an upgrade that runs now stops it, and a damaged installation does not", async () => {
    await upgraded();
    const held = await holdElsewhere(m.harness);
    const before = m.contents();
    expectSpawnExit(await m.jig(REMOVE), 1);
    expect(m.contents()).toEqual(before);
    await held.release();
    const program = m.record().harness.path;
    writeFileSync(m.pendingFile, "not a record");
    writeFileSync(m.recordFile, "not a record either");
    expectSpawnExit(await m.run(program, REMOVE), 0);
    expect(existsSync(m.harness)).toBe(false);
  }, 60_000);
});
