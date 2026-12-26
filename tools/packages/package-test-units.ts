import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { Defect } from "../../plugin/shared/outcome.ts";
import { runRooted } from "./child.ts";

export const PACKAGE_UNIT_LOG = "JIG_PACKAGE_TEST_UNITS";

const FIXTURE_UNIT =
  /^jig-(?:first-run|host-test|unit-test|effects-test)-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.service$/;

/** Refuse any name that is not one exact package-test fixture unit. */
export function assertPackageTestUnit(unit: string): void {
  if (!FIXTURE_UNIT.test(unit))
    throw new Defect(`Invalid package test unit: ${unit}`);
}

/** Record ownership before starting a service outside the test's process group. */
export function registerPackageTestUnit(unit: string): void {
  assertPackageTestUnit(unit);
  const log = process.env[PACKAGE_UNIT_LOG];
  if (!log) return;
  appendFileSync(log, `${unit}\n`);
}

/** Stop this batch's remaining units and clear its failed ones even when the test could not run teardown. */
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
  const states = new Map(
    listed.stdout
      .split("\n")
      .map((line) => line.trim().split(/\s+/, 3))
      .filter((fields) => fields[0] !== undefined && fields.length >= 3)
      .map(([unit, , active]) => [unit, active] as const),
  );
  const failed = units.filter((unit) => states.get(unit) === "failed");
  const remaining = units.filter(
    (unit) => states.has(unit) && states.get(unit) !== "failed",
  );
  // Both run before either failure is reported, so one cannot strand the other.
  const problems: string[] = [];
  if (failed.length > 0) {
    const cleared = await runRooted(
      [...command, "reset-failed", "--", ...failed],
      { cwd, timeoutSec: 10 },
    );
    if (!cleared.reported || cleared.code !== 0)
      problems.push(
        `Could not clear package test services ${failed.join(", ")}: ${cleared.output.trim()}`,
      );
  }
  if (remaining.length > 0) {
    const stopped = await runRooted([...command, "stop", "--", ...remaining], {
      cwd,
      timeoutSec: 65,
    });
    if (!stopped.reported || stopped.code !== 0)
      problems.push(
        `Could not stop package test services ${remaining.join(", ")}: ${stopped.output.trim()}`,
      );
  }
  if (problems.length > 0) throw new Defect(problems.join("\n"));
}
