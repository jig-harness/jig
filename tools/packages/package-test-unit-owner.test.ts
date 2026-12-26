import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eventually, hasUserManager } from "./dispatcher-host-fixture.ts";

const monitor = join(import.meta.dir, "package-test-unit-owner.ts");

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
