import { afterAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { requireUnshimmedGit } from "../lib/test-helpers/unshimmed-git.ts";
import { withoutLeakyGitEnv } from "../plugin/shared/guarded-git-spawn.ts";
import { runnerConcurrency, runStagesConcurrent } from "./gates-runner.ts";
import { checkPlugin } from "./check-plugin.ts";

const repoRoot = resolve(import.meta.dir, "..");
const tempRoots: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

test("a seeded type error is reported before the rest of the batch finishes, with the closing summary intact", async () => {
  const dir = tempDir("jig-stream-fail-");
  const releaseFile = join(dir, "release");
  const slowDoneFile = join(dir, "slow-done");
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { strict: true, noEmit: true },
      include: ["broken.ts"],
    }),
  );
  writeFileSync(
    join(dir, "broken.ts"),
    'export const count: number = "not-a-number";\n',
  );
  // Child harness runs a slow sibling stage (blocked until `releaseFile` is
  // created by the parent) alongside a real `bun check` typecheck stage in the
  // same concurrent batch. The parent only writes `releaseFile` AFTER reading
  // the type error from the child's live output, proving it was reported while
  // the rest of the batch was still running.
  const harness = join(dir, "run.ts");
  writeFileSync(
    harness,
    [
      `import { existsSync, writeFileSync } from "node:fs";`,
      `import { runStages, summary, verdict } from ${JSON.stringify(join(repoRoot, "scripts/gates.ts"))};`,
      `const stages = [`,
      `  {`,
      `    name: "slow-sibling",`,
      `    command: ["-e", ${JSON.stringify(
        `const fs = require("node:fs"); const deadline = Date.now() + 15_000; while (!fs.existsSync(${JSON.stringify(releaseFile)}) && Date.now() < deadline) await Bun.sleep(10); fs.writeFileSync(${JSON.stringify(slowDoneFile)}, "done"); console.log("SLOW_SIBLING_FINISHED");`,
      )}],`,
      `  },`,
      `  {`,
      `    name: "bun check -p tsconfig.json",`,
      `    command: ["check", "-p", "tsconfig.json"],`,
      `  },`,
      `];`,
      `const outcomes = await runStages(stages, ${JSON.stringify(dir)});`,
      `const status = verdict(outcomes);`,
      `console.error(summary(outcomes, true));`,
      `process.exit(status);`,
    ].join("\n"),
  );

  const child = Bun.spawn([process.execPath, harness], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  });

  let stdout = "";
  let stderr = "";
  let reportedWhileSlowRunning = false;
  const decoder = new TextDecoder();

  const onChunk = () => {
    if (reportedWhileSlowRunning) return;
    const combined = `${stdout}\n${stderr}`;
    if (
      combined.includes("TS2322") &&
      combined.includes("gates: bun check -p tsconfig.json failed (exit 1)")
    ) {
      reportedWhileSlowRunning = !readFileSyncSafe(slowDoneFile);
      writeFileSync(releaseFile, "go\n");
    }
  };

  const pump = async (
    stream: ReadableStream<Uint8Array>,
    append: (chunk: string) => void,
  ) => {
    const reader = stream.getReader();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        append(decoder.decode(value, { stream: true }));
        onChunk();
      }
    } finally {
      reader.releaseLock();
    }
  };

  await Promise.all([
    pump(child.stdout, (s) => {
      stdout += s;
    }),
    pump(child.stderr, (s) => {
      stderr += s;
    }),
  ]);
  const exitCode = await child.exited;

  expectSpawnExit({ exitCode, stdout, stderr }, 1, "seeded typecheck batch");
  expect(reportedWhileSlowRunning).toBe(true);
  expect(stdout).toContain("SLOW_SIBLING_FINISHED");
  expect(stderr).toContain("gates: 1 of 2 stages failed");
  expect(stderr).toContain("bun check -p tsconfig.json  # exit 1");
}, 20_000);

test("runnerConcurrency stays within available cores and shared slots bound commands and async checks together", async () => {
  expect(runnerConcurrency(1)).toBe(1);
  expect(runnerConcurrency(2)).toBe(2);
  expect(runnerConcurrency(4)).toBe(4);
  expect(runnerConcurrency(32)).toBe(4);
  expect(runnerConcurrency(2, 8)).toBe(2);
  expect(runnerConcurrency(8, 2)).toBe(2);

  const dir = tempDir("jig-concurrency-");
  let active = 0;
  let peak = 0;
  const track = async <T>(fn: () => Promise<T>): Promise<T> => {
    active += 1;
    if (active > peak) peak = active;
    try {
      return await fn();
    } finally {
      active -= 1;
    }
  };

  const outcomes = await runStagesConcurrent(
    [
      {
        name: "async-worker-check",
        asyncHeavy: true,
        check: async (_root, ctx) => {
          if (!ctx) return 2;
          await Promise.all(
            [1, 2, 3].map(() => ctx.withSlot(() => track(() => Bun.sleep(40)))),
          );
          return 0;
        },
      },
      {
        name: "sync-check",
        check: async () => {
          await track(() => Bun.sleep(40));
          return 0;
        },
      },
      { name: "cmd-1", command: ["-e", "await Bun.sleep(40);"] },
      { name: "cmd-2", command: ["-e", "await Bun.sleep(40);"] },
    ],
    dir,
    { maxConcurrency: 2 },
  );

  expect(outcomes.map((o) => o.status)).toEqual([0, 0, 0, 0]);
  expect(peak).toBeLessThanOrEqual(2);
});

test.skipIf(process.platform === "win32")(
  "checkPlugin runs asynchronously without blocking sibling checks in the runner",
  async () => {
    const bin = tempDir("jig-async-plugin-bin-");
    const started = join(bin, "claude-started");
    const ended = join(bin, "claude-ended");
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/sh\ntouch ${JSON.stringify(started)}\nsleep 0.2\ntouch ${JSON.stringify(ended)}\nexit 0\n`,
      { mode: 0o755 },
    );
    const git = requireUnshimmedGit();
    const env = {
      ...withoutLeakyGitEnv(),
      GITHUB_ACTIONS: "",
      JIG_REQUIRE_CLAUDE: "1",
      PATH: [bin, dirname(process.execPath), dirname(git)].join(delimiter),
    };
    let ranDuringClaude = false;
    const outcomes = await runStagesConcurrent(
      [
        {
          name: "bun scripts/check-plugin.ts",
          asyncHeavy: true,
          check: (r, ctx) => checkPlugin(r, env, { withSlot: ctx?.withSlot }),
        },
        {
          name: "sibling-check",
          check: async () => {
            const deadline = Date.now() + 5_000;
            while (!Bun.file(started).size && Date.now() < deadline) {
              // Touch creates a 0-byte file, so check existence via stat/fs.
              if (readFileSyncSafe(started)) break;
              await Bun.sleep(5);
            }
            if (readFileSyncSafe(started) && !readFileSyncSafe(ended)) {
              ranDuringClaude = true;
            }
            return 0;
          },
        },
      ],
      repoRoot,
      { maxConcurrency: 4 },
    );
    expect(outcomes.map((o) => o.status)).toEqual([0, 0]);
    expect(ranDuringClaude).toBe(true);
  },
  20_000,
);

function readFileSyncSafe(path: string): boolean {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}

test("check-generated-files keeps its declaration check when scoped to an empty selection", async () => {
  const dir = tempDir("jig-gen-decl-");
  mkdirSync(join(dir, ".config"), { recursive: true });
  writeFileSync(join(dir, "src.txt"), "ok\n");
  // out.txt is missing -> declaration check MUST fail even when changedFiles
  // matches no generator!
  writeFileSync(
    join(dir, ".config/change-areas.yaml"),
    [
      "areas:",
      "  docs:",
      '    title: "Docs"',
      '    paths: ["out.txt", "src.txt"]',
      "    generated:",
      '      - outputs: ["out.txt"]',
      '        source: ["src.txt"]',
      "        command: echo regen",
      "        check: exit 0",
      "",
    ].join("\n"),
  );
  const { checkGeneratedFiles } = await import("./check-generated-files.ts");
  expect(
    await checkGeneratedFiles(dir, { changedFiles: ["unrelated.md"] }),
  ).toBe(1);
});
