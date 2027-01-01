/** A scratch consumer repository and the review helper's commands, for the review skill's suites. */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { Defect } from "../../../../plugin/shared/outcome.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";

export const cli = resolve(
  import.meta.dir,
  "../../../../packages/harness/src/skills/review/review.ts",
);
export const launch = [
  "--no-env-file",
  `--config=${resolve(import.meta.dir, "../../../../plugin/runtime/bunfig.toml")}`,
  cli,
];
export const roots: string[] = [];
export const sessions: string[] = [];

export function run(
  cwd: string,
  program: string,
  args: string[],
  env: Record<string, string | undefined> = process.env,
  input?: string,
) {
  const child = spawnSync(program, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 30000,
    ...(input === undefined ? {} : { input }),
  });
  return { exitCode: child.status, stdout: child.stdout, stderr: child.stderr };
}

export function git(root: string, ...args: string[]) {
  const result = run(root, "git", [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "protocol.file.allow=always",
    ...args,
  ]);
  expectSpawnExit(result, 0, `git ${args[0]}`);
  return result.stdout.trim();
}

/** The helper's own command line, run in `root`. */
export function review(
  root: string,
  args: string[],
  env: Record<string, string | undefined> = process.env,
) {
  return run(root, process.execPath, [...launch, ...args], env);
}

export function fixture(plan = false, preload = false) {
  const root = mkdtempSync(join(tmpdir(), "review consumer "));
  roots.push(root);
  git(root, "init", "-b", "main");
  git(root, "config", "maintenance.auto", "false");
  writeFileSync(join(root, "kept.ts"), "base\n");
  writeFileSync(join(root, "deleted.ts"), "base\n");
  mkdirSync(join(root, ".config"));
  writeFileSync(
    join(root, ".config/jig.yaml"),
    `repository:\n  base_branch: main\n${plan ? "drive:\n  validation_plan_command: bun plan.ts\n" : ""}`,
  );
  writeFileSync(
    join(root, "check.ts"),
    "console.log(JSON.stringify({args:process.argv.slice(2), rules:process.env.RULES,overlay:process.env.JIG_OVERLAY,evil:process.env.EVIL,strict:process.env.STRICT,text:await Bun.file(process.argv[2]).text(),preload:globalThis.reviewPreload,main:import.meta.main,trace:process.env.JIG_TRACE,traceFile:process.env.JIG_TRACE_FILE,traceparent:process.env.TRACEPARENT}));\n",
  );
  if (preload) {
    writeFileSync(join(root, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    writeFileSync(
      join(root, "preload.ts"),
      'globalThis.reviewPreload="BASE";console.error("BASE PRELOAD");\n',
    );
  }
  if (plan)
    writeFileSync(
      join(root, "plan.ts"),
      'console.log(JSON.stringify({files:(await Bun.stdin.text()).trimEnd().split("\\n"),reviewSkills:["design"]}));',
    );
  git(root, "add", ".");
  git(root, "commit", "-m", "base");
  git(root, "remote", "add", "origin", root);
  git(
    root,
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
  );
  git(root, "checkout", "-b", "change");
  return root;
}

export interface SetupState {
  session: string;
  files: string;
  diff: string;
  fullDiff: string;
  baseTree: string;
}

export function setup(root: string, ...files: string[]): SetupState {
  const result = review(root, [
    "setup",
    ...(files.length ? ["--files", ...files] : []),
  ]);
  expectSpawnExit(result, 0);
  const state: SetupState = JSON.parse(result.stdout);
  sessions.push(state.session);
  return state;
}

/** Leave a review base with the checkout name used by earlier versions. */
export function legacySetup(root: string, owned: boolean): SetupState {
  const directory = mkdtempSync(join(tmpdir(), "jig-review-"));
  roots.push(directory);
  const state = {
    session: join(directory, "session.json"),
    files: join(directory, "effective-files.nul"),
    diff: join(directory, "effective.diff"),
    fullDiff: join(directory, "full.diff"),
    baseTree: join(directory, "base"),
  };
  git(root, "worktree", "add", "--detach", state.baseTree, "main");
  writeFileSync(state.session, JSON.stringify(state));
  if (owned)
    writeFileSync(
      join(directory, "owner.json"),
      JSON.stringify({
        clone: join(root, ".git"),
        baseTree: state.baseTree,
      }),
    );
  return state;
}

/** Age a session past the review lease without waiting for it to expire. */
export function expireSession(state: SetupState): void {
  utimesSync(state.session, 1, 1);
}

/** Leave an aged session as a setup stopped between `git worktree add` and writing its session file. */
export function interruptSetup(state: SetupState): void {
  rmSync(state.session);
  const directory = dirname(state.session);
  for (const file of readdirSync(directory))
    utimesSync(join(directory, file), 1, 1);
  utimesSync(directory, 1, 1);
}

/** Set up a review in a linked checkout of `root`, then remove that checkout. */
export function setupInRemovedCheckout(root: string): SetupState {
  const linked = mkdtempSync(join(tmpdir(), "review linked "));
  roots.push(linked);
  git(root, "worktree", "add", "--detach", linked, "main");
  const state = setup(linked, "kept.ts");
  git(root, "worktree", "remove", "--force", linked);
  return state;
}

/** Create each file (and its folders) in `root` with one line of content. */
export function touch(root: string, ...files: string[]): void {
  for (const file of files) {
    mkdirSync(resolve(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), `${file}\n`);
  }
}

/** Remove every session and scratch directory the test made; each suite runs it after each test. */
export function cleanupFixtures(): void {
  for (const session of sessions.splice(0)) {
    const root = roots[0];
    if (root) review(root, ["cleanup", session]);
  }
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
}

/**
 * An environment whose `lsof` and `find` see no process in a review session
 * directory, so a collection's proof turns on the lease, a lock and the fence
 * alone.
 */
export function idleHolders(root: string): Record<string, string | undefined> {
  const bin = mkdtempSync(join(dirname(root), "review tools "));
  roots.push(bin);
  writeFakeProgram(
    join(bin, "lsof"),
    `#!/bin/sh
if [ "$1" = -a ]; then
  printf 'p%s\\nn/\\n' "$$"
  exit 0
fi
exit 1
`,
  );
  writeFakeProgram(
    join(bin, "find"),
    "#!/bin/sh\nprintf '/proc/%s\\t/\\n' \"$$\"\n",
  );
  return {
    ...process.env,
    PATH: [bin, process.env.PATH ?? ""].join(delimiter),
  };
}

/** Run a setup in `env` that must succeed, and record its session for cleanup. */
export function setupWith(
  root: string,
  env: Record<string, string | undefined>,
  ...files: string[]
) {
  const result = run(
    root,
    process.execPath,
    [...launch, "setup", ...(files.length ? ["--files", ...files] : [])],
    env,
  );
  expectSpawnExit(result, 0);
  sessions.push(JSON.parse(result.stdout).session);
}

/**
 * A child that holds the session's collection fence until `stop`, which asks
 * it to leave the fence and waits until it has exited after releasing it.
 */
export function holdFence(
  root: string,
  directory: string,
): { ready: Promise<void>; stop: () => Promise<void> } {
  const marker = join(root, `fence-held-${process.pid}-${directory.length}`);
  const leave = `${marker}.leave`;
  const module = resolve(
    import.meta.dir,
    "../../../../packages/harness/src/shared/review-session.ts",
  );
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `
import { existsSync, writeFileSync } from "node:fs";
import { withReviewSessionFence } from ${JSON.stringify(module)};
const held = await withReviewSessionFence(${JSON.stringify(directory)}, async () => {
  writeFileSync(${JSON.stringify(marker)}, "");
  const deadline = performance.now() + 60000;
  while (!existsSync(${JSON.stringify(leave)})) {
    if (performance.now() >= deadline) process.exit(4);
    // fixed-delay: the pause between polls for the request to leave
    await Bun.sleep(10);
  }
});
process.exit(held === null ? 3 : 0);
`,
    ],
    // Both commands must find the fence beside the session even when they
    // use different temporary directories for their own files.
    {
      cwd: root,
      env: { ...process.env, TMPDIR: root, TMP: root, TEMP: root },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    },
  );
  // Set once a failure has been reported, so a `stop` in a caller's `finally`
  // neither reads the consumed error output again nor hides the first failure.
  let reported: Defect | undefined;
  /** Why the holder failed, with the tail of its error output once it has exited. */
  const failure = async (reason: string) => {
    const tail = (await new Response(child.stderr).text()).slice(-2000);
    reported = new Defect(tail ? `${reason}\n${tail}` : reason);
    return reported;
  };
  return {
    ready: (async () => {
      const deadline = currentMs() + 10_000;
      while (!existsSync(marker)) {
        if (currentMs() >= deadline) {
          child.kill("SIGKILL");
          await child.exited;
          throw await failure("the fence holder did not start");
        }
        await Bun.sleep(10);
      }
    })(),
    stop: async () => {
      if (reported) return;
      writeFileSync(leave, "");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const left = await Promise.race([
        child.exited,
        new Promise<null>((done) => {
          // fixed-delay: the deadline for the holder to exit
          timer = setTimeout(() => done(null), 20_000);
        }),
      ]).finally(() => clearTimeout(timer));
      if (left === null) {
        child.kill("SIGKILL");
        await child.exited;
        throw await failure("the fence holder did not leave the fence");
      }
      if (left !== 0)
        throw await failure(`the fence holder exited with status ${left}`);
    },
  };
}
