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
      else process.exit(4);
    `,
    );
    const done = inChild(
      root,
      `await stopPackageTestUnits("units", process.cwd());`,
    );
    expectSpawnExit(done, 1, "cleanup with a refused reset");
    expect(done.stderr).toContain(
      `Could not clear package test services ${failed}: reset refused`,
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
      import { appendFileSync, existsSync, writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      const targets = args.slice(args.indexOf("--") + 1);
      if (args.includes("list-units")) {
        appendFileSync("calls.ndjson", JSON.stringify(["list-units", targets]) + "\\n");
        if (!existsSync("stop-called"))
          console.log(${JSON.stringify(running)} + " loaded active running");
      } else if (args.includes("stop")) {
        appendFileSync("calls.ndjson", JSON.stringify(["stop", targets]) + "\\n");
        writeFileSync("stop-called", targets.join(" "));
        console.error(
          "Failed to stop " +
            ${JSON.stringify(running)} +
            ": Unit " +
            ${JSON.stringify(running)} +
            " not loaded.",
        );
        process.exit(5);
      } else process.exit(4);
    `,
    );
    const done = inChild(
      root,
      `await stopPackageTestUnits("units", process.cwd());`,
    );
    expectSpawnExit(done, 0, "stop after unit disappeared");
    const calls = readFileSync(join(root, "calls.ndjson"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(calls).toEqual([
      ["list-units", [running]],
      ["stop", [running]],
      ["list-units", [running]],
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
      import { appendFileSync, existsSync, writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      const targets = args.slice(args.indexOf("--") + 1);
      if (args.includes("list-units")) {
        appendFileSync("calls.ndjson", JSON.stringify(["list-units", targets]) + "\\n");
        if (!existsSync("reset-called"))
          console.log(${JSON.stringify(failed)} + " loaded failed failed");
      } else if (args.includes("reset-failed")) {
        appendFileSync("calls.ndjson", JSON.stringify(["reset-failed", targets]) + "\\n");
        writeFileSync("reset-called", targets.join(" "));
        console.error(
          "Failed to reset failed state of unit " +
            ${JSON.stringify(failed)} +
            ": Unit " +
            ${JSON.stringify(failed)} +
            " not loaded.",
        );
        process.exit(1);
      } else process.exit(4);
    `,
    );
    const done = inChild(
      root,
      `await stopPackageTestUnits("units", process.cwd());`,
    );
    expectSpawnExit(done, 0, "clear after failed unit disappeared");
    const calls = readFileSync(join(root, "calls.ndjson"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(calls).toEqual([
      ["list-units", [failed]],
      ["reset-failed", [failed]],
      ["list-units", [failed]],
    ]);
  },
);

test.skipIf(process.platform === "win32")(
  "when one unit goes and another stays, cleanup fails naming only the one left",
  () => {
    const stopRoot = mkdtempSync(join(scratch, "stop-one-left-"));
    const gone = `jig-first-run-${id(5)}.service`;
    const left = `jig-effects-test-${id(6)}.service`;
    const unrelated = `jig-host-test-${id(9)}.service`;
    writeFileSync(join(stopRoot, "units"), `${gone}\n${left}\n`);
    writeFakeSystemctl(
      stopRoot,
      `
      import { existsSync, writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      const targets = args.slice(args.indexOf("--") + 1);
      if (args.includes("list-units")) {
        if (!existsSync("stop-called"))
          console.log(${JSON.stringify(gone)} + " loaded active running");
        console.log(${JSON.stringify(left)} + " loaded active running");
        console.log(${JSON.stringify(unrelated)} + " loaded active running");
      } else if (args.includes("stop")) {
        writeFileSync("stop-called", targets.join(" "));
        console.error("stop refused");
        process.exit(1);
      } else process.exit(4);
    `,
    );
    const stopDone = inChild(
      stopRoot,
      `await stopPackageTestUnits("units", process.cwd());`,
    );
    expectSpawnExit(stopDone, 1, "one running unit still stands");
    expect(stopDone.stderr).toContain(
      `Could not stop package test services ${left}: stop refused`,
    );
    expect(stopDone.stderr).not.toContain(gone);
    expect(stopDone.stderr).not.toContain(unrelated);
    expect(readFileSync(join(stopRoot, "stop-called"), "utf8")).toBe(
      `${gone} ${left}`,
    );

    const clearRoot = mkdtempSync(join(scratch, "clear-one-left-"));
    const failedGone = `jig-unit-test-${id(5)}.service`;
    const failedLeft = `jig-host-test-${id(6)}.service`;
    writeFileSync(join(clearRoot, "units"), `${failedGone}\n${failedLeft}\n`);
    writeFakeSystemctl(
      clearRoot,
      `
      import { existsSync, writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      const targets = args.slice(args.indexOf("--") + 1);
      if (args.includes("list-units")) {
        if (!existsSync("reset-called"))
          console.log(${JSON.stringify(failedGone)} + " loaded failed failed");
        console.log(${JSON.stringify(failedLeft)} + " loaded failed failed");
        console.log(${JSON.stringify(unrelated)} + " loaded failed failed");
      } else if (args.includes("reset-failed")) {
        writeFileSync("reset-called", targets.join(" "));
        console.error("reset refused");
        process.exit(1);
      } else process.exit(4);
    `,
    );
    const clearDone = inChild(
      clearRoot,
      `await stopPackageTestUnits("units", process.cwd());`,
    );
    expectSpawnExit(clearDone, 1, "one failed unit still stands");
    expect(clearDone.stderr).toContain(
      `Could not clear package test services ${failedLeft}: reset refused`,
    );
    expect(clearDone.stderr).not.toContain(failedGone);
    expect(clearDone.stderr).not.toContain(unrelated);
    expect(readFileSync(join(clearRoot, "reset-called"), "utf8")).toBe(
      `${failedGone} ${failedLeft}`,
    );
  },
);

test.skipIf(process.platform === "win32")(
  "a failing second listing after a failed stop or clear still fails cleanup",
  () => {
    const stopRoot = mkdtempSync(join(scratch, "relist-stop-fail-"));
    const running = `jig-first-run-${id(7)}.service`;
    writeFileSync(join(stopRoot, "units"), `${running}\n`);
    writeFakeSystemctl(
      stopRoot,
      `
      import { existsSync, writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("list-units")) {
        if (existsSync("stop-called")) {
          console.error("bus unavailable");
          process.exit(1);
        }
        console.log(${JSON.stringify(running)} + " loaded active running");
      } else if (args.includes("stop")) {
        writeFileSync("stop-called", "");
        console.error("Failed to stop " + ${JSON.stringify(running)} + ": Unit " + ${JSON.stringify(running)} + " not loaded.");
        process.exit(5);
      } else process.exit(4);
    `,
    );
    const stopDone = inChild(
      stopRoot,
      `await stopPackageTestUnits("units", process.cwd());`,
    );
    expectSpawnExit(stopDone, 1, "second listing fails after stop");
    expect(stopDone.stderr).toContain(
      "Could not list package test services: bus unavailable",
    );

    const clearRoot = mkdtempSync(join(scratch, "relist-clear-fail-"));
    const failed = `jig-unit-test-${id(7)}.service`;
    const otherRunning = `jig-effects-test-${id(8)}.service`;
    writeFileSync(join(clearRoot, "units"), `${failed}\n${otherRunning}\n`);
    writeFakeSystemctl(
      clearRoot,
      `
      import { existsSync, writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("list-units")) {
        if (existsSync("reset-called")) {
          console.error("bus unavailable");
          process.exit(1);
        }
        console.log(${JSON.stringify(failed)} + " loaded failed failed");
        console.log(${JSON.stringify(otherRunning)} + " loaded active running");
      } else if (args.includes("reset-failed")) {
        writeFileSync("reset-called", "");
        console.error("Failed to reset failed state of unit " + ${JSON.stringify(failed)} + ": Unit " + ${JSON.stringify(failed)} + " not loaded.");
        process.exit(1);
      } else if (args.includes("stop")) {
        writeFileSync("stopped", args.slice(args.indexOf("--") + 1).join(" "));
      } else process.exit(4);
    `,
    );
    const clearDone = inChild(
      clearRoot,
      `await stopPackageTestUnits("units", process.cwd());`,
    );
    expectSpawnExit(clearDone, 1, "second listing fails after clear");
    expect(clearDone.stderr).toContain(
      "Could not list package test services: bus unavailable",
    );
    expect(readFileSync(join(clearRoot, "stopped"), "utf8")).toBe(otherRunning);
  },
);

test.skipIf(!hasUserManager)(
  "a real user unit that stops between list and stop does not fail cleanup",
  () => {
    const root = mkdtempSync(join(scratch, "real-stop-gone-"));
    const realSystemctl = Bun.which("systemctl");
    expect(realSystemctl).toBeTruthy();
    if (!realSystemctl) return;
    expect(resolve(realSystemctl).startsWith(`${resolve(root)}/`)).toBe(false);
    const unit = `jig-host-test-${crypto.randomUUID()}.service`;
    try {
      const started = Bun.spawnSync(
        [
          "systemd-run",
          "--user",
          "--quiet",
          "--collect",
          `--unit=${unit}`,
          ...fixtureUnitLimits.flatMap((property) => ["-p", property]),
          "/bin/sleep",
          "60",
        ],
        { timeout: 10_000 },
      );
      expectSpawnExit(started, 0, "start real harmless unit");
      writeFileSync(join(root, "units"), `${unit}\n`);
      writeFakeSystemctl(
        root,
        `
        import { existsSync, writeFileSync } from "node:fs";
        const real = ${JSON.stringify(realSystemctl)};
        const unit = ${JSON.stringify(unit)};
        const args = process.argv.slice(2);
        if (args.includes("stop") && !existsSync("raced")) {
          writeFileSync("raced", "");
          const early = Bun.spawnSync([real, "--user", "stop", "--", unit], { timeout: 10_000 });
          if (early.exitCode !== 0) process.exit(99);
        }
        const ran = Bun.spawnSync([real, ...args], { timeout: 10_000 });
        if (args.includes("stop")) {
          writeFileSync("real-stop-code", String(ran.exitCode));
          writeFileSync("real-stop-stderr", ran.stderr.toString());
        }
        process.stdout.write(ran.stdout);
        process.stderr.write(ran.stderr);
        process.exit(ran.exitCode);
      `,
      );
      const done = inChild(
        root,
        `await stopPackageTestUnits("units", process.cwd());`,
      );
      expectSpawnExit(done, 0, "real unit disappeared before stop");
      expect(
        Number(readFileSync(join(root, "real-stop-code"), "utf8")),
      ).not.toBe(0);
      expect(readFileSync(join(root, "real-stop-stderr"), "utf8")).toContain(
        "not loaded",
      );
      const after = Bun.spawnSync(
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
      expectSpawnExit(after, 0, "check real unit unloaded");
      expect(after.stdout.toString().trim()).toBe("");
    } finally {
      Bun.spawnSync([realSystemctl, "--user", "stop", "--", unit], {
        timeout: 10_000,
      });
      Bun.spawnSync([realSystemctl, "--user", "reset-failed", "--", unit], {
        timeout: 10_000,
      });
    }
  },
);

test.skipIf(!hasUserManager)(
  "a real failed user unit cleared between list and clear does not fail cleanup",
  () => {
    const root = mkdtempSync(join(scratch, "real-clear-gone-"));
    const realSystemctl = Bun.which("systemctl");
    expect(realSystemctl).toBeTruthy();
    if (!realSystemctl) return;
    expect(resolve(realSystemctl).startsWith(`${resolve(root)}/`)).toBe(false);
    const unit = `jig-unit-test-${crypto.randomUUID()}.service`;
    try {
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
      writeFileSync(join(root, "units"), `${unit}\n`);
      writeFakeSystemctl(
        root,
        `
        import { existsSync, writeFileSync } from "node:fs";
        const real = ${JSON.stringify(realSystemctl)};
        const unit = ${JSON.stringify(unit)};
        const args = process.argv.slice(2);
        if (args.includes("reset-failed") && !existsSync("raced")) {
          writeFileSync("raced", "");
          const early = Bun.spawnSync([real, "--user", "reset-failed", "--", unit], { timeout: 10_000 });
          if (early.exitCode !== 0) process.exit(99);
        }
        const ran = Bun.spawnSync([real, ...args], { timeout: 10_000 });
        if (args.includes("reset-failed")) {
          writeFileSync("real-clear-code", String(ran.exitCode));
          writeFileSync("real-clear-stderr", ran.stderr.toString());
        }
        process.stdout.write(ran.stdout);
        process.stderr.write(ran.stderr);
        process.exit(ran.exitCode);
      `,
      );
      const done = inChild(
        root,
        `await stopPackageTestUnits("units", process.cwd());`,
      );
      expectSpawnExit(done, 0, "real failed unit cleared before reset-failed");
      expect(
        Number(readFileSync(join(root, "real-clear-code"), "utf8")),
      ).not.toBe(0);
      expect(readFileSync(join(root, "real-clear-stderr"), "utf8")).toContain(
        "not loaded",
      );
      const after = Bun.spawnSync(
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
      expectSpawnExit(after, 0, "check real failed unit cleared");
      expect(after.stdout.toString().trim()).toBe("");
    } finally {
      Bun.spawnSync([realSystemctl, "--user", "stop", "--", unit], {
        timeout: 10_000,
      });
      Bun.spawnSync([realSystemctl, "--user", "reset-failed", "--", unit], {
        timeout: 10_000,
      });
    }
  },
);
