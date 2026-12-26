import { existsSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { nameProcess } from "../../packages/dispatcher/src/host/process.ts";
import { Defect } from "../../plugin/shared/outcome.ts";
import {
  assertPackageTestUnit,
  registerPackageTestUnit,
} from "./package-test-units.ts";

export const fixtureUnitLimits = ["TasksMax=2000", "MemoryMax=20G"];

function guardName(unit: string): string {
  return unit.replace(/\.service$/, "-owner.service");
}

function assertInstalledUnitFiles(
  unit: string,
  unitFiles: readonly string[],
): void {
  for (const file of unitFiles) {
    const name = file ? basename(resolve(file)) : "";
    if (name !== unit && name !== `${unit}.d`)
      throw new Defect(`Invalid installed unit path for ${unit}: ${file}`);
  }
}

function removeInstalledUnit(unit: string, unitFiles: readonly string[]): void {
  assertPackageTestUnit(unit);
  assertInstalledUnitFiles(unit, unitFiles);
  if (unitFiles.length === 0) return;
  // Stop before removing the fragment that records BindsTo.
  Bun.spawnSync(["systemctl", "--user", "stop", "--", unit], {
    timeout: 65_000,
  });
  for (const file of unitFiles) rmSync(file, { recursive: true, force: true });
}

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
  assertPackageTestUnit(unit);
  const unitFiles = files.installedUnitFiles ?? [];
  assertInstalledUnitFiles(unit, unitFiles);
  const existing = Bun.spawnSync(
    ["systemctl", "--user", "show", "-p", "LoadState", "--value", "--", unit],
    { timeout: 10_000 },
  );
  expectSpawnExit(existing, 0, "check package test unit state");
  if (existing.stdout.toString().trim() !== "not-found")
    throw new Defect(`Package test unit already exists: ${unit}`);

  registerPackageTestUnit(unit);
  const owner = nameProcess(process.pid);
  if (!owner) throw new Defect("Cannot identify the package test process");

  const guard = guardName(unit);
  const lease = join(files.directory, `.${guard}`);
  const release = () => rmSync(lease, { force: true });
  let guardStarted = false;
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
        ...unitFiles,
      ],
      { timeout: 10_000 },
    );
    expectSpawnExit(started, 0, "start package test unit owner");
    guardStarted = true;
    start([`BindsTo=${guard}`, `After=${guard}`]);
    const guardActive =
      Bun.spawnSync(
        ["systemctl", "--user", "is-active", "--quiet", "--", guard],
        {
          timeout: 10_000,
        },
      ).exitCode === 0;
    if (!existsSync(lease) || !guardActive)
      throw new Defect("Package test unit lost its owner during setup");
    return { [Symbol.dispose]: release };
  } catch (error) {
    release();
    // Setup can finish writing after the monitor has already exited or died.
    if (guardStarted) removeInstalledUnit(unit, unitFiles);
    throw error;
  }
}

if (import.meta.main) {
  const [, , pid, identity, unit, lease, program, ...unitFiles] = process.argv;
  if (!pid || !identity || !unit || !lease || !program)
    throw new Defect("Missing package test unit owner arguments");
  assertPackageTestUnit(unit);
  assertInstalledUnitFiles(unit, unitFiles);
  if (basename(resolve(lease)) !== `.${guardName(unit)}`)
    throw new Defect(`Invalid package test unit lease path for ${unit}`);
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
    removeInstalledUnit(unit, unitFiles);
  }
}
