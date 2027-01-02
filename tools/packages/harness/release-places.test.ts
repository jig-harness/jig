// Scope: what an install, an upgrade and every start make of a place that
// another user can change, and of a lock that is not a file of `jig`'s own.
// Nothing outside the harness's folder is ever written through it.
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { type SwitchMachine, switchMachine } from "./switch-fixture.ts";

describe.skipIf(
  skipsOnWindows("file-system", "the owner and the mode of a file"),
)("places that are not jig's own", () => {
  let m: SwitchMachine;
  afterEach(() => m?.[Symbol.dispose]());

  async function installed() {
    m = switchMachine();
    expectSpawnExit(await m.install(m.makeRelease("two", 2)), 0);
  }
  const upgrade = () =>
    m.jig(["upgrade", "--release", m.at("releases", "three")]);

  test.each([
    ["a link to a file elsewhere", symlinkSync, true, "is a symbolic link"],
    ["a link to nothing", symlinkSync, false, "is a symbolic link"],
    [
      "a second name of a file elsewhere",
      linkSync,
      true,
      "is not a file of its own",
    ],
  ] as const)(
    "a lock that is %s stops a change, and nothing is written there",
    async (_, place, isThere, why) => {
      await installed();
      m.makeRelease("three", 3);
      const lock = join(m.harness, "install.lock");
      const elsewhere = m.at("elsewhere");
      rmSync(lock);
      if (isThere) writeFileSync(elsewhere, "a letter", { mode: 0o644 });
      place(elsewhere, lock);
      const before = m.record();
      for (const ran of [
        await upgrade(),
        await m.jig(["uninstall", "--machine", "--yes"]),
      ]) {
        expectSpawnExit(ran, 1);
        expect(ran.stderr).toContain(why);
      }
      expect(m.record()).toEqual(before);
      expect(existsSync(elsewhere)).toBe(isThere);
      if (!isThere) return;
      expect(readFileSync(elsewhere, "utf8")).toBe("a letter");
      expect(statSync(elsewhere).mode & 0o777).toBe(0o644);
    },
    60_000,
  );

  test("a folder above the harness that others can write stops a first install, which leaves nothing", async () => {
    m = switchMachine();
    const release = m.makeRelease("two", 2);
    mkdirSync(m.jigHome);
    chmodSync(m.jigHome, 0o777);
    const ran = await m.install(release);
    expectSpawnExit(ran, 2);
    expect(ran.stderr).toContain("can be written by its group or by everyone");
    expect(m.contents()).toEqual({ ".jig": "folder" });
    chmodSync(m.jigHome, 0o700);
    expectSpawnExit(await m.install(release), 0);
  }, 60_000);

  test("once it can be written by others, nothing starts and nothing is switched", async () => {
    await installed();
    m.makeRelease("three", 3);
    chmodSync(m.jigHome, 0o777);
    const before = m.contents();
    for (const ran of [await m.jig(["verify", "--managed"]), await upgrade()]) {
      expectSpawnExit(ran, 4);
      expect(ran.stderr).toContain(
        "can be written by its group or by everyone",
      );
    }
    expect(m.contents()).toEqual(before);
  }, 60_000);

  test.each([
    ["plugin/release.txt", 0o666],
    ["plugin/shared", 0o777],
    ["dispatcher/package.json", 0o666],
  ])(
    "%s of a set that others can write makes it no whole set",
    async (name, mode) => {
      await installed();
      const folder = join(m.record().manifest.path, "..");
      chmodSync(join(folder, name), mode);
      const ran = await m.jig(["check-release"]);
      expectSpawnExit(ran, 4);
      expect(ran.stderr).toContain("which its group or others can write");
    },
    60_000,
  );
});
