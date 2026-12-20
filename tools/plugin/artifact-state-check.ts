/** Verify that a drive's default SQLite state stays inside the scratch home the plugin tests give their subprocesses. */
import { expect } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "../../plugin/shared/guarded-git-spawn.ts";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";

export function checkArtifactStateIsolation(
  scratch: string,
  env: NodeJS.ProcessEnv,
): void {
  // Verify isolation before invoking copied code that can open a default path.
  expect(env.HOME).toBe(join(scratch, "home"));
  expect(env.USERPROFILE).toBe(join(scratch, "home"));
  const path = join(
    scratch,
    "home",
    ".local",
    "state",
    "jig",
    "drive-pr",
    "state.sqlite",
  );
  const state = resolve(
    import.meta.dirname,
    "../../packages/harness/src/skills/drive-pr/lib/state",
  );
  const script = join(scratch, "artifact-state.ts");
  writeFileSync(
    script,
    `import { join } from 'node:path';
    import { stateRoot } from ${JSON.stringify(join(state, "store.ts"))};
    import { dbPathFor, driveDb } from ${JSON.stringify(join(state, "db.ts"))};
    const expected = ${JSON.stringify(path)};
    const clone = join(stateRoot(), 'artifact-clone');
    if (dbPathFor(clone) !== expected) { console.error('artifact default state escaped the scratch home'); process.exit(9); }
    driveDb(clone); console.log('scratch state created');`,
  );
  const { DRIVE_PR_STATE_DIR: _stateDir, ...defaultEnv } = env;
  const child = spawnSync(process.execPath, ["--no-env-file", script], {
    cwd: scratch,
    env: defaultEnv,
    encoding: "utf8",
    timeout: 10_000,
  });
  expectSpawnExit({ ...child, exitCode: child.status }, 0);
  expect(existsSync(path)).toBe(true);
}
