// End-to-end package pipeline checks in scratch workspaces:
// - a cold Turborepo run generates the protocol exactly once;
// - a standalone package typecheck still generates when run outside Turborepo;
// - a warm run restores only deterministic cached tasks (generate, typecheck, build);
// - a run asked for its summary reports each task's execution and leaves no summary file;
// - replay tests run in parallel without root preloads, and a dropped replay
//   obligation still fails the package gate.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { CACHED_TASKS } from "./cache-policy.ts";
import {
  commitAll,
  type ScratchCopy,
  scratchWorkspace,
} from "./scratch-workspace.ts";
import { parseCache, runTasks } from "./turbo.ts";

const root = join(import.meta.dirname, "..", "..");
const SLOW = 240_000;

let copy: ScratchCopy;
let ws: string;

function spawnClean(
  command: string[],
  cwd: string,
  extraEnv: Record<string, string | undefined> = {},
) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key, value]) =>
        value !== undefined &&
        key !== "CI" &&
        key !== "GITHUB_STEP_SUMMARY" &&
        !key.startsWith("TURBO_"),
    ),
  );
  const env = Object.fromEntries(
    Object.entries({ ...base, ...extraEnv }).filter(
      ([, value]) => value !== undefined,
    ),
  );
  const run = Bun.spawnSync(command, {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 180_000,
    killSignal: "SIGKILL",
  });
  return { ...run, text: `${run.stdout.toString()}${run.stderr.toString()}` };
}

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "the scratch workspace links its packages as symlinks",
  ),
)("workspace package pipeline", () => {
  beforeAll(() => {
    copy = scratchWorkspace(root, "jig-pkg-pipe-");
    ws = copy.ws;
  });
  afterAll(() => rmSync(copy.scratch, { recursive: true, force: true }));

  test(
    "a cold full run generates the protocol once, and a warm run hits only cached tasks",
    () => {
      copy.branch("cold-and-warm");
      rmSync(join(ws, "node_modules", ".cache", "turbo"), {
        recursive: true,
        force: true,
      });
      rmSync(join(ws, "packages", "protocol", "generated"), {
        recursive: true,
        force: true,
      });

      const summaryFile = join(copy.scratch, "step-summary.md");
      const cold = spawnClean(
        [
          process.execPath,
          join(ws, "tools", "packages", "check.ts"),
          "--base",
          "main",
          "--all",
        ],
        ws,
        { GITHUB_STEP_SUMMARY: summaryFile },
      );
      expectSpawnExit(cold, 0, "cold package check");
      const generatedRuns = cold.text.match(/@jig\/protocol#generate:/g) ?? [];
      expect(generatedRuns).toHaveLength(1);
      const coldCache = parseCache(cold.text);
      expect(Object.values(coldCache).filter((s) => s === "HIT")).toHaveLength(
        0,
      );

      const warm = spawnClean(
        [
          process.execPath,
          join(ws, "tools", "packages", "check.ts"),
          "--base",
          "main",
          "--all",
        ],
        ws,
        { GITHUB_STEP_SUMMARY: summaryFile },
      );
      expectSpawnExit(warm, 0, "warm package check");
      const warmCache = parseCache(warm.text);
      const hitEntries = Object.entries(warmCache).filter(
        ([, status]) => status === "HIT",
      );
      expect(hitEntries.length).toBeGreaterThan(0);
      for (const [id] of hitEntries) {
        const task = id.split("#")[1] ?? "";
        expect(CACHED_TASKS).toContain(task);
      }
      for (const [id, status] of Object.entries(warmCache)) {
        const task = id.split("#")[1] ?? "";
        if (!CACHED_TASKS.includes(task)) expect(status).toBe("BYPASS");
      }
      expect(readFileSync(summaryFile, "utf8")).toContain("Hits:");
    },
    SLOW,
  );

  test(
    "a standalone package typecheck still generates the protocol outside Turborepo",
    () => {
      copy.branch("standalone");
      const generatedFile = join(
        ws,
        "packages",
        "protocol",
        "generated",
        "messages.ts",
      );
      for (const pkg of ["packages/app", "packages/protocol"]) {
        rmSync(join(ws, "packages", "protocol", "generated"), {
          recursive: true,
          force: true,
        });
        expect(existsSync(generatedFile)).toBe(false);
        const run = spawnClean(
          [process.execPath, "run", "--cwd", pkg, "typecheck"],
          ws,
        );
        expectSpawnExit(run, 0, `standalone ${pkg} typecheck`);
        expect(existsSync(generatedFile)).toBe(true);
      }
    },
    SLOW,
  );

  test(
    "replay runs without root preloads and fails when a replay obligation is dropped",
    () => {
      copy.branch("replay-checks");
      const testFile = join(
        ws,
        "packages",
        "dispatcher",
        "replay",
        "route-work-order.test.ts",
      );
      const original = readFileSync(testFile, "utf8");
      // Verify the root preload did not inject JIG_HOME during replay.
      const envCheck = `${original}\ntest("runs without root preloads", () => {\n  expect(process.env.JIG_HOME).toBeUndefined();\n});\n`;
      writeFileSync(testFile, envCheck);
      const clean = spawnClean(
        [process.execPath, "run", "--cwd", "packages/dispatcher", "replay"],
        ws,
        { JIG_HOME: undefined },
      );
      expectSpawnExit(clean, 0, "replay without root preloads");

      // Renaming the obligation suite so the obligation is no longer replayed must fail.
      writeFileSync(
        testFile,
        original.replace(
          '"dispatcher.route-work-order"',
          '"dispatcher.other-suite"',
        ),
      );
      commitAll(ws, "drop replay obligation suite");
      const dropped = spawnClean(
        [
          process.execPath,
          join(ws, "tools", "packages", "check.ts"),
          "--base",
          "main",
        ],
        ws,
      );
      expectSpawnExit(dropped, 1, "dropped replay obligation");
      expect(dropped.text).toContain("[obligation-not-replayed]");
    },
    SLOW,
  );

  test(
    "a run asked for its summary reports each task's execution and removes the summary file",
    async () => {
      copy.branch("run-summary");
      const runs = join(ws, ".turbo", "runs");
      const listed = () => (existsSync(runs) ? readdirSync(runs) : []);
      const before = listed();
      const passed = await runTasks(ws, ["@jig/protocol"], {
        quiet: true,
        summarize: true,
      });
      expect(passed.status).toBe(0);
      expect(passed.executions).toContainEqual({
        package: "@jig/protocol",
        task: "generate",
        failed: false,
      });
      expect(listed()).toEqual(before);

      const testFile = join(
        ws,
        "packages",
        "dispatcher",
        "replay",
        "route-work-order.test.ts",
      );
      const original = readFileSync(testFile, "utf8");
      writeFileSync(
        testFile,
        `${original}\ntest("fails on purpose", () => {\n  throw new Error("boom");\n});\n`,
      );
      try {
        const failed = await runTasks(ws, ["@jig/dispatcher"], {
          quiet: true,
          summarize: true,
        });
        expect(failed.status).not.toBe(0);
        expect(failed.executions).toContainEqual({
          package: "@jig/dispatcher",
          task: "replay",
          failed: true,
        });
        expect(listed()).toEqual(before);
        const unasked = await runTasks(ws, ["@jig/protocol"], { quiet: true });
        expect(unasked.executions).toBeUndefined();
        expect(listed()).toEqual(before);
      } finally {
        writeFileSync(testFile, original);
      }
    },
    SLOW,
  );
});
