// Scope: the ownership log of package test services and the batch cleanup that
// reads it, against a stand-in for the user service manager and real user units.
import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../lib/test-helpers/expect-spawn-exit.ts";
import { fixtureUnitLimits } from "./package-test-unit-owner.ts";

const module = join(import.meta.dir, "package-test-units.ts");
const scratch = mkdtempSync(join(tmpdir(), "jig-package-units-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const hasUserManager =
  Bun.which("systemd-run") !== null &&
  Bun.spawnSync(["systemctl", "--user", "show-environment"], {
    timeout: 10_000,
  }).exitCode === 0;

const id = (n: number) => `00000000-0000-0000-0000-00000000000${n}`;

/** Run one call of the module in a child whose PATH starts at `root`. */
function inChild(root: string, body: string, log = join(root, "units")) {
  writeFileSync(
    join(root, "call.ts"),
    `import { registerPackageTestUnit, stopPackageTestUnits } from ${JSON.stringify(module)};\n${body}`,
  );
  const done = Bun.spawnSync([process.execPath, "call.ts"], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${root}:${process.env.PATH ?? ""}`,
      JIG_PACKAGE_TEST_UNITS: log,
    },
    timeout: 15_000,
  });
  return {
    exitCode: done.exitCode,
    stdout: done.stdout.toString(),
    stderr: done.stderr.toString(),
  };
}

function writeFakeSystemctl(root: string, source: string) {
  const command = join(root, "systemctl");
  writeFileSync(command, `#!${process.execPath}\n${source}`);
  chmodSync(command, 0o755);
}

function readCalls(root: string): unknown[] {
  return readFileSync(join(root, "calls.ndjson"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

/** The stand-in's answer to `show`: `[ActiveState, Job]`, an unknown unit as gone. */
function answerShow(units: Record<string, readonly [string, string]> = {}) {
  return `
    if (!["--all", "Id", "ActiveState", "Job"].every((arg) => process.argv.includes(arg))) process.exit(6);
    const known = ${JSON.stringify(units)};
    for (const unit of process.argv.slice(process.argv.indexOf("--") + 1)) {
      const [active, job] = known[unit] ?? ["inactive", ""];
      console.log("Id=" + unit + "\\nActiveState=" + active + "\\nJob=" + job + "\\n");
    }
  `;
}

function requireRealSystemctl(root: string): string | undefined {
  const realSystemctl = Bun.which("systemctl");
  expect(realSystemctl).toBeTruthy();
  if (!realSystemctl) return undefined;
  expect(resolve(realSystemctl).startsWith(`${resolve(root)}/`)).toBe(false);
  return realSystemctl;
}

function listRealUnit(realSystemctl: string, unit: string): string {
  const listed = Bun.spawnSync(
    [
      realSystemctl,
      "--user",
      "list-units",
      "--all",
      "--plain",
      "--no-legend",
      "--no-pager",
      "--",
      unit,
    ],
    { timeout: 10_000 },
  );
  expectSpawnExit(listed, 0, "list real user unit");
  return listed.stdout.toString().trim();
}

function showRealUnit(
  realSystemctl: string,
  unit: string,
): { active: string; job: string } {
  const shown = Bun.spawnSync(
    [
      realSystemctl,
      "--user",
      "show",
      "--all",
      "-p",
      "ActiveState",
      "-p",
      "Job",
      "--",
      unit,
    ],
    { timeout: 10_000 },
  );
  expectSpawnExit(shown, 0, "show real user unit");
  const values = new Map<string, string>();
  for (const line of shown.stdout.toString().split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq !== -1) values.set(line.slice(0, eq), line.slice(eq + 1));
  }
  return {
    active: values.get("ActiveState") ?? "",
    job: values.get("Job") ?? "",
  };
}

function cleanupRealUnits(realSystemctl: string, units: readonly string[]) {
  Bun.spawnSync([realSystemctl, "--user", "stop", "--", ...units], {
    timeout: 10_000,
  });
  Bun.spawnSync([realSystemctl, "--user", "reset-failed", "--", ...units], {
    timeout: 10_000,
  });
}

function startRealSleepUnit(
  unit: string,
  options: { after?: string; noBlock?: boolean; marker?: string } = {},
) {
  const args = [
    "systemd-run",
    "--user",
    "--quiet",
    ...(options.noBlock ? ["--no-block"] : []),
    "--collect",
    `--unit=${unit}`,
    ...(options.after ? ["-p", `After=${options.after}`] : []),
    ...fixtureUnitLimits.flatMap((property) => ["-p", property]),
    ...(options.marker
      ? ["/bin/sh", "-c", ': > "$1"; exec sleep 60', "_", options.marker]
      : ["/bin/sleep", "60"]),
  ];
  const started = Bun.spawnSync(args, { timeout: 10_000 });
  expectSpawnExit(started, 0, `start real unit ${unit}`);
}

function startRealFailedUnit(unit: string) {
  const started = Bun.spawnSync(
    [
      "systemd-run",
      "--user",
      "--quiet",
      "--service-type=oneshot",
      `--unit=${unit}`,
      ...fixtureUnitLimits.flatMap((property) => ["-p", property]),
      "/bin/false",
    ],
    { timeout: 10_000 },
  );
  expectSpawnExitNot(started, 0, "start real failing oneshot unit");
}

function startHeldBarrier(
  realSystemctl: string,
  unit: string,
  releaseFile: string,
) {
  const started = Bun.spawnSync(
    [
      "systemd-run",
      "--user",
      "--quiet",
      "--no-block",
      "--collect",
      "--service-type=oneshot",
      `--unit=${unit}`,
      ...fixtureUnitLimits.flatMap((property) => ["-p", property]),
      "/bin/sh",
      "-c",
      'i=0; while [ ! -f "$1" ] && [ "$i" -lt 600 ]; do sleep 0.05; i=$((i+1)); done',
      "_",
      releaseFile,
    ],
    { timeout: 10_000 },
  );
  expectSpawnExit(started, 0, "start real barrier oneshot");
  const deadline = performance.now() + 5_000;
  while (performance.now() < deadline) {
    if (showRealUnit(realSystemctl, unit).active === "activating") return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  throw new Error(`Barrier ${unit} did not reach activating state`);
}

function waitForBarrierSettled(realSystemctl: string, unit: string) {
  const deadline = performance.now() + 5_000;
  while (performance.now() < deadline) {
    if (showRealUnit(realSystemctl, unit).active !== "activating") return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  throw new Error(`Barrier ${unit} did not settle after release`);
}

function writeRealRaceWrapper(
  root: string,
  realSystemctl: string,
  action: "stop" | "reset-failed",
  raceUnit: string,
) {
  writeFakeSystemctl(
    root,
    `
    import { existsSync, writeFileSync } from "node:fs";
    const real = ${JSON.stringify(realSystemctl)};
    const action = ${JSON.stringify(action)};
    const unit = ${JSON.stringify(raceUnit)};
    const args = process.argv.slice(2);
    if (args.includes(action) && !existsSync("raced")) {
      writeFileSync("raced", "");
      const early = Bun.spawnSync([real, "--user", action, "--", unit], { timeout: 10_000 });
      if (early.exitCode !== 0) process.exit(99);
    }
    const ran = Bun.spawnSync([real, ...args], { timeout: 10_000 });
    if (args.includes(action)) {
      writeFileSync("real-code", String(ran.exitCode));
      writeFileSync("real-stderr", ran.stderr.toString());
    }
    process.stdout.write(ran.stdout);
    process.stderr.write(ran.stderr);
    process.exit(ran.exitCode);
  `,
  );
}

test("every kind of package test service may be registered, and no other", () => {
  const root = mkdtempSync(join(scratch, "register-"));
  const kinds = ["first-run", "host-test", "unit-test", "effects-test"];
  const names = kinds.map((kind, n) => `jig-${kind}-${id(n)}.service`);
  const done = inChild(
    root,
    `for (const unit of ${JSON.stringify(names)}) registerPackageTestUnit(unit);\nregisterPackageTestUnit("jig-other-test-${id(9)}.service");`,
  );
  expectSpawnExit(done, 1, "register an unknown kind");
  expect(done.stderr).toContain("Invalid package test unit");
  expect(readFileSync(join(root, "units"), "utf8")).toBe(
    names.map((name) => `${name}\n`).join(""),
  );
});

test.skipIf(process.platform === "win32")(
  "a failed unit that cannot be cleared still leaves the running ones stopped",
  () => {
    const root = mkdtempSync(join(scratch, "stop-"));
    const failed = `jig-unit-test-${id(1)}.service`;
    const running = `jig-effects-test-${id(2)}.service`;
    writeFileSync(join(root, "units"), `${failed}\n${running}\n`);
    writeFakeSystemctl(
      root,
      `
      import { writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("list-units")) {
        console.log(${JSON.stringify(failed)} + " loaded failed failed");
        console.log(${JSON.stringify(running)} + " loaded active running");
      } else if (args.includes("reset-failed")) {
        console.error("reset refused");
        process.exit(1);
      } else if (args.includes("stop")) writeFileSync("stopped", args.slice(args.indexOf("--") + 1).join(" "));
      else if (args.includes("show")) { ${answerShow({ [failed]: ["failed", ""] })} }
      else process.exit(4);
    `,
    );
    const done = inChild(
      root,
      `await stopPackageTestUnits("units", process.cwd());`,
    );
    expectSpawnExit(done, 1, "cleanup with a refused reset");
    expect(done.stderr).toContain(
      `Could not clear package test services ${failed}; systemctl said: reset refused`,
    );
    expect(existsSync(join(root, "stopped"))).toBe(true);
    expect(readFileSync(join(root, "stopped"), "utf8")).toBe(running);
  },
);

test("rejects invalid package test unit names even without a batch unit log", () => {
  const root = mkdtempSync(join(scratch, "register-unlogged-"));
  const badNames = [
    "",
    "jig-hub-next-dispatcher.service",
    "jig-host-test-*.service",
    "jig-first-run-.service",
    `jig-host-test-${id(0)}`,
    "--all",
  ];
  writeFileSync(
    join(root, "call.ts"),
    `import { registerPackageTestUnit } from ${JSON.stringify(module)};
    for (const unit of ${JSON.stringify(badNames)}) {
      let threw = false;
      try {
        registerPackageTestUnit(unit);
      } catch (error) {
        threw = String(error).includes("Invalid package test unit");
      }
      if (!threw) throw new Error("expected rejection for " + JSON.stringify(unit));
    }
    registerPackageTestUnit(${JSON.stringify(`jig-first-run-${id(0)}.service`)});
    `,
  );
  const env = { ...process.env };
  delete env.JIG_PACKAGE_TEST_UNITS;
  const done = Bun.spawnSync([process.execPath, "call.ts"], {
    cwd: root,
    env,
    timeout: 15_000,
  });
  expectSpawnExit(
    {
      exitCode: done.exitCode,
      stdout: done.stdout.toString(),
      stderr: done.stderr.toString(),
    },
    0,
    "reject invalid names without batch log",
  );
});

test.skipIf(process.platform === "win32")(
  "a unit that disappears between list and stop does not fail cleanup",
  () => {
    const root = mkdtempSync(join(scratch, "stop-gone-"));
    const running = `jig-first-run-${id(3)}.service`;
    writeFileSync(join(root, "units"), `${running}\n`);
    writeFakeSystemctl(
      root,
      `
      import { appendFileSync } from "node:fs";
      const args = process.argv.slice(2);
      const targets = args.slice(args.indexOf("--") + 1);
      if (args.includes("list-units")) {
        appendFileSync("calls.ndjson", JSON.stringify(["list-units", targets]) + "\\n");
        console.log(${JSON.stringify(running)} + " loaded active running");
      } else if (args.includes("stop")) {
        appendFileSync("calls.ndjson", JSON.stringify(["stop", targets]) + "\\n");
        console.error(
          "Failed to stop " +
            ${JSON.stringify(running)} +
            ": Unit " +
            ${JSON.stringify(running)} +
            " not loaded.",
        );
        process.exit(5);
      } else if (args.includes("show")) {
        appendFileSync("calls.ndjson", JSON.stringify(["show", targets]) + "\\n");
        ${answerShow()}
      } else process.exit(4);
    `,
    );
    const done = inChild(
      root,
      `await stopPackageTestUnits("units", process.cwd());`,
    );
    expectSpawnExit(done, 0, "stop after unit disappeared");
    expect(readCalls(root)).toEqual([
      ["list-units", [running]],
      ["stop", [running]],
      ["show", [running]],
    ]);
  },
);

test.skipIf(process.platform === "win32")(
  "a failed unit that disappears between list and clear does not fail cleanup",
  () => {
    const root = mkdtempSync(join(scratch, "clear-gone-"));
    const failed = `jig-unit-test-${id(4)}.service`;
    writeFileSync(join(root, "units"), `${failed}\n`);
    writeFakeSystemctl(
      root,
      `
      import { appendFileSync } from "node:fs";
      const args = process.argv.slice(2);
      const targets = args.slice(args.indexOf("--") + 1);
      if (args.includes("list-units")) {
        appendFileSync("calls.ndjson", JSON.stringify(["list-units", targets]) + "\\n");
        console.log(${JSON.stringify(failed)} + " loaded failed failed");
      } else if (args.includes("reset-failed")) {
        appendFileSync("calls.ndjson", JSON.stringify(["reset-failed", targets]) + "\\n");
        console.error(
          "Failed to reset failed state of unit " +
            ${JSON.stringify(failed)} +
            ": Unit " +
            ${JSON.stringify(failed)} +
            " not loaded.",
        );
        process.exit(1);
      } else if (args.includes("show")) {
        appendFileSync("calls.ndjson", JSON.stringify(["show", targets]) + "\\n");
        ${answerShow()}
      } else process.exit(4);
    `,
    );
    const done = inChild(
      root,
      `await stopPackageTestUnits("units", process.cwd());`,
    );
    expectSpawnExit(done, 0, "clear after failed unit disappeared");
    expect(readCalls(root)).toEqual([
      ["list-units", [failed]],
      ["reset-failed", [failed]],
      ["show", [failed]],
    ]);
  },
);

test.skipIf(process.platform === "win32")(
  "when one unit goes and another stays, cleanup fails naming only the one left",
  () => {
    const unrelated = `jig-host-test-${id(9)}.service`;
    for (const kind of ["stop", "clear"] as const) {
      const root = mkdtempSync(join(scratch, `${kind}-one-left-`));
      const gone =
        kind === "stop"
          ? `jig-first-run-${id(5)}.service`
          : `jig-unit-test-${id(5)}.service`;
      const left =
        kind === "stop"
          ? `jig-effects-test-${id(6)}.service`
          : `jig-host-test-${id(6)}.service`;
      const action = kind === "stop" ? "stop" : "reset-failed";
      const row =
        kind === "stop" ? " loaded active running" : " loaded failed failed";
      const refused = `Unit ${gone} not loaded.\nUnit ${left} refused.`;
      const state = kind === "stop" ? "active" : "failed";
      writeFileSync(join(root, "units"), `${gone}\n${left}\n`);
      writeFakeSystemctl(
        root,
        `
        import { writeFileSync } from "node:fs";
        const args = process.argv.slice(2);
        const targets = args.slice(args.indexOf("--") + 1);
        if (args.includes("list-units")) {
          console.log(${JSON.stringify(gone)} + ${JSON.stringify(row)});
          console.log(${JSON.stringify(left)} + ${JSON.stringify(row)});
          console.log(${JSON.stringify(unrelated)} + ${JSON.stringify(row)});
        } else if (args.includes(${JSON.stringify(action)})) {
          writeFileSync("acted", targets.join(" "));
          console.error(${JSON.stringify(refused)});
          process.exit(1);
        } else if (args.includes("show")) {
          ${answerShow({ [left]: [state, ""] })}
        } else process.exit(4);
      `,
      );
      const done = inChild(
        root,
        `await stopPackageTestUnits("units", process.cwd());`,
      );
      expectSpawnExit(done, 1, `one ${kind} unit still stands`);
      expect(done.stderr).toContain(
        `Could not ${kind} package test services ${left}; systemctl said: ${refused}`,
      );
      // systemctl's own words name the gone unit; the summary does not.
      expect(done.stderr.split("systemctl said:")[0]).not.toContain(gone);
      expect(done.stderr).not.toContain(unrelated);
      expect(readFileSync(join(root, "acted"), "utf8")).toBe(`${gone} ${left}`);
    }
  },
);

test.skipIf(process.platform === "win32")(
  "a failing look after a failed stop still fails cleanup",
  () => {
    const stopRoot = mkdtempSync(join(scratch, "relist-stop-fail-"));
    const running = `jig-first-run-${id(7)}.service`;
    writeFileSync(join(stopRoot, "units"), `${running}\n`);
    writeFakeSystemctl(
      stopRoot,
      `
      const args = process.argv.slice(2);
      if (args.includes("list-units")) {
        console.log(${JSON.stringify(running)} + " loaded active running");
      } else if (args.includes("stop")) {
        console.error("Failed to stop " + ${JSON.stringify(running)} + ": Unit " + ${JSON.stringify(running)} + " not loaded.");
        process.exit(5);
      } else if (args.includes("show")) {
        console.error("bus unavailable");
        process.exit(1);
      } else process.exit(4);
    `,
    );
    const stopDone = inChild(
      stopRoot,
      `await stopPackageTestUnits("units", process.cwd());`,
    );
    expectSpawnExit(stopDone, 1, "the look fails after stop");
    expect(stopDone.stderr).toContain(
      "Could not inspect package test services: bus unavailable",
    );
  },
);

test.skipIf(process.platform === "win32")(
  "a failing look after a failed clear still fails cleanup and stops remaining units",
  () => {
    const clearRoot = mkdtempSync(join(scratch, "relist-clear-fail-"));
    const failed = `jig-unit-test-${id(7)}.service`;
    const otherRunning = `jig-effects-test-${id(8)}.service`;
    writeFileSync(join(clearRoot, "units"), `${failed}\n${otherRunning}\n`);
    writeFakeSystemctl(
      clearRoot,
      `
      import { writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("list-units")) {
        console.log(${JSON.stringify(failed)} + " loaded failed failed");
        console.log(${JSON.stringify(otherRunning)} + " loaded active running");
      } else if (args.includes("reset-failed")) {
        console.error("Failed to reset failed state of unit " + ${JSON.stringify(failed)} + ": Unit " + ${JSON.stringify(failed)} + " not loaded.");
        process.exit(1);
      } else if (args.includes("stop")) {
        writeFileSync("stopped", args.slice(args.indexOf("--") + 1).join(" "));
      } else if (args.includes("show")) {
        console.error("bus unavailable");
        process.exit(1);
      } else process.exit(4);
    `,
    );
    const clearDone = inChild(
      clearRoot,
      `await stopPackageTestUnits("units", process.cwd());`,
    );
    expectSpawnExit(clearDone, 1, "the look fails after clear");
    expect(clearDone.stderr).toContain(
      "Could not inspect package test services: bus unavailable",
    );
    expect(readFileSync(join(clearRoot, "stopped"), "utf8")).toBe(otherRunning);
  },
);

test.skipIf(process.platform === "win32")(
  "a registered inactive unit with a queued start is stopped",
  () => {
    const root = mkdtempSync(join(scratch, "queued-only-"));
    const queued = `jig-unit-test-${id(8)}.service`;
    writeFileSync(join(root, "units"), `${queued}\n`);
    writeFakeSystemctl(
      root,
      `
      import { appendFileSync } from "node:fs";
      const args = process.argv.slice(2);
      const targets = args.slice(args.indexOf("--") + 1);
      if (args.includes("list-units")) {
        appendFileSync("calls.ndjson", JSON.stringify(["list-units", targets]) + "\\n");
        console.log(${JSON.stringify(queued)} + " loaded inactive dead start");
      } else if (args.includes("stop")) {
        appendFileSync("calls.ndjson", JSON.stringify(["stop", targets]) + "\\n");
      } else process.exit(4);
    `,
    );
    const done = inChild(
      root,
      `await stopPackageTestUnits("units", process.cwd());`,
    );
    expectSpawnExit(done, 0, "stop a lone queued unit");
    expect(readCalls(root)).toEqual([
      ["list-units", [queued]],
      ["stop", [queued]],
    ]);
  },
);

test.skipIf(process.platform === "win32")(
  "after a failed clear, a queued start is stopped before anything is looked at",
  () => {
    const root = mkdtempSync(join(scratch, "clear-then-stop-"));
    const failed = `jig-unit-test-${id(1)}.service`;
    const queued = `jig-host-test-${id(2)}.service`;
    writeFileSync(join(root, "units"), `${failed}\n${queued}\n`);
    writeFakeSystemctl(
      root,
      `
      import { appendFileSync } from "node:fs";
      const args = process.argv.slice(2);
      appendFileSync("calls.ndjson", JSON.stringify([args[1], args.slice(args.indexOf("--") + 1)]) + "\\n");
      if (args[1] === "list-units") {
        console.log(${JSON.stringify(failed)} + " loaded failed failed");
        console.log(${JSON.stringify(queued)} + " loaded inactive dead start");
      } else if (args[1] === "reset-failed") {
        console.error("Unit " + ${JSON.stringify(failed)} + " not loaded.");
        process.exit(1);
      } else if (args[1] === "show") { ${answerShow()} }
      else if (args[1] !== "stop") process.exit(4);
    `,
    );
    const done = inChild(
      root,
      `await stopPackageTestUnits("units", process.cwd());`,
    );
    expectSpawnExit(done, 0, "failed clear beside a queued start");
    expect(readCalls(root)).toEqual([
      ["list-units", [failed, queued]],
      ["reset-failed", [failed]],
      ["stop", [queued]],
      ["show", [failed]],
    ]);
  },
);

test.skipIf(process.platform === "win32").each([
  ["unloads after stop", false],
  ["stays loaded inactive without a job", true],
] as const)(
  "a queued start beside a vanished unit is cancelled even when stop fails with not loaded (%s)",
  (_label, staysLoaded) => {
    const root = mkdtempSync(
      join(scratch, staysLoaded ? "queued-gone-loaded-" : "queued-gone-"),
    );
    const gone = `jig-first-run-${id(1)}.service`;
    const queued = `jig-unit-test-${id(2)}.service`;
    writeFileSync(join(root, "units"), `${gone}\n${queued}\n`);
    writeFakeSystemctl(
      root,
      `
      import { appendFileSync, existsSync, writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      const targets = args.slice(args.indexOf("--") + 1);
      if (args.includes("list-units")) {
        appendFileSync("calls.ndjson", JSON.stringify(["list-units", targets]) + "\\n");
        console.log(${JSON.stringify(gone)} + " loaded active running");
        console.log(${JSON.stringify(queued)} + " loaded inactive dead start");
      } else if (args.includes("stop")) {
        appendFileSync("calls.ndjson", JSON.stringify(["stop", targets]) + "\\n");
        if (targets.includes(${JSON.stringify(queued)})) writeFileSync("queued-cancelled", "");
        console.error("Failed to stop " + ${JSON.stringify(gone)} + ": Unit " + ${JSON.stringify(gone)} + " not loaded.");
        process.exit(5);
      } else if (args.includes("show")) {
        if (!args.includes("-p") || !args.includes("Id") || !args.includes("ActiveState") || !args.includes("Job"))
          process.exit(6);
        appendFileSync("calls.ndjson", JSON.stringify(["show", targets]) + "\\n");
        for (const unit of targets) {
          console.log("Id=" + unit + "\\nLoadState=" + (${JSON.stringify(staysLoaded)} ? "loaded" : "not-found"));
          console.log("ActiveState=inactive");
          console.log("Job=" + (existsSync("queued-cancelled") ? "" : "42"));
          console.log("");
        }
      } else process.exit(4);
    `,
    );
    const done = inChild(
      root,
      `await stopPackageTestUnits("units", process.cwd());`,
    );
    expectSpawnExit(done, 0, "queued start cancelled beside vanished unit");
    expect(existsSync(join(root, "queued-cancelled"))).toBe(true);
    expect(readCalls(root)).toEqual([
      ["list-units", [gone, queued]],
      ["stop", [gone, queued]],
      ["show", [gone, queued]],
    ]);
  },
);

test.skipIf(process.platform === "win32")(
  "after a failed stop, an inactive unit with a queued job still fails cleanup naming only it",
  () => {
    const gone = `jig-first-run-${id(3)}.service`;
    const queued = `jig-unit-test-${id(4)}.service`;
    const unrelated = `jig-host-test-${id(9)}.service`;
    const root = mkdtempSync(join(scratch, "inactive-queued-standing-"));
    writeFileSync(join(root, "units"), `${gone}\n${queued}\n`);
    writeFakeSystemctl(
      root,
      `
      const args = process.argv.slice(2);
      if (args.includes("list-units")) {
        console.log(${JSON.stringify(gone)} + " loaded active running");
        console.log(${JSON.stringify(queued)} + " loaded inactive dead start");
        console.log(${JSON.stringify(unrelated)} + " loaded active running");
      } else if (args.includes("stop")) {
        console.error("stop refused");
        process.exit(1);
      } else if (args.includes("show")) {
        ${answerShow({ [queued]: ["inactive", "42"] })}
      } else process.exit(4);
    `,
    );
    const done = inChild(
      root,
      `await stopPackageTestUnits("units", process.cwd());`,
    );
    expectSpawnExit(done, 1, "queued job still pending after failed stop");
    expect(done.stderr).toContain(
      `Could not stop package test services ${queued}; systemctl said: stop refused`,
    );
    expect(done.stderr).not.toContain(gone);
    expect(done.stderr).not.toContain(unrelated);
  },
);

test.skipIf(process.platform === "win32")(
  "after a failed stop, an idle inactive unit without a queued job does not fail cleanup",
  () => {
    const gone = `jig-first-run-${id(3)}.service`;
    const idle = `jig-unit-test-${id(5)}.service`;
    const root = mkdtempSync(join(scratch, "inactive-idle-harmless-"));
    writeFileSync(join(root, "units"), `${gone}\n${idle}\n`);
    writeFakeSystemctl(
      root,
      `
      const args = process.argv.slice(2);
      if (args.includes("list-units")) {
        console.log(${JSON.stringify(gone)} + " loaded active running");
        console.log(${JSON.stringify(idle)} + " loaded inactive dead");
      } else if (args.includes("stop")) {
        console.error("Failed to stop " + ${JSON.stringify(gone)} + ": Unit " + ${JSON.stringify(gone)} + " not loaded.");
        process.exit(5);
      } else if (args.includes("show")) {
        ${answerShow()}
      } else process.exit(4);
    `,
    );
    expectSpawnExit(
      inChild(root, `await stopPackageTestUnits("units", process.cwd());`),
      0,
      "idle inactive unit without job is harmless",
    );
  },
);

test.skipIf(process.platform === "win32")(
  "after a failed stop, failed, incomplete, or active show inspection fails cleanup",
  () => {
    const idle = `jig-unit-test-${id(5)}.service`;
    for (const [label, showBody, expected] of [
      [
        "show-fail",
        'console.error("bus unavailable"); process.exit(1);',
        "Could not inspect package test services: bus unavailable",
      ],
      [
        "show-incomplete",
        `console.log("Id=" + ${JSON.stringify(idle)}); console.log("ActiveState=inactive");`,
        `Could not stop package test services ${idle}; systemctl said: stop refused`,
      ],
      [
        "show-became-active",
        `console.log("Id=" + ${JSON.stringify(idle)}); console.log("ActiveState=active"); console.log("Job=");`,
        `Could not stop package test services ${idle}; systemctl said: stop refused`,
      ],
    ] as const) {
      const root = mkdtempSync(join(scratch, `inactive-${label}-`));
      writeFileSync(join(root, "units"), `${idle}\n`);
      writeFakeSystemctl(
        root,
        `
        const args = process.argv.slice(2);
        if (args.includes("list-units")) console.log(${JSON.stringify(idle)} + " loaded inactive dead");
        else if (args.includes("stop")) { console.error("stop refused"); process.exit(1); }
        else if (args.includes("show")) { ${showBody} }
        else process.exit(4);
      `,
      );
      const done = inChild(
        root,
        `await stopPackageTestUnits("units", process.cwd());`,
      );
      expectSpawnExit(done, 1, label);
      expect(done.stderr).toContain(expected);
    }
  },
);

test.skipIf(!hasUserManager)(
  "a real user unit that stops between list and stop does not fail cleanup",
  () => {
    const root = mkdtempSync(join(scratch, "real-stop-gone-"));
    const realSystemctl = requireRealSystemctl(root);
    if (!realSystemctl) return;
    const unit = `jig-host-test-${crypto.randomUUID()}.service`;
    try {
      startRealSleepUnit(unit);
      writeFileSync(join(root, "units"), `${unit}\n`);
      writeRealRaceWrapper(root, realSystemctl, "stop", unit);
      const done = inChild(
        root,
        `await stopPackageTestUnits("units", process.cwd());`,
      );
      expectSpawnExit(done, 0, "real unit disappeared before stop");
      expect(Number(readFileSync(join(root, "real-code"), "utf8"))).not.toBe(0);
      expect(readFileSync(join(root, "real-stderr"), "utf8")).toContain(
        "not loaded",
      );
      expect(listRealUnit(realSystemctl, unit)).toBe("");
    } finally {
      cleanupRealUnits(realSystemctl, [unit]);
    }
  },
  15_000,
);

test.skipIf(!hasUserManager)(
  "a real failed user unit cleared between list and clear does not fail cleanup",
  () => {
    const root = mkdtempSync(join(scratch, "real-clear-gone-"));
    const realSystemctl = requireRealSystemctl(root);
    if (!realSystemctl) return;
    const unit = `jig-unit-test-${crypto.randomUUID()}.service`;
    try {
      startRealFailedUnit(unit);
      writeFileSync(join(root, "units"), `${unit}\n`);
      writeRealRaceWrapper(root, realSystemctl, "reset-failed", unit);
      const done = inChild(
        root,
        `await stopPackageTestUnits("units", process.cwd());`,
      );
      expectSpawnExit(done, 0, "real failed unit cleared before reset-failed");
      expect(Number(readFileSync(join(root, "real-code"), "utf8"))).not.toBe(0);
      expect(readFileSync(join(root, "real-stderr"), "utf8")).toContain(
        "not loaded",
      );
      expect(listRealUnit(realSystemctl, unit)).toBe("");
    } finally {
      cleanupRealUnits(realSystemctl, [unit]);
    }
  },
  15_000,
);

test.skipIf(!hasUserManager)(
  "a real registered service with a queued start is cancelled before its barrier releases",
  () => {
    const root = mkdtempSync(join(scratch, "real-queued-start-"));
    const realSystemctl = requireRealSystemctl(root);
    if (!realSystemctl) return;
    const barrier = `jig-package-units-barrier-${crypto.randomUUID()}.service`;
    const queued = `jig-unit-test-${crypto.randomUUID()}.service`;
    const releaseFile = join(root, "release");
    try {
      startHeldBarrier(realSystemctl, barrier, releaseFile);
      startRealSleepUnit(queued, { after: barrier, noBlock: true });
      const beforeCleanup = showRealUnit(realSystemctl, queued);
      expect(beforeCleanup.active).toBe("inactive");
      expect(beforeCleanup.job).not.toBe("");
      writeFileSync(join(root, "units"), `${queued}\n`);
      const done = inChild(
        root,
        `await stopPackageTestUnits("units", process.cwd());`,
      );
      expectSpawnExit(done, 0, "cleanup cancels real queued start");
      const beforeRelease = showRealUnit(realSystemctl, queued);
      writeFileSync(releaseFile, "");
      waitForBarrierSettled(realSystemctl, barrier);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      const afterRelease = showRealUnit(realSystemctl, queued);
      expect({ beforeRelease, afterRelease }).toEqual({
        beforeRelease: { active: "inactive", job: "" },
        afterRelease: { active: "inactive", job: "" },
      });
      expect(listRealUnit(realSystemctl, queued)).toBe("");
    } finally {
      writeFileSync(releaseFile, "");
      cleanupRealUnits(realSystemctl, [barrier, queued]);
    }
  },
  15_000,
);

test.skipIf(!hasUserManager)(
  "a real queued start beside a vanished unit is cancelled even when stop fails with not loaded",
  () => {
    const root = mkdtempSync(join(scratch, "real-queued-beside-gone-"));
    const realSystemctl = requireRealSystemctl(root);
    if (!realSystemctl) return;
    const barrier = `jig-package-units-barrier-${crypto.randomUUID()}.service`;
    const gone = `jig-host-test-${crypto.randomUUID()}.service`;
    const queued = `jig-unit-test-${crypto.randomUUID()}.service`;
    const releaseFile = join(root, "release");
    try {
      startHeldBarrier(realSystemctl, barrier, releaseFile);
      startRealSleepUnit(gone);
      startRealSleepUnit(queued, { after: barrier, noBlock: true });
      expect(showRealUnit(realSystemctl, queued).job).not.toBe("");
      writeFileSync(join(root, "units"), `${gone}\n${queued}\n`);
      writeRealRaceWrapper(root, realSystemctl, "stop", gone);
      const done = inChild(
        root,
        `await stopPackageTestUnits("units", process.cwd());`,
      );
      expectSpawnExit(
        done,
        0,
        "real queued start cancelled beside vanished unit",
      );
      expect(Number(readFileSync(join(root, "real-code"), "utf8"))).not.toBe(0);
      expect(readFileSync(join(root, "real-stderr"), "utf8")).toContain(
        "not loaded",
      );
      const beforeRelease = showRealUnit(realSystemctl, queued);
      writeFileSync(releaseFile, "");
      waitForBarrierSettled(realSystemctl, barrier);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      expect(beforeRelease).toEqual({ active: "inactive", job: "" });
      expect(listRealUnit(realSystemctl, gone)).toBe("");
      expect(listRealUnit(realSystemctl, queued)).toBe("");
      expect(showRealUnit(realSystemctl, queued)).toEqual({
        active: "inactive",
        job: "",
      });
    } finally {
      writeFileSync(releaseFile, "");
      cleanupRealUnits(realSystemctl, [barrier, gone, queued]);
    }
  },
  15_000,
);

test.skipIf(!hasUserManager)(
  "a real queued start beside a failed clear never runs, even when the look afterwards is slow",
  () => {
    const root = mkdtempSync(join(scratch, "real-queued-beside-clear-"));
    const realSystemctl = requireRealSystemctl(root);
    if (!realSystemctl) return;
    const barrier = `jig-package-units-barrier-${crypto.randomUUID()}.service`;
    const failed = `jig-unit-test-${crypto.randomUUID()}.service`;
    const queued = `jig-host-test-${crypto.randomUUID()}.service`;
    const releaseFile = join(root, "release");
    const marker = join(root, "queued-ran");
    try {
      startRealFailedUnit(failed);
      startHeldBarrier(realSystemctl, barrier, releaseFile);
      startRealSleepUnit(queued, { after: barrier, noBlock: true, marker });
      expect(showRealUnit(realSystemctl, queued).job).not.toBe("");
      writeFileSync(join(root, "units"), `${failed}\n${queued}\n`);
      // Clear the failed unit just before the batch does; the first question
      // after that releases the barrier and gets its answer late.
      writeFakeSystemctl(
        root,
        `
        import { appendFileSync, existsSync, writeFileSync } from "node:fs";
        const real = ${JSON.stringify(realSystemctl)};
        const args = process.argv.slice(2);
        const run = (list) => Bun.spawnSync([real, ...list], { timeout: 10_000 });
        appendFileSync("calls.ndjson", JSON.stringify(args[1]) + "\\n");
        if (args[1] === "reset-failed" && run(args).exitCode !== 0) process.exit(99);
        if (["list-units", "show"].includes(args[1]) && existsSync("real-code")) {
          writeFileSync(${JSON.stringify(releaseFile)}, "");
          await Bun.sleep(1_000);
        }
        const ran = run(args);
        if (args[1] === "reset-failed") writeFileSync("real-code", String(ran.exitCode));
        process.stdout.write(ran.stdout);
        process.stderr.write(ran.stderr);
        process.exit(ran.exitCode);
      `,
      );
      const done = inChild(
        root,
        `await stopPackageTestUnits("units", process.cwd());`,
      );
      expectSpawnExit(done, 0, "real failed clear beside a queued start");
      expect(Number(readFileSync(join(root, "real-code"), "utf8"))).not.toBe(0);
      waitForBarrierSettled(realSystemctl, barrier);
      expect(existsSync(marker)).toBe(false);
      expect(readCalls(root)).toEqual([
        "list-units",
        "reset-failed",
        "stop",
        "show",
      ]);
      expect(listRealUnit(realSystemctl, failed)).toBe("");
      expect(listRealUnit(realSystemctl, queued)).toBe("");
    } finally {
      writeFileSync(releaseFile, "");
      cleanupRealUnits(realSystemctl, [barrier, failed, queued]);
    }
  },
  15_000,
);
