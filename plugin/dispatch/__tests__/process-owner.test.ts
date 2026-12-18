import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test("witnessing a launch's process records its identity and ends only that launch's pending start", () => {
  const root = mkdtempSync(join(tmpdir(), "process-owner-"));
  roots.push(root);
  const plugin = resolve(import.meta.dir, "../..");
  const program = `
    import { mkdirSync, realpathSync } from "node:fs";
    import { join } from "node:path";
    import { localContext } from ${JSON.stringify(join(plugin, "shared/orca-workspace/runner.ts"))};
    import { readWorktreeOwner, writeWorktreeOwner } from ${JSON.stringify(join(plugin, "shared/process-worktree-owner.ts"))};
    import { ownIdentity } from ${JSON.stringify(join(plugin, "shared/liveness.ts"))};
    import { rememberProcessOwner } from ${JSON.stringify(join(plugin, "dispatch/lib/runtime/process-owner.ts"))};
    const root = ${JSON.stringify(root)};
    const repo = join(root, "repo");
    mkdirSync(repo);
    const ctx = localContext(() => {});
    const run = (...args) => { const done = ctx.run(args); if (done.status !== 0) throw Error(done.stderr); return done.stdout.trim(); };
    run("git", "-C", repo, "init", "--initial-branch=main");
    run("git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--allow-empty", "-m", "initial");
    const tree = join(root, "tree");
    run("git", "-C", repo, "worktree", "add", "--detach", tree, "main");
    const admin = run("git", "-C", tree, "rev-parse", "--absolute-git-dir");
    const first = "20261114T234948Z-470fe362", second = "20261114T234949Z-470fe362";
    const real = realpathSync(repo);
    writeWorktreeOwner(admin, { version: 1, runtime: "process", repository: real, branch: "topic", launches: [first, second], pending: [first, second], processes: [] });
    const done = await rememberProcessOwner({ runtime: "process", id: first, repoPath: repo, workspace: { path: tree } }, ownIdentity());
    if (!done.ok) throw Error("witnessing failed: " + JSON.stringify(done));
    const owner = readWorktreeOwner(admin).value;
    if (owner.pending.join() !== second || owner.processes.length !== 1)
      throw Error("unexpected owner: " + JSON.stringify(owner));
    console.log("witnessed");
  `;
  const config = join(root, "bunfig.toml");
  Bun.write(config, "");
  const child = Bun.spawnSync(
    [process.execPath, "--no-env-file", `--config=${config}`, "-e", program],
    {
      env: {
        ...process.env,
        HOME: join(root, "home"),
        USERPROFILE: join(root, "home"),
        JIG_HOME: join(root, "jig"),
        JIG_USER_LAYER: "off",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    },
  );
  expectSpawnExit(child, 0);
  expect(child.stdout.toString()).toContain("witnessed");
}, 60_000);

test("witnessing one launch keeps a legacy owner's launches unwitnessed until the grace ends", () => {
  const root = mkdtempSync(join(tmpdir(), "process-owner-legacy-"));
  roots.push(root);
  const plugin = resolve(import.meta.dir, "../..");
  const program = `
    import { mkdirSync, realpathSync } from "node:fs";
    import { join } from "node:path";
    import { localContext } from ${JSON.stringify(join(plugin, "shared/orca-workspace/runner.ts"))};
    import { readWorktreeOwner, writeWorktreeOwner } from ${JSON.stringify(join(plugin, "shared/process-worktree-owner.ts"))};
    import { ownIdentity } from ${JSON.stringify(join(plugin, "shared/liveness.ts"))};
    import { rememberProcessOwner } from ${JSON.stringify(join(plugin, "dispatch/lib/runtime/process-owner.ts"))};
    const root = ${JSON.stringify(root)};
    const repo = join(root, "repo");
    mkdirSync(repo);
    const ctx = localContext(() => {});
    const run = (...args) => { const done = ctx.run(args); if (done.status !== 0) throw Error(done.stderr); return done.stdout.trim(); };
    run("git", "-C", repo, "init", "--initial-branch=main");
    run("git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--allow-empty", "-m", "initial");
    const tree = join(root, "tree");
    run("git", "-C", repo, "worktree", "add", "--detach", tree, "main");
    const admin = run("git", "-C", tree, "rev-parse", "--absolute-git-dir");
    const first = "20261114T234948Z-470fe362", second = "20261114T234949Z-470fe362";
    const real = realpathSync(repo);
    writeWorktreeOwner(admin, { version: 1, runtime: "process", repository: real, branch: "topic", launches: [first, second], processes: [] });
    const done = await rememberProcessOwner({ runtime: "process", id: first, repoPath: repo, workspace: { path: tree } }, ownIdentity());
    if (!done.ok) throw Error("witnessing failed: " + JSON.stringify(done));
    const owner = readWorktreeOwner(admin).value;
    if (owner.pending !== undefined || owner.processes.length !== 1)
      throw Error("legacy pending uncertainty changed: " + JSON.stringify(owner));
    console.log("legacy kept");
  `;
  const config = join(root, "bunfig.toml");
  Bun.write(config, "");
  const child = Bun.spawnSync(
    [process.execPath, "--no-env-file", `--config=${config}`, "-e", program],
    {
      env: {
        ...process.env,
        HOME: join(root, "home"),
        USERPROFILE: join(root, "home"),
        JIG_HOME: join(root, "jig"),
        JIG_USER_LAYER: "off",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    },
  );
  expectSpawnExit(child, 0);
  expect(child.stdout.toString()).toContain("legacy kept");
}, 60_000);
