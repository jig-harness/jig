import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
  LEAKY_GIT_ENV,
  spawnSync,
  withoutLeakyGitEnv,
} from "../plugin/shared/guarded-git-spawn.ts";
import { repoFiles } from "./files.ts";
import {
  deletePassEnv,
  normalizePathKey,
  PASS_ENV_PREFIXES,
  PASS_ENV_VARIABLES,
  withoutPassEnv,
} from "./test-env.ts";
import { expectSpawnExit } from "./test-helpers/expect-spawn-exit.ts";
import { CARRIED_PASS_KEYS } from "./test-helpers/pass-env-keys.ts";

test("a Windows-spelled Path becomes PATH", () => {
  const env: Record<string, string | undefined> = { Path: "C:\\bin", A: "1" };
  normalizePathKey(env);
  expect(env).toEqual({ PATH: "C:\\bin", A: "1" });
});

test("an environment that already says PATH is left as it is", () => {
  const env: Record<string, string | undefined> = { PATH: "/bin", B: "2" };
  normalizePathKey(env);
  expect(env).toEqual({ PATH: "/bin", B: "2" });
});

test("when both spellings are present the explicit PATH wins and Path goes", () => {
  const env: Record<string, string | undefined> = { Path: "old", PATH: "new" };
  normalizePathKey(env);
  expect(env).toEqual({ PATH: "new" });
});

test("an environment without a path is left without one", () => {
  const env: Record<string, string | undefined> = { C: "3" };
  normalizePathKey(env);
  expect(env).toEqual({ C: "3" });
});

test("the preload leaves a spread of the test environment with one path key", () => {
  const keys = Object.keys({ ...process.env }).filter(
    (key) => key.toLowerCase() === "path",
  );
  expect(keys).toEqual(["PATH"]);
});

test("the runner and preload isolate inherited git hook variables", () => {
  const scratch = mkdtempSync(join(tmpdir(), "jig-preload-git-"));
  try {
    const initialized = spawnSync("git", ["init", "-q", scratch], {
      env: withoutLeakyGitEnv(),
    });
    expectSpawnExit({ ...initialized, exitCode: initialized.status }, 0);
    const fixture = join(scratch, "hook-env.test.ts");
    writeFileSync(
      fixture,
      `
      import { expect, test } from "bun:test";
      import { expectSpawnExit } from ${JSON.stringify(join(import.meta.dir, "test-helpers/expect-spawn-exit.ts"))};
      test("git uses the fixture repository", () => {
        const names = ${JSON.stringify(LEAKY_GIT_ENV)};
        expect(Object.keys(process.env).filter(key => names.includes(key.toUpperCase()))).toEqual([]);
        const result = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"],
          process.env.PROBE_EXPLICIT_ENV === "1" ? { env: { ...process.env } } : {});
        expectSpawnExit(result, 0);
        expect(new TextDecoder().decode(result.stdout).trim().replaceAll("\\\\", "/"))
          .toBe(${JSON.stringify(realpathSync(scratch).replaceAll("\\", "/"))});
      });
    `,
    );
    for (const mixedCase of [false, true]) {
      const hostile = Object.fromEntries(
        LEAKY_GIT_ENV.map((name) => [
          mixedCase ? name.toLowerCase().replace(/^g/, "G") : name,
          join(scratch, "must-not-be-used"),
        ]),
      );
      // The preload cleans JavaScript's environment. Bun's implicit spawn
      // environment retains startup values, so the runner also starts the
      // test process with an explicitly clean environment.
      for (const runner of [false, true]) {
        const command = runner
          ? [process.execPath, join(import.meta.dir, "../scripts/test.ts")]
          : [process.execPath, "test"];
        const result = Bun.spawnSync(
          [
            ...command,
            "--preload",
            join(import.meta.dir, "test-env-preload.ts"),
            fixture,
          ],
          {
            cwd: scratch,
            env: {
              ...withoutLeakyGitEnv(),
              ...hostile,
              CI: "1",
              PROBE_EXPLICIT_ENV: runner ? "0" : "1",
            },
            timeout: 30_000,
          },
        );
        expectSpawnExit(
          result,
          0,
          mixedCase ? "mixed-case hook variables" : "hook variables",
        );
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 130_000);

test("every entry of the shared pass list has a real key the tests seed", () => {
  const carried: readonly string[] = CARRIED_PASS_KEYS;
  expect(PASS_ENV_VARIABLES.filter((name) => !carried.includes(name))).toEqual(
    [],
  );
  expect(
    PASS_ENV_PREFIXES.filter(
      (prefix) => !carried.some((name) => name.startsWith(prefix)),
    ),
  ).toEqual([]);
});

test("pass sanitization keeps the command search path intact", () => {
  const shims = join(tmpdir(), "jig-pass-guard-probe");
  const path = [shims, "/a", "", `${shims}-other`, "/b"].join(delimiter);
  const env: Record<string, string | undefined> = {
    PATH: path,
    JIG_DRIVE_PASS_SHIM_DIR: shims,
  };
  expect(withoutPassEnv(env)).toEqual({ PATH: path });
  expect(env.JIG_DRIVE_PASS_SHIM_DIR).toBe(shims);
  deletePassEnv(env);
  expect(env).toEqual({ PATH: path });
});

/** A scratch test that checks pass keys and inherited command routing. */
function passProbe(scratch: string) {
  const shims = join(scratch, "shims");
  mkdirSync(shims);
  const command = "jig-test-pass-command";
  const shim = join(
    shims,
    process.platform === "win32" ? `${command}.exe` : command,
  );
  writeFileSync(shim, "", { mode: 0o755 });
  // The drive-pr test preload scopes these three variables under the temp
  // scope; every other carried pass key must be gone.
  const scoped = JSON.stringify({
    DRIVE_PR_STATE_DIR: "drive-pr-state",
    DRIVE_PR_HANDOFF_DIR: "drive-pr-handoff",
    DRIVE_PR_MAILBOX_DIR: "drive-pr-mailbox",
  });
  const childProbe = join(scratch, "pass-env-child.ts");
  writeFileSync(
    childProbe,
    `import { join } from "node:path";
const names = ${JSON.stringify(CARRIED_PASS_KEYS)};
const scoped = ${scoped};
const scope = process.env.JIG_TEST_TMPDIR;
const allowed = (key) => {
  const dir = scoped[key];
  return scope !== undefined && dir !== undefined && process.env[key] === join(scope, dir);
};
const executable = Bun.which(${JSON.stringify(command)});
console.log(JSON.stringify({
  leaked: Object.keys(process.env).filter((key) => names.includes(key.toUpperCase()) && !allowed(key)),
  executable,
}));
`,
  );
  const fixture = join(scratch, "pass-env.test.ts");
  writeFileSync(
    fixture,
    `
      import { expect, test } from "bun:test";
      import { join } from "node:path";
      import { expectSpawnExit } from ${JSON.stringify(join(import.meta.dir, "test-helpers/expect-spawn-exit.ts"))};
      const names = ${JSON.stringify(CARRIED_PASS_KEYS)};
      const scoped = ${scoped};
      const scope = process.env.JIG_TEST_TMPDIR;
      const allowed = (key) => {
        const dir = scoped[key];
        return scope !== undefined && dir !== undefined && process.env[key] === join(scope, dir);
      };
      const leaked = () => Object.keys(process.env).filter((key) => names.includes(key.toUpperCase()) && !allowed(key));
      test("pass variables are gone and the command still resolves to the shim", () => {
        expect(leaked()).toEqual([]);
        const result = Bun.spawnSync(
          [process.execPath, ${JSON.stringify(childProbe)}],
          process.env.PROBE_EXPLICIT_ENV === "1" ? { env: { ...process.env } } : {});
        expectSpawnExit(result, 0);
        expect(JSON.parse(result.stdout.toString())).toEqual({ leaked: [], executable: ${JSON.stringify(shim)} });
      });
    `,
  );
  const env = (mixedCase: boolean): Record<string, string> => ({
    ...withoutLeakyGitEnv(),
    PATH: [shims, process.env.PATH ?? ""].join(delimiter),
    ...Object.fromEntries(
      CARRIED_PASS_KEYS.map((name) => [
        mixedCase ? name.toLowerCase() : name,
        name === "JIG_DRIVE_PASS_SHIM_DIR" ? shims : "leaked",
      ]),
    ),
    CI: "1",
  });
  return { fixture, env };
}

// A bare test uses an explicit child environment because Bun retains startup
// values for implicit spawns. The runner can also sanitize that startup state.
test.each([false, true])(
  "the pass probe isolates variables and preserves routing (runner: %s)",
  (runner) => {
    const scratch = mkdtempSync(join(tmpdir(), "jig-preload-pass-"));
    try {
      const { fixture, env } = passProbe(scratch);
      const command = runner
        ? [process.execPath, join(import.meta.dir, "../scripts/test.ts")]
        : [process.execPath, "test"];
      for (const mixedCase of [false, true]) {
        const result = Bun.spawnSync(
          [
            ...command,
            "--preload",
            join(import.meta.dir, "test-env-preload.ts"),
            fixture,
          ],
          {
            cwd: scratch,
            env: { ...env(mixedCase), PROBE_EXPLICIT_ENV: runner ? "0" : "1" },
            timeout: 30_000,
          },
        );
        expectSpawnExit(
          result,
          0,
          mixedCase ? "mixed-case pass variables" : "pass variables",
        );
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  },
  65_000,
);

test("every directory whose bunfig.toml scopes ad hoc tests isolates them too", () => {
  const root = join(import.meta.dir, "..");
  const configured = repoFiles(root).filter(
    (file) =>
      file.endsWith("bunfig.toml") &&
      readFileSync(join(root, file), "utf8").includes(
        "test-tmpdir-bun-preload.ts",
      ),
  );
  expect(configured).toContain("bunfig.toml");
  expect(configured.length).toBeGreaterThan(1);
  const scratch = mkdtempSync(join(tmpdir(), "jig-preload-adhoc-"));
  try {
    const { fixture, env } = passProbe(scratch);
    for (const file of configured)
      expectSpawnExit(
        Bun.spawnSync([process.execPath, "test", fixture], {
          cwd: dirname(join(root, file)),
          env: { ...env(false), PROBE_EXPLICIT_ENV: "1" },
          timeout: 30_000,
        }),
        0,
        file,
      );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 130_000);
