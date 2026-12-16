/**
 * Checks in the real confinement: what a check is given, how each bound ends
 * it, and that nothing of it is left. They run where the host can confine a
 * check; see test-confinement.ts for elsewhere.
 */
import { describe, expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CheckLaunch, CheckOutput, RunnerCode } from "./contract.ts";
import type { Outcome } from "../../plugin/shared/outcome.ts";
import { DEFAULT_LIMITS, verifyConfinement } from "./confinement.ts";
import { scratchRepo } from "./test-repo.ts";
import {
  checkOf,
  confinementSuite,
  outputOf,
  staged,
  TIMEOUT,
} from "./test-confinement.ts";

const { confinedTest, runner } = await confinementSuite("confined checks");

const run = (source: string, rest: Partial<CheckLaunch> = {}) =>
  runner().run(checkOf(source, rest));

/** The failure of a run that must have failed. */
function failureOf(result: Outcome<CheckOutput, RunnerCode>) {
  if (result.ok) throw new Error(`the check answered ${result.value.stdout}`);
  return result.failure;
}

describe("a confined check", () => {
  confinedTest(
    "gets its request, its inputs and its assets, and its answer comes back as it printed it",
    async () => {
      const output = outputOf(
        await runner().run({
          program: [
            staged(
              "checks/main.ts",
              `import { shout } from "../lib/shout.ts";
              import { readFileSync } from "node:fs";
              const request = await Bun.stdin.text();
              const evidence = readFileSync("/case/evidence/a.json", "utf8");
              console.log(JSON.stringify({ request, evidence, said: shout("done"), cwd: process.cwd(), argv: process.argv }));
              console.error("a note");`,
            ),
            staged(
              "lib/shout.ts",
              "export const shout = (s: string) => s.toUpperCase();",
            ),
          ],
          inputs: [staged("evidence/a.json", '{"é":1}')],
          request: '{"ask":"ü"}',
          timeoutMs: 60_000,
        }),
      );
      expect(JSON.parse(output.stdout)).toEqual({
        request: '{"ask":"ü"}',
        evidence: '{"é":1}',
        said: "DONE",
        cwd: "/scratch",
        argv: ["/runtime/bun", "/procedure/checks/main.ts"],
      });
      expect(output.stderr).toBe("a note\n");
      expect(output.durationMs).toBeGreaterThan(0);
    },
    TIMEOUT,
  );

  confinedTest(
    "has an environment of fixed names and none of its caller's",
    async () => {
      const { stdout } = outputOf(
        await run(
          "console.log(JSON.stringify(Object.keys(process.env).sort()))",
        ),
      );
      expect(JSON.parse(stdout)).toEqual([
        "BUN_JSC_forceRAMSize",
        "BUN_RUNTIME_TRANSPILER_CACHE_PATH",
        "DO_NOT_TRACK",
        "HOME",
        "NO_COLOR",
        "PWD",
        "TMPDIR",
        "TZ",
      ]);
    },
    TIMEOUT,
  );

  confinedTest(
    "prints to pipes, and holds no socket of the host's",
    async () => {
      const { stdout } = outputOf(
        await run(
          `import { readlinkSync } from "node:fs";
          console.log(JSON.stringify([0, 1, 2].map((fd) => readlinkSync("/proc/self/fd/" + fd))));`,
          { request: "x".repeat(4_000_000) },
        ),
      );
      const [input, ...output] = JSON.parse(stdout) as string[];
      expect(input).not.toStartWith("socket:");
      for (const stream of output) expect(stream).toStartWith("pipe:");
      expect(output).toHaveLength(2);
    },
    TIMEOUT,
  );

  confinedTest(
    "may start a program of its own and write in its scratch directory",
    async () => {
      const { stdout } = outputOf(
        await run(`
          import { readFileSync, writeFileSync } from "node:fs";
          writeFileSync("note.txt", "kept");
          const child = Bun.spawnSync([process.execPath, "-e", "console.log(6 * 7)"]);
          console.log(child.stdout.toString().trim(), readFileSync("/scratch/note.txt", "utf8"));`),
      );
      expect(stdout).toBe("42 kept\n");
    },
    TIMEOUT,
  );

  confinedTest(
    "starts with an empty scratch directory every time",
    async () => {
      const source = `
        import { readdirSync, writeFileSync } from "node:fs";
        console.log(readdirSync("/scratch").length);
        writeFileSync("/scratch/left", "");`;
      for (const _ of [1, 2])
        expect(outputOf(await run(source)).stdout).toBe("0\n");
    },
    TIMEOUT,
  );

  confinedTest(
    "reads no configuration from the files it is given",
    async () => {
      const planted = [
        staged("bunfig.toml", 'preload = ["./preload.ts"]\n'),
        staged("preload.ts", 'process.env.PRELOADED = "yes";'),
        staged(".env", "LOADED=yes\n"),
      ] as const;
      const { stdout } = outputOf(
        await runner().run({
          program: [
            staged(
              "check.ts",
              'console.log(process.env.PRELOADED ?? "none", process.env.LOADED ?? "none");',
            ),
            ...planted,
          ],
          inputs: planted,
          request: "",
          timeoutMs: 60_000,
        }),
      );
      expect(stdout).toBe("none none\n");
    },
    TIMEOUT,
  );

  confinedTest(
    "need not read its request, however long it is",
    async () => {
      const { stdout } = outputOf(
        await run('console.log("done")', { request: "x".repeat(4_000_000) }),
      );
      expect(stdout).toBe("done\n");
    },
    TIMEOUT,
  );
});

describe("the host out of a check's reach", () => {
  confinedTest(
    "includes the repository under examination and a commit made later",
    async () => {
      const repo = scratchRepo();
      repo.write("app.ts", "export const limit = 1;\n");
      const reviewed = repo.commit("The change under examination");
      repo.write("app.ts", "export const limit = 2;\n");
      const later = repo.commit("The fix that came after it");
      const object = join(
        repo.gitDir,
        "objects",
        later.slice(0, 2),
        later.slice(2),
      );
      expect(reviewed).not.toBe(later);
      const paths = [repo.dir, repo.gitDir, object, import.meta.path];
      for (const path of paths) expect(existsSync(path)).toBe(true);
      const { stdout } = outputOf(
        await run(
          `import { statSync } from "node:fs";
          const reached = JSON.parse(await Bun.stdin.text()).filter((path) => {
            try { statSync(path); return true; } catch { return false; }
          });
          console.log(JSON.stringify(reached));`,
          { request: JSON.stringify(paths) },
        ),
      );
      expect(JSON.parse(stdout)).toEqual([]);
    },
    TIMEOUT,
  );

  confinedTest(
    "includes a server on loopback",
    async () => {
      using server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => new Response("here"),
      });
      const source = `
        const url = await Bun.stdin.text();
        console.log(await fetch(url).then((answer) => answer.text(), (error) => "refused: " + error.code));`;
      const { stdout } = outputOf(
        await run(source, { request: server.url.href }),
      );
      expect(stdout).toStartWith("refused: ");
      expect(await (await fetch(server.url)).text()).toBe("here");
    },
    TIMEOUT,
  );
});

describe("a check that fails", () => {
  confinedTest(
    "is told by its status, and what it printed is not in the reason",
    async () => {
      const failure = failureOf(
        await run('console.error("\\u001b[31mraw words"); process.exit(3)'),
      );
      expect(failure.code).toBe("check-failed");
      expect(failure.reason).toContain("status 3");
      expect(failure.reason).not.toContain("raw words");
      expect(String(failure.cause)).toContain("raw words");
    },
    TIMEOUT,
  );

  confinedTest(
    "by a signal is told by the signal",
    async () => {
      const failure = failureOf(
        await run(
          'process.kill(process.pid, "SIGKILL"); await Bun.sleep(60_000);',
        ),
      );
      expect(failure).toMatchObject({ code: "check-failed" });
      expect(failure.reason).toContain("signal 9");
    },
    TIMEOUT,
  );

  confinedTest(
    "by using more memory than it may ends whole, with every process it started",
    async () => {
      const failure = failureOf(
        await run(`
          Bun.spawn([process.execPath, "-e", "const held = []; for (;;) held.push(Buffer.alloc(1 << 24, 1));"]);
          await Bun.sleep(60_000);
          console.log("the check went on without the process it lost");`),
      );
      expect(failure).toMatchObject({ code: "check-failed" });
      expect(failure.reason).toContain("signal 9");
    },
    TIMEOUT,
  );

  confinedTest(
    "by printing text that is not UTF-8 has no output",
    async () => {
      const bytes = "process.stdout.write(new Uint8Array([104, 105, 255]));";
      expect(failureOf(await run(bytes)).code).toBe("check-failed");
    },
    TIMEOUT,
  );
});

describe("a check's output", () => {
  const { outputBytes, diagnosticBytes } = DEFAULT_LIMITS;

  confinedTest(
    "may fill its bound and not pass it",
    async () => {
      const print = (bytes: number) =>
        run(`process.stdout.write("x".repeat(${bytes}))`);
      expect(outputOf(await print(outputBytes)).stdout).toHaveLength(
        outputBytes,
      );
      expect(failureOf(await print(outputBytes + 1)).code).toBe("too-large");
    },
    TIMEOUT,
  );

  confinedTest(
    "ends a check that never stops printing",
    async () => {
      const failure = failureOf(
        await run(
          'for (;;) require("node:fs").writeSync(1, "x".repeat(1 << 16));',
        ),
      );
      expect(failure.code).toBe("too-large");
    },
    TIMEOUT,
  );

  confinedTest(
    "keeps the start of long diagnostics and says the rest was dropped",
    async () => {
      const { stdout, stderr } = outputOf(
        await run(
          `for (let at = 0; at < 64; at++) require("node:fs").writeSync(2, "e".repeat(${diagnosticBytes}));
          console.log("done");`,
        ),
      );
      expect(stdout).toBe("done\n");
      expect(stderr).toBe(
        `${"e".repeat(diagnosticBytes)}\n[the rest of standard error was dropped at its bound]\n`,
      );
    },
    TIMEOUT,
  );
});

describe("a check is ended", () => {
  const stubborn = `
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => {});
    Bun.spawn([process.execPath, "-e", 'process.on("SIGTERM", () => {}); await Bun.sleep(600_000)'], { detached: true, stdio: ["ignore", "inherit", "inherit"] }).unref();
    console.log("started");
    await Bun.sleep(600_000);`;

  confinedTest(
    "at its time, whatever it ignores",
    async () => {
      const started = performance.now();
      const failure = failureOf(await run(stubborn, { timeoutMs: 1_500 }));
      expect(failure.code).toBe("timeout");
      expect(performance.now() - started).toBeLessThan(60_000);
    },
    TIMEOUT,
  );

  confinedTest(
    "when its caller cancels it, before it starts or while it runs",
    async () => {
      const cancelled = failureOf(
        await run(stubborn, { signal: AbortSignal.abort() }),
      );
      expect(cancelled.code).toBe("cancelled");
      const controller = new AbortController();
      const running = run(stubborn, { signal: controller.signal });
      setTimeout(() => controller.abort(), 500);
      expect(failureOf(await running).code).toBe("cancelled");
    },
    TIMEOUT,
  );

  confinedTest(
    "with everything it started, so a detached process does not hold its answer back",
    async () => {
      const started = performance.now();
      const { stdout } = outputOf(
        await run(
          stubborn.replace("await Bun.sleep(600_000);", "process.exit(0);"),
        ),
      );
      expect(stdout).toBe("started\n");
      expect(performance.now() - started).toBeLessThan(60_000);
    },
    TIMEOUT,
  );
});

describe("a file that is not what was recorded", () => {
  const recorded = staged("check.ts", 'console.log("ran")');
  const other = staged("other.ts", "");

  confinedTest(
    "is never run or read",
    async () => {
      for (const launch of [
        {
          program: [{ ...recorded, sha256: other.sha256 }] as const,
          inputs: [],
        },
        {
          program: [recorded] as const,
          inputs: [{ ...other, bytes: recorded.bytes }],
        },
      ])
        expect(
          failureOf(
            await runner().run({ ...launch, request: "", timeoutMs: 60_000 }),
          ).code,
        ).toBe("digest-mismatch");
    },
    TIMEOUT,
  );

  confinedTest(
    "is refused where its path leaves the directory or stands twice",
    async () => {
      for (const inputs of [
        [staged("../escape", "")],
        [staged("/etc/passwd", "")],
        [staged("a/./b", "")],
        [staged("a", "1"), staged("a", "2")],
      ]) {
        const failure = failureOf(await run("", { inputs }));
        expect(failure.code).toBe("check-failed");
        expect(failure.reason).toContain("staged path");
      }
    },
    TIMEOUT,
  );
});

describe("a runner", () => {
  confinedTest(
    "has the same identity for the same host and limits, and another for others",
    async () => {
      const [same, smaller] = await Promise.all([
        verifyConfinement(),
        verifyConfinement({ limits: { ...DEFAULT_LIMITS, processes: 48 } }),
      ]);
      if (!same.ok || !smaller.ok) throw new Error("the host was not verified");
      expect(same.value.runner.identity).toBe(runner().identity);
      expect(smaller.value.runner.identity).not.toBe(runner().identity);
      expect(runner().identity).toMatch(/^[0-9a-f]{64}$/);
    },
    TIMEOUT,
  );
});
