import { expect, test } from "bun:test";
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
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../lib/test-helpers/expect-spawn-exit.ts";
import { eventually, hasUserManager } from "./dispatcher-host-fixture.ts";
import {
  fixtureUnitLimits,
  startGuardedUnit,
} from "./package-test-unit-owner.ts";

const monitor = join(import.meta.dir, "package-test-unit-owner.ts");

function systemctl(...args: string[]) {
  return Bun.spawnSync(["systemctl", "--user", ...args], { timeout: 10_000 });
}

function unitProperty(name: string, property: string) {
  return systemctl("show", "-p", property, "--value", "--", name)
    .stdout.toString()
    .trim();
}

function userUnitsDir() {
  const runtime =
    process.env.XDG_RUNTIME_DIR ||
    (process.getuid ? `/run/user/${process.getuid()}` : undefined);
  return runtime ? join(runtime, "systemd", "user") : undefined;
}

test
  .skipIf(!hasUserManager)
  .each(["test process is killed", "fixture program is removed"])(
  "collects a running package test service when the %s",
  async (event) => {
    const directory = mkdtempSync(join(tmpdir(), "jig-unit-owner-"));
    const unit = `jig-host-test-${crypto.randomUUID()}.service`;
    const guard = unit.replace(/\.service$/, "-owner.service");
    const program = join(directory, "dispatcher");
    writeFileSync(program, "exec /bin/sleep 60\n");
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `
          import { fixtureUnitLimits, startGuardedUnit } from ${JSON.stringify(monitor)};
          import { expectSpawnExit } from ${JSON.stringify(join(import.meta.dir, "../../lib/test-helpers/expect-spawn-exit.ts"))};
          const [unit, directory, program] = process.argv.slice(-3);
          using owner = startGuardedUnit(unit, { directory, program }, (dependencies) => {
            const started = Bun.spawnSync([
              "systemd-run", "--user", "--collect", "--quiet",
              "--service-type=exec", "--unit=" + unit,
              ...[...fixtureUnitLimits, ...dependencies, "Restart=on-failure"].flatMap((value) => ["-p", value]),
              "/bin/sh", program,
            ]);
            expectSpawnExit(started, 0, "start dispatcher stand-in");
          });
          await Bun.sleep(20_000);
        `,
        unit,
        directory,
        program,
      ],
      { cwd: directory, stderr: "inherit" },
    );
    const control = (...args: string[]) =>
      Bun.spawnSync(["systemctl", "--user", ...args], { timeout: 10_000 });
    const loadState = (name: string) =>
      control("show", "-p", "LoadState", "--value", name)
        .stdout.toString()
        .trim();
    try {
      await eventually(
        "the live fixture process",
        () => control("is-active", "--quiet", unit).exitCode === 0,
        5_000,
      );
      if (event === "test process is killed") {
        child.kill("SIGKILL");
        await child.exited;
        expect(child.signalCode).toBe("SIGKILL");
      } else {
        rmSync(program);
      }
      await eventually(
        "the two services to be collected",
        () =>
          loadState(unit) === "not-found" && loadState(guard) === "not-found",
        5_000,
      );
    } finally {
      child.kill();
      await child.exited;
      control("stop", unit, guard);
      rmSync(directory, { recursive: true, force: true });
    }
  },
  15_000,
);

test
  .skipIf(!hasUserManager)
  .each([
    "start fails after monitor exits",
    "start returns after monitor exits",
  ])(
  "removes late installed unit files when %s",
  async (mode) => {
    const units = userUnitsDir();
    if (!units) throw new Error("No user systemd runtime directory");
    const directory = mkdtempSync(join(tmpdir(), "jig-unit-owner-race-"));
    const unit = `jig-first-run-${crypto.randomUUID()}.service`;
    const guard = unit.replace(/\.service$/, "-owner.service");
    const program = join(directory, "main.js");
    writeFileSync(program, "console.log(1);\n");
    const unitFile = join(units, unit);
    const dropIn = join(units, `${unit}.d`);
    let owner: Disposable | undefined;
    try {
      expect(() => {
        owner = startGuardedUnit(
          unit,
          { directory, program, installedUnitFiles: [unitFile, dropIn] },
          (dependencies) => {
            rmSync(program);
            const until = performance.now() + 5_000;
            while (
              performance.now() < until &&
              unitProperty(guard, "LoadState") !== "not-found"
            ) {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
            }
            mkdirSync(dropIn, { recursive: true });
            writeFileSync(
              join(dropIn, "test.conf"),
              [
                "[Unit]",
                ...dependencies,
                "StartLimitIntervalSec=0",
                "CollectMode=inactive-or-failed",
                "[Service]",
                ...fixtureUnitLimits,
                "RestartSec=100ms",
                "",
              ].join("\n"),
            );
            writeFileSync(
              unitFile,
              [
                "[Unit]",
                "Description=late startup race fixture",
                "[Service]",
                "ExecStart=/bin/sleep 60",
                "Restart=on-failure",
                "",
              ].join("\n"),
            );
            expectSpawnExit(systemctl("daemon-reload"), 0, "daemon-reload");
            if (mode === "start fails after monitor exits") {
              const started = systemctl("start", "--", unit);
              expectSpawnExit(started, 0, "systemctl start");
            }
          },
        );
      }).toThrow();
      expect(existsSync(unitFile)).toBe(false);
      expect(existsSync(dropIn)).toBe(false);
      await eventually(
        "the unit and monitor to be unloaded",
        () =>
          unitProperty(unit, "LoadState") === "not-found" &&
          unitProperty(guard, "LoadState") === "not-found",
        5_000,
      );
    } finally {
      owner?.[Symbol.dispose]();
      systemctl("stop", "--", unit, guard);
      systemctl("reset-failed", "--", unit, guard);
      rmSync(unitFile, { force: true });
      rmSync(dropIn, { recursive: true, force: true });
      systemctl("daemon-reload");
      rmSync(directory, { recursive: true, force: true });
    }
  },
  15_000,
);

test.skipIf(!hasUserManager)(
  "refuses invalid, wildcard, bad-path, and already-loaded units without touching them",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "jig-unit-owner-safety-"));
    const program = join(directory, "dispatcher");
    writeFileSync(program, "exec /bin/sleep 60\n");
    const unrelatedFile = join(directory, "unrelated.txt");
    writeFileSync(unrelatedFile, "keep");
    const tag = crypto.randomUUID().slice(0, 8);
    const nonFixture = `jig-safety-probe-${tag}.service`;
    const wild1 = `jig-safety-wild-${tag}-1.service`;
    const wild2 = `jig-safety-wild-${tag}-2.service`;
    const preExisting = `jig-first-run-${crypto.randomUUID()}.service`;
    const freshValid = `jig-first-run-${crypto.randomUUID()}.service`;
    const active = (u: string) =>
      systemctl("is-active", "--quiet", "--", u).exitCode === 0;
    const prevLog = process.env.JIG_PACKAGE_TEST_UNITS;
    try {
      delete process.env.JIG_PACKAGE_TEST_UNITS;
      for (const u of [nonFixture, wild1, wild2, preExisting]) {
        const ran = Bun.spawnSync([
          "systemd-run",
          "--user",
          "--quiet",
          "--collect",
          "--service-type=exec",
          `--unit=${u}`,
          ...fixtureUnitLimits.flatMap((property) => ["-p", property]),
          "/bin/sleep",
          "60",
        ]);
        expectSpawnExit(ran, 0, `start ${u}`);
      }
      for (const bad of [
        "",
        nonFixture,
        `jig-safety-wild-${tag}-*.service`,
        `jig-host-test-${crypto.randomUUID()}`,
        "--all",
      ]) {
        expect(() =>
          startGuardedUnit(
            bad,
            { directory, program, installedUnitFiles: [unrelatedFile] },
            () => {
              throw new Error("must not start");
            },
          ),
        ).toThrow("Invalid package test unit");
      }
      expect(() =>
        startGuardedUnit(
          freshValid,
          { directory, program, installedUnitFiles: [unrelatedFile] },
          () => {
            throw new Error("must not start");
          },
        ),
      ).toThrow("Invalid installed unit path");
      expect(() =>
        startGuardedUnit(
          preExisting,
          {
            directory,
            program,
            installedUnitFiles: [join(directory, preExisting)],
          },
          () => {
            throw new Error("must not start");
          },
        ),
      ).toThrow("Package test unit already exists");

      // Direct monitor CLI must also refuse invalid names and unrelated files.
      for (const args of [
        [
          String(process.pid),
          "mismatch",
          `jig-safety-wild-${tag}-*.service`,
          join(directory, "lease"),
          program,
          unrelatedFile,
        ],
        [
          String(process.pid),
          "mismatch",
          nonFixture,
          join(directory, "lease"),
          program,
          unrelatedFile,
        ],
        [
          String(process.pid),
          "mismatch",
          freshValid,
          join(
            directory,
            `.${freshValid.replace(/\.service$/, "-owner.service")}`,
          ),
          program,
          unrelatedFile,
        ],
        [String(process.pid), "mismatch", freshValid, unrelatedFile, program],
      ]) {
        const cli = Bun.spawnSync(
          [process.execPath, "--no-install", "--no-env-file", monitor, ...args],
          { cwd: directory, timeout: 10_000 },
        );
        expectSpawnExitNot(cli, 0, "refuse invalid monitor CLI args");
      }

      await Bun.sleep(400);
      expect(active(nonFixture)).toBe(true);
      expect(active(wild1)).toBe(true);
      expect(active(wild2)).toBe(true);
      expect(active(preExisting)).toBe(true);
      expect(existsSync(unrelatedFile)).toBe(true);
    } finally {
      if (prevLog !== undefined) process.env.JIG_PACKAGE_TEST_UNITS = prevLog;
      for (const u of [
        nonFixture,
        nonFixture.replace(/\.service$/, "-owner.service"),
        wild1,
        wild2,
        preExisting,
        preExisting.replace(/\.service$/, "-owner.service"),
        freshValid,
        freshValid.replace(/\.service$/, "-owner.service"),
      ]) {
        systemctl("stop", "--", u);
        systemctl("reset-failed", "--", u);
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
  15_000,
);

test.skipIf(!hasUserManager)(
  "collects a restarting service on SIGKILL without touching sibling or concurrent units",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "jig-unit-owner-restart-"));
    const idA = crypto.randomUUID();
    const unitA = `jig-host-test-${idA}.service`;
    const guardA = unitA.replace(/\.service$/, "-owner.service");
    const sibling = `jig-host-test-${idA}-sibling.service`;
    const unitB = `jig-host-test-${crypto.randomUUID()}.service`;
    const guardB = unitB.replace(/\.service$/, "-owner.service");
    const startsFile = join(directory, "starts");
    const progA = join(directory, "dispatcher-a");
    const progB = join(directory, "dispatcher-b");
    writeFileSync(progA, `echo x >> ${JSON.stringify(startsFile)}\nexit 1\n`);
    writeFileSync(progB, "exec /bin/sleep 60\n");

    const active = (u: string) =>
      systemctl("is-active", "--quiet", "--", u).exitCode === 0;
    let ownerB: Disposable | undefined;
    let child: Bun.Subprocess | undefined;
    try {
      const sibRan = Bun.spawnSync([
        "systemd-run",
        "--user",
        "--quiet",
        "--collect",
        "--service-type=exec",
        `--unit=${sibling}`,
        ...fixtureUnitLimits.flatMap((property) => ["-p", property]),
        "/bin/sleep",
        "60",
      ]);
      expectSpawnExit(sibRan, 0, "start prefix sibling");

      ownerB = startGuardedUnit(
        unitB,
        { directory, program: progB },
        (dependencies) => {
          const ran = Bun.spawnSync([
            "systemd-run",
            "--user",
            "--quiet",
            "--collect",
            "--service-type=exec",
            `--unit=${unitB}`,
            ...[...fixtureUnitLimits, ...dependencies].flatMap((value) => [
              "-p",
              value,
            ]),
            "/bin/sh",
            progB,
          ]);
          expectSpawnExit(ran, 0, "start concurrent unit B");
        },
      );

      child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "-e",
          `
            import { fixtureUnitLimits, startGuardedUnit } from ${JSON.stringify(monitor)};
            import { expectSpawnExit } from ${JSON.stringify(join(import.meta.dir, "../../lib/test-helpers/expect-spawn-exit.ts"))};
            const [unit, directory, program] = process.argv.slice(-3);
            using owner = startGuardedUnit(unit, { directory, program }, (dependencies) => {
              const started = Bun.spawnSync([
                "systemd-run", "--user", "--collect", "--quiet",
                "--service-type=exec", "--unit=" + unit,
                ...[...fixtureUnitLimits, ...dependencies, "Restart=on-failure", "RestartSec=3s"].flatMap((value) => ["-p", value]),
                "/bin/sh", program,
              ]);
              expectSpawnExit(started, 0, "start restarting stand-in");
            });
            await Bun.sleep(20_000);
          `,
          unitA,
          directory,
          progA,
        ],
        { cwd: directory, stderr: "inherit" },
      );

      await eventually(
        "unit A queued for restart",
        () =>
          unitProperty(unitA, "ActiveState") === "activating" &&
          unitProperty(unitA, "SubState") === "auto-restart",
        5_000,
      );
      child.kill("SIGKILL");
      await child.exited;
      expect(child.signalCode).toBe("SIGKILL");

      await eventually(
        "restarting unit A and its monitor to be collected",
        () =>
          unitProperty(unitA, "LoadState") === "not-found" &&
          unitProperty(guardA, "LoadState") === "not-found",
        5_000,
      );
      expect(readFileSync(startsFile, "utf8").trim().split("\n")).toHaveLength(
        1,
      );
      expect(active(sibling)).toBe(true);
      expect(active(unitB)).toBe(true);
    } finally {
      child?.kill("SIGKILL");
      if (child) await child.exited;
      ownerB?.[Symbol.dispose]();
      for (const u of [unitA, guardA, sibling, unitB, guardB]) {
        systemctl("stop", "--", u);
        systemctl("reset-failed", "--", u);
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
  15_000,
);
