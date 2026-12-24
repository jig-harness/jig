// Scope: the first start on a host that never had Jig and holds no agent
// tool's plugin store: the plugin's launcher and one signed release are
// enough to be ready for managed work, and no store is made on the way.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { writeWorkingArtifact } from "../../plugin/artifact.ts";
import { Dispatcher, handshake } from "./session.ts";
import {
  homeEnv,
  installArgs,
  newHome,
  runProgram,
  startSuite,
  type Suite,
} from "./suite.ts";

describe.skipIf(
  skipsOnWindows("file-system", "the installed files carry POSIX modes"),
)("a host with no plugin store and no earlier Jig", () => {
  let suite: Suite;
  beforeAll(async () => {
    suite = await startSuite();
  }, 600_000);
  afterAll(() => suite?.stop());

  test("is ready for managed work from the signed set alone", async () => {
    const host = newHome(suite, "empty-host");
    expect(readdirSync(host.home)).toEqual([]);
    const artifact = join(suite.scratch, "artifact");
    writeWorkingArtifact(resolve(import.meta.dir, "..", "..", ".."), artifact);
    const runtime = join(artifact, "plugin", "runtime");
    const launch = async (what: string, options: string[], args: string[]) =>
      expectSpawnExit(
        await runProgram(
          process.execPath,
          [
            "--no-env-file",
            `--config=${join(runtime, "bunfig.toml")}`,
            join(runtime, "standalone-harness.ts"),
            ...options,
            ...["--operation", "harness.handshake", "--", ...args],
          ],
          { cwd: suite.checkout, env: homeEnv(suite, host.home) },
        ),
        0,
        what,
      );
    const { release } = suite;
    await launch(
      "the first install",
      ["--release", release, "--trust-key", join(release, "release.pub")],
      installArgs(suite, release),
    );
    await launch("the installed set", [], ["verify", "--managed"]);
    const session = new Dispatcher(suite, host, suite.checkout);
    await session.send(handshake(host, true));
    expect(await session.next()).toMatchObject({
      kind: "harness.handshake",
      payload: { ready: true },
    });
    await session.close();
    expectSpawnExit(await session.ended(), 0, "the handshake");
    // Jig's own folders are all it wrote; the launcher's Bun keeps a cache.
    expect(
      readdirSync(host.home)
        .filter((name) => name !== ".bun")
        .sort(),
    ).toEqual([".jig", ".local"]);
    expect(readdirSync(join(host.home, ".local", "state"))).toEqual(["jig"]);
    expect(existsSync(join(suite.decoys, "ran.log"))).toBe(false);
  }, 60_000);
});
