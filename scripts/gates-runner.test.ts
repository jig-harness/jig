import { afterAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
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

test.skipIf(availableParallelism() < 2)(
  "a seeded type error is reported before the rest of the batch finishes, with the closing summary intact",
  async () => {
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
  },
  20_000,
);

test.skipIf(availableParallelism() < 2)(
  "runnerConcurrency stays within available cores and shared slots bound commands and async checks together",
  async () => {
    expect(runnerConcurrency(1)).toBe(1);
    expect(runnerConcurrency(2)).toBe(2);
    expect(runnerConcurrency(4)).toBe(4);
    expect(runnerConcurrency(32)).toBe(4);
    expect(runnerConcurrency(2, 8)).toBe(2);
    expect(runnerConcurrency(8, 2)).toBe(2);
    expect(() => runnerConcurrency(4, Number.NaN)).toThrow();
    expect(() => runnerConcurrency(4, 0)).toThrow();

    const dir = tempDir("jig-concurrency-");
    const intervals: { start: number; end: number }[] = [];
    const track = async <T>(fn: () => Promise<T>): Promise<T> => {
      const start = Date.now();
      try {
        return await fn();
      } finally {
        intervals.push({ start, end: Date.now() });
      }
    };
    const commandStage = (id: string) => {
      const record = join(dir, `cmd-${id}.json`);
      const script = [
        `const fs = require("node:fs");`,
        `const path = ${JSON.stringify(record)};`,
        `const start = Date.now();`,
        `fs.writeFileSync(path, JSON.stringify({ start, end: null }));`,
        `await Bun.sleep(40);`,
        `fs.writeFileSync(path, JSON.stringify({ start, end: Date.now() }));`,
      ].join(" ");
      return {
        id,
        record,
        stage: { name: `cmd-${id}`, command: ["-e", script] },
      };
    };
    const cmd1 = commandStage("1");
    const cmd2 = commandStage("2");

    const outcomes = await runStagesConcurrent(
      [
        {
          name: "async-worker-check",
          asyncHeavy: true,
          check: async (_root, ctx) => {
            if (!ctx) return 2;
            await Promise.all(
              [1, 2, 3].map(() =>
                ctx.withSlot(() => track(() => Bun.sleep(40))),
              ),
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
        cmd1.stage,
        cmd2.stage,
      ],
      dir,
      { maxConcurrency: 2 },
    );

    expect(outcomes.map((o) => o.status)).toEqual([0, 0, 0, 0]);
    for (const { record } of [cmd1, cmd2]) {
      const timing = JSON.parse(readFileSync(record, "utf8")) as {
        start: number;
        end: number | null;
      };
      expect(typeof timing.start).toBe("number");
      expect(typeof timing.end).toBe("number");
      intervals.push({ start: timing.start, end: timing.end as number });
    }
    // Count every in-process and command-child interval on one timeline:
    // adjacent intervals never count as overlapping, and the shared slot
    // budget bounds the combined peak while at least two do overlap.
    const events = intervals
      .flatMap(({ start, end }) => [
        { at: start, delta: 1 },
        { at: end, delta: -1 },
      ])
      .sort((a, b) => a.at - b.at || a.delta - b.delta);
    let active = 0;
    let peak = 0;
    for (const event of events) {
      active += event.delta;
      if (active > peak) peak = active;
    }
    expect(peak).toBeGreaterThanOrEqual(2);
    expect(peak).toBeLessThanOrEqual(2);
  },
  20_000,
);

test.skipIf(process.platform === "win32" || availableParallelism() < 3)(
  "checkPlugin runs asynchronously without blocking sibling checks in the runner",
  async () => {
    const bin = tempDir("jig-async-plugin-bin-");
    const marks = tempDir("jig-async-plugin-marks-");
    const release = join(bin, "claude-release");
    const script = join(bin, "claude-validator.ts");
    // Each validation marks its own start and end, keyed by what it validates,
    // so one run cannot stand in for the other.
    writeFileSync(
      script,
      [
        `import { existsSync, writeFileSync } from "node:fs";`,
        `import { join } from "node:path";`,
        // Only a strict validation of one target is the validator's call.
        `const args = process.argv.slice(2);`,
        `if (args.length !== 4 || args.slice(0, 3).join(" ") !== "plugin validate --strict") process.exit(3);`,
        `const key = Bun.hash(args.join(" ")).toString(16);`,
        `writeFileSync(join(${JSON.stringify(marks)}, "started-" + key), args[3]);`,
        `const deadline = Date.now() + 5_000;`,
        `while (!existsSync(${JSON.stringify(release)}) && Date.now() < deadline) await Bun.sleep(5);`,
        `writeFileSync(join(${JSON.stringify(marks)}, "ended-" + key), "");`,
      ].join("\n"),
    );
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
      { mode: 0o755 },
    );
    const marked = (prefix: string) =>
      readdirSync(marks).filter((name) => name.startsWith(prefix)).length;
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
            while (marked("started-") < 2 && Date.now() < deadline)
              await Bun.sleep(5);
            if (marked("started-") === 2 && marked("ended-") === 0) {
              ranDuringClaude = true;
              // Parent-controlled handshake: the validators finish only once
              // the sibling has observed both of them running.
              writeFileSync(release, "seen");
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
    expect(marked("ended-")).toBe(2);
    // One validation of the artifact's marketplace, one of its plugin directory.
    const targets = readdirSync(marks)
      .filter((name) => name.startsWith("started-"))
      .map((name) => readFileSync(join(marks, name), "utf8"))
      .sort();
    expect(targets).toHaveLength(2);
    expect(targets[1]).toBe(join(targets[0] ?? "", "plugin"));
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
