import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { enrollmentPrograms } from "./hub-enrollment-programs.ts";
import { withProgram } from "./hub-program-install.ts";
import {
  collectProgramStderr,
  killProgram,
  readProgramLine,
  waitForProgramExit,
  waitForProgramOutput,
} from "./hub-program-output.ts";

const unexpectedReady = async () => assert.fail("Hub reported listeners");

test("a Hub that exits before opening its listeners reports its exit and stderr", async () => {
  await withProgram(async ({ serve }) => {
    await expect(serve(unexpectedReady)).rejects.toThrow(
      /Hub start before listeners: stdout closed \(exit 1\)[\s\S]*unprovisioned-database/,
    );
  });
}, 60_000);

test("a failed start logs the configuration step without config values", async () => {
  await withProgram(async ({ run }) => {
    const output = run(
      "start",
      { databasePath: null },
      "invalid-configuration",
    );
    const steps = output
      .split("\n")
      .filter((line) => line.includes('"hub.start-step"'));
    expect(steps).toHaveLength(1);
    const [line] = steps;
    assert(line);
    const step = JSON.parse(line);
    expect(step.fields).toEqual({
      name: "startup.config",
      milliseconds: expect.any(Number),
    });
    expect(Number.isSafeInteger(step.fields.milliseconds)).toBe(true);
    expect(step.fields.milliseconds).toBeGreaterThanOrEqual(0);
    expect(output).not.toContain('"hub.started"');
  });
}, 30_000);

/** Lock the whole database, as the last program to close it does. */
function lockWhole(path: string): Disposable {
  const db = new Database(path, { readwrite: true });
  db.run("PRAGMA locking_mode=EXCLUSIVE");
  db.run("BEGIN EXCLUSIVE");
  let held = true;
  return {
    [Symbol.dispose]() {
      if (!held) return;
      held = false;
      db.run("ROLLBACK");
      db.close(true);
    },
  };
}

test("a start waits for a slow close of its database, and names the lock of one that never ends", async () => {
  await withProgram(async ({ config, cwd, runBeside, serve }) => {
    const recovery = {
      recoveryLogPath: join(cwd, "recovery.sqlite"),
      recoveryUrlFile: undefined,
      recoveryOperatorUrlFile: undefined,
    };
    // Only the wait for the lock is timed here. A slow disk may take its time
    // with everything around it.
    const provisioned = await runBeside("provision", { overrides: recovery });
    expectSpawnExit(provisioned, 0, "provision");
    {
      using _held = lockWhole(config.databasePath);
      const { stdout, stderr, exitCode } = await runBeside("start", {
        overrides: recovery,
      });
      expectSpawnExit({ stdout, stderr, exitCode }, 1, "start");
      expect(stderr).toContain(
        "storage-unavailable: startup.verify failed with SQLITE_BUSY",
      );
      expect(stdout + stderr).not.toContain(config.databasePath);
    }
    // The Hub says that it is about to wait. The lock stays longer than one
    // statement of a serving Hub waits.
    const waiting = join(cwd, "waiting");
    const preload = join(cwd, "tell-wait.js");
    writeFileSync(
      preload,
      `import { Database } from "bun:sqlite";
      import { writeFileSync } from "node:fs";
      const run = Database.prototype.run;
      Database.prototype.run = function (statement, ...args) {
        const result = run.call(this, statement, ...args);
        if (statement.startsWith("PRAGMA busy_timeout"))
          writeFileSync(${JSON.stringify(waiting)}, "");
        return result;
      };`,
    );
    using held = lockWhole(config.databasePath);
    let release: Timer | undefined;
    const poll = setInterval(() => {
      if (!existsSync(waiting)) return;
      clearInterval(poll);
      release = setTimeout(() => held[Symbol.dispose](), 1_500);
    }, 5);
    try {
      const logs = await serve(async () => undefined, {
        overrides: recovery,
        preload,
        startMs: 45_000,
        crash: true,
      });
      const verified = logs.find(
        ({ fields }) => fields.name === "startup.verify",
      );
      expect(verified?.fields.milliseconds).toBeGreaterThan(1_400);
    } finally {
      clearInterval(poll);
      clearTimeout(release);
    }
  });
}, 180_000);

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
}, 60_000);

test("a start logs every step and the whole start before its listeners", async () => {
  await withProgram(async ({ cwd, run, serve }) => {
    const recovery = {
      recoveryLogPath: join(cwd, "recovery.sqlite"),
      recoveryUrlFile: undefined,
      recoveryOperatorUrlFile: undefined,
    };
    run("provision", recovery);
    const logs = await serve(async () => undefined, { overrides: recovery });
    const steps = logs.filter(({ event }) => event === "hub.start-step");
    for (const { fields } of steps) {
      expect(Object.keys(fields).sort()).toEqual(["milliseconds", "name"]);
      expect(Number.isSafeInteger(fields.milliseconds)).toBe(true);
      expect(fields.milliseconds as number).toBeGreaterThanOrEqual(0);
    }
    expect(steps.map(({ fields }) => fields.name)).toEqual([
      "startup.config",
      "startup.verify",
      "startup.package",
      "startup.relay",
      "startup.listeners",
      "startup.repositories",
      "startup.recovery",
      "startup.push-store",
      "startup.push-seed",
      "startup.admission",
      "startup.projection",
      "startup.webhooks",
      "startup.sources",
      "startup.connectors",
      "startup.sign-in",
      "startup.identity",
      "startup.handlers",
      "startup.server",
      "startup.administration",
      "startup.intake",
      "startup.connector-sweep",
      "startup.pickups",
      "startup.adoptions",
      "startup.rounds",
      "startup.followups",
      "startup.lapses",
      "startup.unknown-writes",
      "startup.inbox-upkeep",
      "startup.run-out-watch",
      "startup.measurement-upkeep",
      "startup.push",
    ]);
    const started = logs.find(({ event }) => event === "hub.started");
    expect(Object.keys(started?.fields ?? {})).toEqual(["milliseconds"]);
    const milliseconds = started?.fields.milliseconds as number;
    expect(Number.isSafeInteger(milliseconds)).toBe(true);
    // Each reported step can round up by half a millisecond. Use the
    // smallest compatible raw sum and round it once, as hub.started does.
    const minimumRawTotal = steps.reduce(
      (sum, { fields }) =>
        sum + Math.max(0, (fields.milliseconds as number) - 0.5),
      0,
    );
    expect(milliseconds).toBeGreaterThanOrEqual(Math.round(minimumRawTotal));
  });
}, 60_000);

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
}, 60_000);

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
}, 60_000);

test("a child whose exit is seen after a second is reported with its exit code", async () => {
  const exited = Promise.withResolvers<number>();
  let killed = false;
  const child = {
    exited: exited.promise,
    exitCode: null as number | null,
    signalCode: null as number | null,
    kill() {
      killed = true;
    },
  };
  // A loaded machine can observe an already ended child this late.
  setTimeout(() => {
    child.exitCode = 4;
    exited.resolve(4);
  }, 1_500);
  const failure = await waitForProgramOutput(
    child,
    Promise.resolve(undefined),
    Promise.resolve("crashed early\n"),
    "Hub start before listeners",
  ).then(
    () => assert.fail("the child reported readiness"),
    (error: unknown) => error,
  );
  assert(failure instanceof Error);
  expect(failure.message).toBe(
    "Hub start before listeners: stdout closed (exit 4)\nstderr: crashed early",
  );
  expect(killed).toBe(false);
});

function stopProcess(pid: number) {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

test("a child whose stderr is held open by another process still ends on the shutdown hang-guard and reports stderr read so far", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `const { writeSync } = require("node:fs");
      const holder = Bun.spawn(
        [process.execPath, "--eval", "setTimeout(() => {}, 30_000)"],
        { stdin: "ignore", stdout: "ignore", stderr: "inherit" },
      );
      writeSync(2, "draining before hang\\n");
      writeSync(1, String(holder.pid) + "\\n");
      setInterval(() => {}, 1_000);`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const errors = collectProgramStderr(child.stderr);
  let grandchildPid = 0;
  try {
    const pidLine = await waitForProgramOutput(
      child,
      readProgramLine(child.stdout).then((line) => line?.trim()),
      errors,
      "stderr holder",
      5_000,
    );
    grandchildPid = Number(pidLine);
    expect(Number.isInteger(grandchildPid) && grandchildPid > 1).toBe(true);

    const failure = await waitForProgramExit(
      child,
      errors,
      "Hub shutdown exceeded its deadline",
      20,
      200,
    ).then(
      () => assert.fail("the hanging child exited on its own"),
      (error: unknown) => error,
    );
    assert(failure instanceof Error);
    expect(failure.message).toBe(
      "Hub shutdown exceeded its deadline (still running)\nstderr: draining before hang\n(stderr stayed open after 200ms)",
    );
    expect(child.signalCode).toBe("SIGKILL");
    // A subsequent finally cleanup also ends promptly while the grandchild still holds stderr.
    const repeat = await killProgram(child, errors, 200);
    expect(repeat.exited).toBe(true);
  } finally {
    if (Number.isInteger(grandchildPid) && grandchildPid > 1)
      stopProcess(grandchildPid);
    await killProgram(child, errors, 200);
  }
}, 10_000);

test("waitForProgramOutput and waitForProgramExit bound cleanup when exit and stderr never settle", async () => {
  for (const mode of ["exit", "output"] as const) {
    const neverExits = Promise.withResolvers<number>();
    const neverCloses = Promise.withResolvers<string>();
    const signals: (string | number | undefined)[] = [];
    let cancelled = 0;
    const child = {
      exited: neverExits.promise,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill(signal?: number | NodeJS.Signals) {
        signals.push(signal);
      },
    };
    const errors = {
      text: neverCloses.promise,
      soFar: () => "partial stderr\n",
      async cancel() {
        cancelled += 1;
      },
    };
    const run =
      mode === "exit"
        ? waitForProgramExit(
            child,
            errors,
            "Hub shutdown exceeded its deadline",
            20,
            50,
          )
        : waitForProgramOutput(
            child,
            new Promise<string | undefined>(() => undefined),
            errors,
            "Hub start before listeners",
            20,
            50,
          );
    const failure = await run.then(
      () => assert.fail("the wedged child settled on its own"),
      (error: unknown) => error,
    );
    assert(failure instanceof Error);
    expect(failure.message).toBe(
      mode === "exit"
        ? "Hub shutdown exceeded its deadline (still running)\nstderr: partial stderr\n(exit did not settle within 50ms; stderr stayed open after 50ms)"
        : "Hub start before listeners: deadline expired (still running)\nstderr: partial stderr\n(exit did not settle within 50ms; stderr stayed open after 50ms)",
    );
    expect(signals).toEqual(["SIGKILL"]);
    expect(cancelled).toBe(1);
  }
}, 10_000);

test("a child that hangs past the shutdown hang-guard is killed and reports its state and stderr", async () => {
  const exited = Promise.withResolvers<number>();
  const stderr = Promise.withResolvers<string>();
  const signals: (string | number | undefined)[] = [];
  const child = {
    exited: exited.promise,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill(signal?: number | NodeJS.Signals) {
      signals.push(signal);
      child.signalCode = "SIGKILL";
      exited.resolve(137);
      stderr.resolve("still draining\n");
    },
  };
  const failure = await waitForProgramExit(
    child,
    stderr.promise,
    "Hub shutdown exceeded its deadline",
    20,
  ).then(
    () => assert.fail("the hanging child exited on its own"),
    (error: unknown) => error,
  );
  assert(failure instanceof Error);
  expect(failure.message).toBe(
    "Hub shutdown exceeded its deadline (still running)\nstderr: still draining",
  );
  expect(signals).toEqual(["SIGKILL"]);
});

test("a child that exits before the shutdown hang-guard returns its exit code without killing", async () => {
  let killed = false;
  const child = {
    exited: Promise.resolve(137),
    exitCode: 137 as number | null,
    signalCode: "SIGKILL" as NodeJS.Signals | null,
    kill() {
      killed = true;
    },
  };
  expect(
    await waitForProgramExit(
      child,
      Promise.resolve("hub.shutdown-deadline\n"),
      "Hub shutdown exceeded its deadline",
      1_000,
    ),
  ).toBe(137);
  expect(killed).toBe(false);
});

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

/** A dispatcher whose join ends with `refusal` after the approval until its
 * `succeedsOn`th start, and the Hub's commands that list and approve its
 * joins, list its hosts and revoke them. Each start counts itself in the file
 * `tries`. A refused try that `enrolls` "now" leaves its host enrolled, as a
 * redeem the Hub committed before its deadline passed does; one that enrolls
 * "late" shows its host from the second hosts listing on, as a redeem that
 * commits after the Hub's answer does. */
function joinStandIns(
  cwd: string,
  refusal: string,
  succeedsOn: number,
  enrolls: "now" | "late" | "" = "",
) {
  for (const name of ["dispatcher", "hub"]) mkdirSync(join(cwd, name));
  writeFileSync(
    join(cwd, "dispatcher", "main.js"),
    `const fs = require("node:fs");
const tries = (fs.existsSync("tries") ? Number(fs.readFileSync("tries", "utf8")) : 0) + 1;
fs.writeFileSync("tries", String(tries));
const userCode = "CODE-" + tries;
console.log(JSON.stringify({ userCode, keyFingerprint: "key", encryptionKeyFingerprint: "box" }));
const approval = setInterval(() => {
  if (!fs.existsSync("approved-" + userCode)) return;
  clearInterval(approval);
  if (tries < ${succeedsOn}) {
    if (${JSON.stringify(enrolls)}) fs.writeFileSync(${JSON.stringify(enrolls === "late" ? "late-host-" : "enrolled-host-")} + tries, "");
    process.stderr.write(${JSON.stringify(refusal)} + " (try " + tries + ")\\n");
    process.exit(1);
  }
  fs.writeFileSync("enrolled-host-" + tries, "");
  console.log(JSON.stringify({ hostId: "host-" + tries, grantRevision: 1 }));
}, 10);`,
  );
  writeFileSync(
    join(cwd, "hub", "main.js"),
    `const fs = require("node:fs");
const [command, , ...rest] = process.argv.slice(2);
const tries = Number(fs.readFileSync("tries", "utf8"));
// The Hub's commands escape what a host named, so no control character shows.
const show = (value) => console.log(JSON.stringify(value).replace(/[\\u007f-\\uffff]/g, (c) => "\\\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")));
if (command === "joins")
  show(Array.from({ length: tries }, (_, index) => ({
    userCode: "CODE-" + (index + 1),
    label: "runner \\u009b31m\\u202e\\u{e0041}",
    status: index + 1 === tries ? "pending" : "approved",
  })));
else if (command === "hosts")
  show(fs.readdirSync(".").filter((name) => name.startsWith("enrolled-")).sort().map((name) => {
    const hostId = name.slice("enrolled-".length);
    return { hostId, status: fs.existsSync("revoked-" + hostId) ? "revoked" : "active" };
  }));
if (command === "hosts")
  for (const name of fs.readdirSync(".").filter((name) => name.startsWith("late-")))
    fs.renameSync(name, "enrolled-" + name.slice("late-".length));
if (command === "joins" || command === "hosts");
else if (command === "revoke") {
  fs.writeFileSync("revoked-" + rest[1], "");
  show({ hostId: rest[1], alreadyRevoked: false });
} else if (rest[2] !== "key") {
  process.stderr.write("invalid-request: the fingerprints do not match (attempt 1)\\n");
  process.exit(1);
} else {
  fs.writeFileSync("approved-" + rest[0], "");
  show({ status: "approved", hostId: "host-" + tries });
}`,
  );
  return standInPrograms(cwd);
}

/** The installed programs against the stand-in Hub in `cwd`. */
const standInPrograms = (cwd: string) =>
  enrollmentPrograms(cwd, {}, [], {
    instanceId: "hub",
    hubUrl: "http://127.0.0.1:1",
    hubKeyFingerprint: "unused",
  });

const DEADLINE_PASSED = "deadline-passed: The request deadline has passed";

/** Run `check` in a fresh directory for the stand-in programs. */
async function inStandInDirectory(check: (cwd: string) => Promise<void>) {
  const cwd = mkdtempSync(join(tmpdir(), "jig-join-deadline-"));
  try {
    await check(cwd);
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}
const triesIn = (cwd: string) => readFileSync(join(cwd, "tries"), "utf8");

test("a join whose redeem passed the Hub's request deadline joins again", async () => {
  await inStandInDirectory(async (cwd) => {
    const programs = joinStandIns(cwd, DEADLINE_PASSED, 2);
    expect(await programs.join()).toMatchObject({ hostId: "host-2" });
    expect(triesIn(cwd)).toBe("2");
    expect(await programs.administer(["hosts"])).toEqual([
      { hostId: "host-2", status: "active" },
    ]);
  });
}, 30_000);

test("a host the Hub enrolled past its request deadline is revoked and left out of the hosts", async () => {
  await inStandInDirectory(async (cwd) => {
    const programs = joinStandIns(cwd, DEADLINE_PASSED, 2, "now");
    expect(await programs.join()).toMatchObject({ hostId: "host-2" });
    expect(existsSync(join(cwd, "revoked-host-1"))).toBe(true);
    expect(existsSync(join(cwd, "revoked-host-2"))).toBe(false);
    expect(await programs.administer(["hosts"])).toEqual([
      { hostId: "host-2", status: "active" },
    ]);
    // Another host's programs against the same Hub leave it out as well.
    expect(await standInPrograms(cwd).administer(["hosts"])).toEqual([
      { hostId: "host-2", status: "active" },
    ]);
  });
}, 30_000);

test("a host the Hub enrolls only after the next join is revoked when the hosts are listed", async () => {
  await inStandInDirectory(async (cwd) => {
    const programs = joinStandIns(cwd, DEADLINE_PASSED, 2, "late");
    expect(await programs.join()).toMatchObject({ hostId: "host-2" });
    expect(existsSync(join(cwd, "enrolled-host-1"))).toBe(true);
    expect(await programs.administer(["hosts"])).toEqual([
      { hostId: "host-2", status: "active" },
    ]);
    expect(existsSync(join(cwd, "revoked-host-1"))).toBe(true);
  });
}, 30_000);

test("a join that passes the Hub's request deadline on every try reports each try", async () => {
  await inStandInDirectory(async (cwd) => {
    const programs = joinStandIns(cwd, DEADLINE_PASSED, 99);
    const failure = await programs.join().then(
      () => assert.fail("the join succeeded"),
      (error: unknown) => error,
    );
    assert(failure instanceof Error);
    expect(failure.message).toStartWith(
      "the Hub's request deadline passed on 3 joins\n",
    );
    for (const attempt of [1, 2, 3])
      expect(failure.message).toContain(
        `stderr: ${DEADLINE_PASSED} (try ${attempt})`,
      );
    expect(triesIn(cwd)).toBe("3");
  });
}, 30_000);

test("a join the Hub refused for another reason is not tried again", async () => {
  await inStandInDirectory(async (cwd) => {
    const programs = joinStandIns(cwd, "join-denied: The join was denied", 2);
    await expect(programs.join()).rejects.toThrow(
      /dispatcher join before approval result: stdout closed \(exit 1\)\nstderr: join-denied: The join was denied \(try 1\)/,
    );
    expect(triesIn(cwd)).toBe("1");
  });
}, 30_000);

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
  }, 60_000);
}
