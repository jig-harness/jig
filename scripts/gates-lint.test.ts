import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { git, write } from "../lib/test-helpers/gate-fixtures.ts";
import { main as withResourceLock } from "../plugin/shared/resource-lock.ts";
import { lintEnv } from "./gates-lint.ts";
import { gateRun } from "./gates.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const broken = "const unused = 1;\nexport {};\n";
const clean = "export const ok = true;\n";
const config =
  '{"files":{"includes":["**/*.ts","!**/fixtures/**"]},"linter":{"rules":{"correctness":{"noUnusedVariables":"error"}}}}\n';

function repo() {
  const root = mkdtempSync(join(tmpdir(), "gates-lint-"));
  roots.push(root);
  write(root, "unchanged.ts", broken);
  write(root, "deleted.ts", clean);
  write(root, "folder/removed.ts", clean);
  write(root, "tracked.ts", clean);
  write(root, "old.ts", clean);
  write(root, "biome.json", config);
  write(root, ".config/jig.yaml", "gates:\n  dispatch_fast: true\n");
  git(root, "init", "-q");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  return root;
}

function lint(
  root: string,
  { fast = false, ci = false, dispatch = false, lock = false } = {},
) {
  const env = {
    ...process.env,
    CI: ci ? "true" : "false",
    GITHUB_ACTIONS: undefined,
    JIG_DISPATCHED_FROM: undefined,
    JIG_OVERLAY: undefined,
    JIG_TARGETED_CHECKS: undefined,
    JIG_LAUNCH: dispatch ? "20260101T000000Z-abcdef12" : undefined,
    LOCK_NAME: "heavy",
    LOCK_ROOT: join(root, "locks"),
    LOCK_RUN_COST: "999",
    LOCK_SLOTS: "1",
    LOCK_STATIC_SLOTS: "1",
    LOCK_TIMEOUT: "1",
    RESOURCE_LOCK_BYPASS: lock ? "0" : "1",
    RAYON_NUM_THREADS: "999",
  };
  const run = gateRun(
    fast,
    ci ? "checks" : undefined,
    root,
    env,
    !fast && !ci && !dispatch,
  );
  if (dispatch) expect(run.dispatch).toBe(true);
  const stage = run.stages.find(({ name }) => name.includes("lint"));
  if (!stage || !("command" in stage))
    throw new Error("expected a lint command");
  const args = stage.command.map((arg) =>
    arg.startsWith("scripts/") ? join(import.meta.dir, "..", arg) : arg,
  );
  return Bun.spawn([process.execPath, ...args], {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function result(child: ReturnType<typeof lint>, status: number) {
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expectSpawnExit(
    { exitCode: child.exitCode, stdout: out, stderr: err },
    status,
  );
  return out + err;
}

test("fast and dispatched lint leave an unchanged violation to CI and fail on a changed violation", async () => {
  const root = repo();
  write(root, "changed.ts", clean);
  for (const mode of [{ fast: true }, { dispatch: true }]) {
    const checked = await result(lint(root, mode), 0);
    expect(checked).toContain("changed.ts");
    expect(checked).not.toContain("unchanged.ts");
    write(root, "changed.ts", broken);
    expect(await result(lint(root, mode), 1)).toContain("noUnusedVariables");
    write(root, "changed.ts", clean);
  }
}, 15000);

test("deleted and rename-source paths, Biome exclusions and unsupported paths are named as skipped", async () => {
  const root = repo();
  rmSync(join(root, "deleted.ts"));
  renameSync(join(root, "old.ts"), join(root, "-new name.ts"));
  rmSync(join(root, "folder"), { recursive: true });
  write(root, "folder", "replacement\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "move and delete");
  write(root, "untracked.ts", clean);
  write(root, "fixtures/excluded.ts", broken);
  write(root, "README.md", "notes\n");
  const report = await result(lint(root, { fast: true }), 0);
  for (const path of [
    "deleted.ts",
    "old.ts",
    "fixtures/excluded.ts",
    "folder/removed.ts",
    "README.md",
  ])
    expect(report).toContain(`lint: skipped ${JSON.stringify(path)}`);
  for (const path of ["-new name.ts", "untracked.ts"]) {
    expect(report).toContain(path);
    expect(report).not.toContain(`lint: skipped ${JSON.stringify(path)}`);
  }
});

test("lint configuration and plugin changes expand a fast run to the whole tree", async () => {
  const root = repo();
  for (const path of [
    "biome.json",
    "rule.grit",
    ".gitignore",
    "bun.lock",
    "mise.toml",
    "packages/app/package.json",
  ]) {
    write(root, path, path === "biome.json" ? config + "\n" : "{}\n");
    const report = await result(lint(root, { fast: true }), 1);
    expect(report).toContain("unchanged.ts");
    expect(report).toContain(path);
    if (path === "biome.json") write(root, path, config);
    else rmSync(join(root, path));
  }
}, 15000);

test("changes to an inherited local config lint everything and report removed or ignored paths", async () => {
  const root = repo();
  write(root, "config/shared.jsonc", config);
  write(root, "biome.json", '{"extends":["./config/shared.jsonc"]}\n');
  git(root, "add", ".");
  git(root, "commit", "-qm", "share config");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  rmSync(join(root, "deleted.ts"));
  write(root, "fixtures/excluded.ts", broken);
  write(root, "config/shared.jsonc", config + "\n");
  const report = await result(lint(root, { fast: true }), 1);
  expect(report).toContain("unchanged.ts");
  expect(report).toContain('lint: skipped "deleted.ts"');
  expect(report).toContain('lint: skipped "fixtures/excluded.ts"');
});

test("tracked unstaged, staged and committed lint violations all fail fast lint", async () => {
  const root = repo();
  write(root, "tracked.ts", broken);
  expect(await result(lint(root, { fast: true }), 1)).toContain(
    "tracked.ts:1:",
  );
  git(root, "add", "tracked.ts");
  expect(await result(lint(root, { fast: true }), 1)).toContain(
    "tracked.ts:1:",
  );
  git(root, "commit", "-qm", "violation");
  expect(await result(lint(root, { fast: true }), 1)).toContain(
    "tracked.ts:1:",
  );
});

test("CI lint covers the whole tree on pulls and main, even under --fast", async () => {
  const root = repo();
  write(root, "changed.ts", clean);
  for (const fast of [false, true])
    expect(await result(lint(root, { ci: true, fast }), 1)).toContain(
      "unchanged.ts",
    );
});

test("whole-tree local lint waits for the test suite's host lock, while changed-only lint works", async () => {
  const root = repo();
  write(root, "changed.ts", clean);
  const started = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<void>();
  const gate = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      started.resolve();
      return new Response(
        new ReadableStream({
          async start(stream) {
            await completed.promise;
            stream.close();
          },
        }),
      );
    },
  });
  const held = withResourceLock(
    [
      process.execPath,
      "-e",
      `await (await fetch(${JSON.stringify(gate.url.href)}, { signal: AbortSignal.timeout(10000) })).text()`,
    ],
    {
      ...process.env,
      CI: "false",
      RESOURCE_LOCK_BYPASS: "0",
      LOCK_NAME: "heavy",
      LOCK_ROOT: join(root, "locks"),
      LOCK_SLOTS: "1",
      LOCK_STATIC_SLOTS: "1",
    },
  );
  try {
    await Promise.race([
      started.promise,
      held.then(() => {
        throw new Error("lock holder exited early");
      }),
    ]);
    const whole = await result(lint(root, { lock: true }), 3);
    expect(whole).toContain("waiting for 'heavy'");
    expect(whole).not.toContain("unchanged.ts");
    write(root, "biome.json", config + "\n");
    const attempts = Array.from({ length: 10 }, () =>
      result(lint(root, { fast: true, lock: true }), 3),
    );
    for (const report of await Promise.all(attempts)) {
      expect(report).toContain("waiting for 'heavy'");
      expect(report).not.toContain("unchanged.ts");
    }
    write(root, "biome.json", config);
    expect(await result(lint(root, { lock: true, fast: true }), 0)).toContain(
      "changed.ts",
    );
  } finally {
    completed.resolve();
    try {
      await held;
    } finally {
      await gate.stop(true);
    }
  }
}, 15000);

test("the lint thread cap preserves lock configuration and respects a one-core host", () => {
  const env = { RAYON_NUM_THREADS: "999", LOCK_RUN_COST: "999" };
  expect(lintEnv(env, 32)).toMatchObject({
    RAYON_NUM_THREADS: "2",
    LOCK_RUN_COST: "999",
  });
  expect(lintEnv(env, 1)).toMatchObject({
    RAYON_NUM_THREADS: "1",
    LOCK_RUN_COST: "999",
  });
});
