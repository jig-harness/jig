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

interface RefusedAction {
  verb: "clear" | "stop";
  targets: string[];
  said: string;
}

/**
 * Take one look at the units the refused actions named, and report those that
 * still stand: a unit can unload by itself after the listing. An unloaded unit
 * shows as inactive too; any other answer, or none, means that it stands.
 */
async function reportStanding(
  refused: RefusedAction[],
  cwd: string,
): Promise<string[]> {
  const look = await runRooted(
    [
      ...["systemctl", "--user", "show", "--all"],
      ...["-p", "Id", "-p", "ActiveState", "-p", "Job", "--"],
      ...refused.flatMap(({ targets }) => targets),
    ],
    { cwd, timeoutSec: 10 },
  );
  const looked = look.reported && look.code === 0;
  const shown = look.stdout.split(/\n{2,}/).map((block) => block.split("\n"));
  const isHarmless = (unit: string) =>
    looked &&
    shown.some((lines) =>
      [`Id=${unit}`, "ActiveState=inactive", "Job="].every((field) =>
        lines.includes(field),
      ),
    );
  const problems = refused
    .map((action) => ({
      ...action,
      standing: action.targets.filter((unit) => !isHarmless(unit)),
    }))
    .filter(({ standing }) => standing.length > 0)
    .map(
      ({ verb, standing, said }) =>
        `Could not ${verb} package test services ${standing.join(", ")}; systemctl said: ${said.trim()}`,
    );
  if (!looked)
    problems.push(
      `Could not inspect package test services: ${look.output.trim()}`,
    );
  return problems;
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
  // Both run, with nothing between them, before anything is looked at again: a
  // queued start among the remaining units could otherwise run meanwhile.
  const refused: RefusedAction[] = [];
  if (failed.length > 0) {
    const cleared = await runRooted(
      [...command, "reset-failed", "--", ...failed],
      { cwd, timeoutSec: 10 },
    );
    if (!cleared.reported || cleared.code !== 0)
      refused.push({ verb: "clear", targets: failed, said: cleared.output });
  }
  if (remaining.length > 0) {
    const stopped = await runRooted([...command, "stop", "--", ...remaining], {
      cwd,
      timeoutSec: 65,
    });
    if (!stopped.reported || stopped.code !== 0)
      refused.push({ verb: "stop", targets: remaining, said: stopped.output });
  }
  if (refused.length === 0) return;
  const problems = await reportStanding(refused, cwd);
  if (problems.length > 0) throw new Defect(problems.join("\n"));
}
