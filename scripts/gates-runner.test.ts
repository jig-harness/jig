import { afterAll, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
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
        `  { name: "failing-check", check: () => 2 },`,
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
    let commandReportedWhileSlowRunning = false;
    let checkReportedWhileSlowRunning = false;
    const decoder = new TextDecoder();

    const onChunk = () => {
      const combined = `${stdout}\n${stderr}`;
      if (
        combined.includes("TS2322") &&
        combined.includes("gates: bun check -p tsconfig.json failed (exit 1)")
      )
        commandReportedWhileSlowRunning ||= !readFileSyncSafe(slowDoneFile);
      if (combined.includes("gates: failing-check failed (exit 2)"))
        checkReportedWhileSlowRunning ||= !readFileSyncSafe(slowDoneFile);
      if (
        commandReportedWhileSlowRunning &&
        checkReportedWhileSlowRunning &&
        !existsSync(releaseFile)
      )
        writeFileSync(releaseFile, "go\n");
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
    expect(commandReportedWhileSlowRunning).toBe(true);
    expect(checkReportedWhileSlowRunning).toBe(true);
    expect(stdout).toContain("SLOW_SIBLING_FINISHED");
    expect(stderr).toContain("gates: 2 of 3 stages failed");
    expect(stderr).toContain("bun check -p tsconfig.json  # exit 1");
    expect(stderr).toContain("failing-check  # exit 2");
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
    expect(() => runnerConcurrency(4, 0.5)).toThrow(
      "maxConcurrency must be a finite number at least 1",
    );
    expect(runnerConcurrency(4, 1.5)).toBe(1);

    const dir = tempDir("jig-concurrency-");
    const eventsPath = join(dir, "slot-events");
    const commandStarted = join(dir, "command-started");
    const releaseCommand = join(dir, "release-command");
    let syncEntered = false;
    let requestsQueued = false;
    const waitFor = async (check: () => boolean) => {
      const deadline = performance.now() + 5_000;
      while (!check() && performance.now() < deadline) await Bun.sleep(5);
      return check();
    };
    const track = async <T>(fn: () => Promise<T>): Promise<T> => {
      appendFileSync(eventsPath, "+\n");
      try {
        return await fn();
      } finally {
        appendFileSync(eventsPath, "-\n");
      }
    };
    const commandStage = (id: string, rendezvous: boolean) => {
      const script = [
        `const fs = require("node:fs");`,
        rendezvous
          ? `fs.writeFileSync(${JSON.stringify(commandStarted)}, "");`
          : "",
        `const release = ${JSON.stringify(releaseCommand)};`,
        `const deadline = performance.now() + 5_000;`,
        `while (!fs.existsSync(release) && performance.now() < deadline) await Bun.sleep(5);`,
        `if (!fs.existsSync(release)) process.exitCode = 2;`,
        `fs.appendFileSync(${JSON.stringify(eventsPath)}, "-\\n");`,
      ].join(" ");
      return {
        name: `cmd-${id}`,
        command: ["-e", script],
        get env() {
          // The runner reads the environment just before the spawn, so a
          // child that is slow to start cannot hide an extra admission.
          appendFileSync(eventsPath, "+\n");
          return process.env;
        },
      };
    };

    const outcomes = await runStagesConcurrent(
      [
        {
          name: "async-worker-check",
          asyncHeavy: true,
          check: async (_root, ctx) => {
            if (
              !ctx ||
              !(await waitFor(() => syncEntered && existsSync(commandStarted)))
            )
              return 2;
            const workers = [1, 2, 3].map(() =>
              ctx.withSlot(() => track(() => Promise.resolve())),
            );
            requestsQueued = true;
            await Promise.all(workers);
            return 0;
          },
        },
        {
          name: "sync-check",
          check: () =>
            track(async () => {
              syncEntered = true;
              try {
                const queued = await waitFor(() => requestsQueued);
                // Give any async callback incorrectly admitted with both
                // slots occupied a turn to record its entry.
                await setImmediate();
                return queued ? 0 : 2;
              } finally {
                writeFileSync(releaseCommand, "");
              }
            }),
        },
        commandStage("1", true),
        commandStage("2", false),
      ],
      dir,
      { maxConcurrency: 2 },
    );

    expect(outcomes.map((o) => o.status)).toEqual([0, 0, 0, 0]);
    // Both processes append each slot event to the same test-local log.
    const events = readFileSync(eventsPath, "utf8").trimEnd().split("\n");
    expect(events).toHaveLength(12);
    let active = 0;
    let peak = 0;
    for (const event of events) {
      expect(["+", "-"]).toContain(event);
      active += event === "+" ? 1 : -1;
      expect(active).toBeGreaterThanOrEqual(0);
      expect(active).toBeLessThanOrEqual(2);
      if (active > peak) peak = active;
    }
    expect(active).toBe(0);
    expect(peak).toBe(2);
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

/** Run a protocol stage exiting with `prepare` between recording stages, under an outer gate run's mark for this checkout. */
async function preparedSeen(prepare: number): Promise<Record<string, string>> {
  const dir = realpathSync(tempDir("jig-prepared-"));
  const seen = (name: string) => join(dir, name);
  const record = (name: string, exit = 0) => [
    "-e",
    `require("node:fs").writeFileSync(${JSON.stringify(seen(name))}, process.env.JIG_PROTOCOL_PREPARED || "unset"); process.exit(${exit})`,
  ];
  const outer = process.env.JIG_PROTOCOL_PREPARED;
  process.env.JIG_PROTOCOL_PREPARED = dir;
  try {
    const outcomes = await runStagesConcurrent(
      [
        { name: "before", command: record("before") },
        {
          name: "bun run --cwd packages/protocol generate",
          command: record("prepare", prepare),
        },
        { name: "typecheck", command: record("typecheck") },
        { name: "build", command: record("build") },
        {
          name: "scoped",
          asyncHeavy: true,
          check: (_root, ctx) => {
            writeFileSync(
              seen("scoped"),
              ctx?.env.JIG_PROTOCOL_PREPARED || "unset",
            );
            return 0;
          },
        },
      ],
      dir,
      { maxConcurrency: 2 },
    );
    expect(outcomes.map((o) => o.status)).toEqual([0, prepare, 0, 0, 0]);
  } finally {
    if (outer === undefined) delete process.env.JIG_PROTOCOL_PREPARED;
    else process.env.JIG_PROTOCOL_PREPARED = outer;
  }
  const names = ["before", "prepare", "typecheck", "build", "scoped"];
  return Object.fromEntries(
    names.map((name) => {
      const value = readFileSync(seen(name), "utf8");
      return [name, value === dir ? "this checkout" : value];
    }),
  );
}

test("stages after a passed protocol stage find this checkout prepared, stages before it do not, whatever the run inherited", async () => {
  expect(await preparedSeen(0)).toEqual({
    before: "unset",
    prepare: "unset",
    typecheck: "this checkout",
    build: "this checkout",
    scoped: "this checkout",
  });
});

test("after a failed protocol stage no stage finds the protocol prepared", async () => {
  expect(await preparedSeen(3)).toEqual({
    before: "unset",
    prepare: "unset",
    typecheck: "unset",
    build: "unset",
    scoped: "unset",
  });
});
