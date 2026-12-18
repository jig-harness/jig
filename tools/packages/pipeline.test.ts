// End-to-end package pipeline checks in scratch workspaces:
// - a cold Turborepo run generates the protocol exactly once;
// - a standalone package typecheck still generates when run outside Turborepo;
// - a warm run restores only deterministic cached tasks (generate, typecheck, build);
// - replay tests run in parallel without root preloads, and a dropped replay
//   obligation still fails the package gate.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { git } from "../plugin/artifact.ts";
import { CACHED_TASKS } from "./cache-policy.ts";
import { commitAll, copyWorkspace } from "./scratch-workspace.ts";
import { parseCache } from "./turbo.ts";

const root = join(import.meta.dirname, "..", "..");
const SLOW = 240_000;

let scratch: string;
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

function branch(name: string): void {
  git(ws, ["checkout", "-q", "main"]);
  git(ws, ["checkout", "-q", "-B", name]);
}

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "the scratch workspace links its packages as symlinks",
  ),
)("workspace package pipeline", () => {
  beforeAll(() => {
    scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-pkg-pipe-")));
    ws = join(scratch, "ws");
    mkdirSync(ws);
    copyWorkspace(root, ws);
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  test(
    "a cold full run generates the protocol once, and a warm run hits only cached tasks",
    () => {
      branch("cold-and-warm");
      rmSync(join(ws, "node_modules", ".cache", "turbo"), {
        recursive: true,
        force: true,
      });
      rmSync(join(ws, "packages", "protocol", "generated"), {
        recursive: true,
        force: true,
      });

      const summaryFile = join(scratch, "step-summary.md");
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
      branch("standalone");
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
      branch("replay-checks");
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
});
