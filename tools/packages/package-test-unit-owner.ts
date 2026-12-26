import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { nameProcess } from "../../packages/dispatcher/src/host/process.ts";
import { Defect } from "../../plugin/shared/outcome.ts";
import { registerPackageTestUnit } from "./package-test-units.ts";

export const fixtureUnitLimits = ["TasksMax=2000", "MemoryMax=20G"];

/** Start the lifetime monitor before presenting the dispatcher to systemd.
 * The manager stops the bound dispatcher when its test or its files go away.
 */
export function startGuardedUnit(
  unit: string,
  files: {
    directory: string;
    program?: string;
    installedUnitFiles?: readonly string[];
  },
  start: (dependencies: string[]) => void,
): Disposable {
  registerPackageTestUnit(unit);
  const owner = nameProcess(process.pid);
  if (!owner) throw new Defect("Cannot identify the package test process");

  const guard = unit.replace(/\.service$/, "-owner.service");
  const lease = join(files.directory, `.${guard}`);
  const release = () => rmSync(lease, { force: true });
  writeFileSync(lease, "", { flag: "wx" });
  try {
    const started = Bun.spawnSync(
      [
        "systemd-run",
        "--user",
        "--quiet",
        "--collect",
        "--service-type=exec",
        "--expand-environment=no",
        `--unit=${guard}`,
        `--setenv=HOME=${process.env.HOME}`,
        ...fixtureUnitLimits.flatMap((property) => ["-p", property]),
        process.execPath,
        "--no-install",
        "--no-env-file",
        import.meta.path,
        String(owner.pid),
        owner.start,
        unit,
        lease,
        files.program ?? files.directory,
        ...(files.installedUnitFiles ?? []),
      ],
      { timeout: 10_000 },
    );
    expectSpawnExit(started, 0, "start package test unit owner");
    start([`BindsTo=${guard}`, `After=${guard}`]);
    return { [Symbol.dispose]: release };
  } catch (error) {
    release();
    throw error;
  }
}

if (import.meta.main) {
  const [, , pid, identity, unit, lease, program, ...unitFiles] = process.argv;
  if (!pid || !identity || !unit || !lease || !program)
    throw new Defect("Missing package test unit owner arguments");
  try {
    while (
      existsSync(lease) &&
      existsSync(program) &&
      nameProcess(Number(pid))?.start === identity
    ) {
      await Bun.sleep(200);
    }
  } finally {
    rmSync(lease, { force: true });
    // The first-run tests install the real unit and a drop-in on disk.
    if (unitFiles.length > 0) {
      // Stop before removing the fragment that records BindsTo. If the
      // request fails, leaving the guard still stops the bound service.
      Bun.spawnSync(["systemctl", "--user", "stop", unit], { timeout: 65_000 });
      for (const file of unitFiles)
        rmSync(file, { recursive: true, force: true });
    }
  }
}
