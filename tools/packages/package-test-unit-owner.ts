import {
  existsSync,
  lstatSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

function leaseRecord(
  unit: string,
  pid: string,
  identity: string,
  unitFiles: readonly string[],
): string {
  return `${JSON.stringify({
    unit,
    pid,
    identity,
    unitFiles: unitFiles.map((file) => resolve(file)),
  })}\n`;
}

function hasOwnLease(lease: string, expected: string): boolean {
  try {
    const info = lstatSync(lease);
    return (
      info.isFile() &&
      info.size === Buffer.byteLength(expected) &&
      readFileSync(lease, "utf8") === expected
    );
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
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
  const rawUnitFiles = files.installedUnitFiles ?? [];
  assertInstalledUnitFiles(unit, rawUnitFiles);
  const unitFiles = rawUnitFiles.map((file) => resolve(file));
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
  const lease = resolve(join(files.directory, `.${guard}`));
  const program = resolve(files.program ?? files.directory);
  const expectedLease = leaseRecord(
    unit,
    String(owner.pid),
    owner.start,
    unitFiles,
  );
  const release = () => {
    if (hasOwnLease(lease, expectedLease)) rmSync(lease, { force: true });
  };
  let guardStarted = false;
  writeFileSync(lease, expectedLease, { flag: "wx" });
  try {
    const started = Bun.spawnSync(
      [
        "systemd-run",
        "--user",
        "--quiet",
        "--collect",
        "--service-type=notify",
        "-p",
        "NotifyAccess=all",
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
        program,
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
    if (!hasOwnLease(lease, expectedLease) || !guardActive)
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
  if (!/^[1-9]\d*$/.test(pid))
    throw new Defect(`Invalid package test unit owner pid: ${pid}`);
  assertPackageTestUnit(unit);
  assertInstalledUnitFiles(unit, unitFiles);
  if (basename(resolve(lease)) !== `.${guardName(unit)}`)
    throw new Defect(`Invalid package test unit lease path for ${unit}`);
  const expectedLease = leaseRecord(unit, pid, identity, unitFiles);
  if (!hasOwnLease(lease, expectedLease)) {
    console.error(
      `Refusing to stop or remove ${unit}: no matching lease for this run at ${lease}`,
    );
    process.exitCode = 1;
  } else {
    try {
      if (process.env.NOTIFY_SOCKET) {
        const notified = Bun.spawnSync(["systemd-notify", "--ready"], {
          timeout: 5_000,
        });
        if (notified.exitCode !== 0)
          throw new Defect(
            `Failed to notify systemd readiness for ${unit}: ${notified.stderr.toString().trim()}`,
          );
      }
      while (
        hasOwnLease(lease, expectedLease) &&
        existsSync(program) &&
        nameProcess(Number(pid))?.start === identity
      ) {
        await Bun.sleep(200);
      }
    } finally {
      if (hasOwnLease(lease, expectedLease)) rmSync(lease, { force: true });
      removeInstalledUnit(unit, unitFiles);
    }
  }
}
