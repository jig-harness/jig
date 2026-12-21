import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { Defect } from "../../plugin/shared/outcome.ts";
import { runRooted } from "./child.ts";

export const PACKAGE_UNIT_LOG = "JIG_PACKAGE_TEST_UNITS";

const FIXTURE_UNIT = /^jig-(?:first-run|host-test)-[a-f0-9-]{36}\.service$/;

/** Record ownership before starting a service outside the test's process group. */
export function registerPackageTestUnit(unit: string): void {
  const log = process.env[PACKAGE_UNIT_LOG];
  if (!log) return;
  if (!FIXTURE_UNIT.test(unit))
    throw new Defect(`Invalid package test unit: ${unit}`);
  appendFileSync(log, `${unit}\n`);
}

/** Stop this batch's remaining units even when the test could not run teardown. */
export async function stopPackageTestUnits(
  path: string,
  cwd: string,
): Promise<void> {
  if (!existsSync(path)) return;
  const units = [
    ...new Set(readFileSync(path, "utf8").split("\n").filter(Boolean)),
  ];
  if (units.length === 0) return;
  if (!units.every((unit) => FIXTURE_UNIT.test(unit)))
    throw new Defect("Invalid service in package test unit log");
  const command = ["systemctl", "--user"];
  const listed = await runRooted(
    [
      ...command,
      "list-units",
      "--all",
      "--plain",
      "--no-legend",
      "--no-pager",
      "--",
      ...units,
    ],
    { cwd, timeoutSec: 10 },
  );
  if (!listed.reported || listed.code !== 0)
    throw new Defect(
      `Could not list package test services: ${listed.output.trim()}`,
    );
  const loaded = new Set(
    listed.stdout.split("\n").map((line) => line.trim().split(/\s+/, 1)[0]),
  );
  const remaining = units.filter((unit) => loaded.has(unit));
  if (remaining.length === 0) return;
  const stopped = await runRooted([...command, "stop", "--", ...remaining], {
    cwd,
    timeoutSec: 65,
  });
  if (!stopped.reported || stopped.code !== 0)
    throw new Defect(
      `Could not stop package test services ${remaining.join(", ")}: ${stopped.output.trim()}`,
    );
}
