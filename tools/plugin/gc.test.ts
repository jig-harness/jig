/** The plugin artifact the channels install holds no resource collection or budget command. */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { writeWorkingArtifact } from "./artifact.ts";

test("the shipped artifact holds no gc or budget, and its jig command refuses both", () => {
  const root = mkdtempSync(join(tmpdir(), "gc-artifact-"));
  writeWorkingArtifact(
    resolve(import.meta.dir, "../.."),
    join(root, "artifact"),
  );
  const plugin = join(root, "artifact", "plugin");
  expect(existsSync(join(plugin, "budget"))).toBe(false);
  // Only the startup file that launcher copies on machines name.
  expect(readdirSync(join(plugin, "gc"))).toEqual(["bunfig.toml"]);
  const home = join(root, "home");
  mkdirSync(home);
  for (const name of ["gc", "budget"]) {
    const result = Bun.spawnSync(
      [process.execPath, join(root, "artifact", "plugin", "jig.ts"), name],
      {
        cwd: home,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          JIG_HOME: join(home, ".jig"),
          JIG_USER_LAYER: undefined,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30000,
      },
    );
    expectSpawnExit(result, 2);
    expect(result.stderr.toString()).toContain(`\`${name}\``);
  }
});
