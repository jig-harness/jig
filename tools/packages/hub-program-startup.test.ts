import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enrollmentPrograms } from "./hub-enrollment-programs.ts";
import { withProgram } from "./hub-program-install.ts";
import { readProgramLine, waitForProgramOutput } from "./hub-program-output.ts";

const unexpectedReady = async () => assert.fail("Hub reported listeners");

test("a Hub that exits before opening its listeners reports its exit and stderr", async () => {
  await withProgram(async ({ serve }) => {
    await expect(serve(unexpectedReady)).rejects.toThrow(
      /Hub start before listeners: stdout closed \(exit 1\)[\s\S]*unprovisioned-database/,
    );
  });
}, 30_000);

test("a slow shutdown commit is logged before the Hub reports its stop", async () => {
  await withProgram(async ({ cwd, run, serve }) => {
    const recovery = {
      recoveryLogPath: join(cwd, "recovery.sqlite"),
      recoveryUrlFile: undefined,
      recoveryOperatorUrlFile: undefined,
    };
    const preload = join(cwd, "slow-shutdown-commit.js");
    writeFileSync(
      preload,
      `import { Database } from "bun:sqlite";
      const marker = new Int32Array(new SharedArrayBuffer(4));
      process.once("SIGTERM", () => {
        const run = Database.prototype.run;
        Database.prototype.run = function (statement, ...args) {
          if (statement.startsWith("INSERT INTO database_origin"))
            Atomics.wait(marker, 0, 0, 150);
          return run.call(this, statement, ...args);
        };
      });`,
    );
    run("provision", recovery);
    const logs = await serve(async () => undefined, {
      overrides: recovery,
      preload,
    });
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "hub.loop-stall",
        fields: expect.objectContaining({ name: "storage.local-commit" }),
      }),
    );
  });
}, 30_000);

test("a Hub still running at the listener deadline reports its state and stderr", async () => {
  await withProgram(async ({ cwd, serve }) => {
    const preload = join(cwd, "held.js");
    writeFileSync(
      preload,
      'console.error("waiting in startup"); await new Promise(() => setInterval(() => {}, 1000));',
    );
    await expect(serve(unexpectedReady, { preload })).rejects.toThrow(
      /Hub start before listeners: deadline expired \(still running\)[\s\S]*waiting in startup/,
    );
  });
}, 30_000);

test("a Hub that crashes after a partial readiness line reports its exit and stderr", async () => {
  await withProgram(async ({ cwd, serve }) => {
    const preload = join(cwd, "partial.js");
    writeFileSync(
      preload,
      'process.stdout.write(\'{"listeners"\'); console.error("crashed early"); process.exit(4);',
    );
    await expect(serve(unexpectedReady, { preload })).rejects.toThrow(
      /Hub start before listeners: stdout closed \(exit 4\)[\s\S]*crashed early/,
    );
  });
}, 30_000);

test("an enrollment subprocess that closes stdout but stays alive reports the closed stdout", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jig-join-closed-"));
  try {
    mkdirSync(join(cwd, "dispatcher"));
    writeFileSync(
      join(cwd, "dispatcher", "main.js"),
      'require("node:fs").closeSync(1); setInterval(() => {}, 1000);',
    );
    const programs = enrollmentPrograms(cwd, {}, [], {
      instanceId: "hub",
      hubUrl: "http://127.0.0.1:1",
      hubKeyFingerprint: "unused",
    });
    await expect(programs.join()).rejects.toThrow(
      /dispatcher join before notice: stdout closed \(still running\)/,
    );
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}, 30_000);

test("an enrollment subprocess that exits silently reports its exit before the join notice", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jig-join-exit-"));
  try {
    mkdirSync(join(cwd, "dispatcher"));
    writeFileSync(join(cwd, "dispatcher", "main.js"), "process.exit(23);");
    const programs = enrollmentPrograms(cwd, {}, [], {
      instanceId: "hub",
      hubUrl: "http://127.0.0.1:1",
      hubKeyFingerprint: "unused",
    });
    await expect(programs.join()).rejects.toThrow(
      /dispatcher join before notice: stdout closed \(exit 23\)[\s\S]*stderr: \(empty\)/,
    );
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});

for (const name of ["auth", "feed", "host", "webhooks"] as const) {
  test(`restart on a fresh ${name} port and still refuse an explicitly occupied port`, async () => {
    await withProgram(async ({ cwd, config, run, serve }) => {
      const recovery = {
        recoveryLogPath: join(cwd, "recovery.sqlite"),
        recoveryUrlFile: undefined,
        recoveryOperatorUrlFile: undefined,
      };
      run("provision", recovery);
      let oldPort = 0;
      await serve(
        async (listeners) => {
          oldPort = Number(new URL(listeners[name]).port);
        },
        { overrides: recovery },
      );
      expect(oldPort).toBeGreaterThan(0);

      const holder = Bun.spawn(
        [
          process.execPath,
          "--eval",
          `Bun.listen({
          hostname: "127.0.0.1",
          port: ${oldPort},
          socket: { data() {} },
        });
        console.log("bound");`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const errors = holder.stderr.text();
      try {
        expect(
          await waitForProgramOutput(
            holder,
            readProgramLine(holder.stdout).then((line) => line?.trim()),
            errors,
            "port holder",
            5_000,
          ),
        ).toBe("bound");

        await serve(
          async (listeners) => {
            expect(Number(new URL(listeners[name]).port)).not.toBe(oldPort);
          },
          { overrides: recovery },
        );

        await expect(
          serve(unexpectedReady, {
            overrides: {
              ...recovery,
              listeners: {
                ...config.listeners,
                [name]: { hostname: "127.0.0.1", port: oldPort },
              },
            },
          }),
        ).rejects.toThrow(
          `listener-bind-failed: Could not bind the ${name} listener`,
        );
      } finally {
        holder.kill("SIGKILL");
        await holder.exited;
        await errors;
      }
    });
  }, 30_000);
}
