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

type ListedUnits =
  | { readonly ok: true; readonly states: Map<string, string> }
  | { readonly ok: false; readonly message: string };

function isStanding(active: string | undefined): boolean {
  return active !== undefined && active !== "inactive";
}

async function listPackageTestUnits(
  command: readonly string[],
  units: readonly string[],
  cwd: string,
): Promise<ListedUnits> {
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
    return {
      ok: false,
      message: `Could not list package test services: ${listed.output.trim()}`,
    };
  const states = new Map<string, string>();
  for (const line of listed.stdout.split("\n")) {
    const [unit, , active] = line.trim().split(/\s+/, 3);
    if (unit && active) states.set(unit, active);
  }
  return { ok: true, states };
}

async function runUnitAction(
  command: readonly string[],
  action: {
    readonly verb: "clear" | "stop";
    readonly subcommand: "reset-failed" | "stop";
    readonly timeoutSec: number;
  },
  targets: readonly string[],
  cwd: string,
): Promise<string[]> {
  if (targets.length === 0) return [];
  const ran = await runRooted(
    [...command, action.subcommand, "--", ...targets],
    { cwd, timeoutSec: action.timeoutSec },
  );
  if (!ran.reported)
    return [
      `Could not ${action.verb} package test services ${targets.join(", ")}: ${ran.output.trim()}`,
    ];
  if (ran.code === 0) return [];
  // A fixture unit can unload or be stopped by its own monitor between list and
  // stop/clear; only units still standing after the failed command count.
  const after = await listPackageTestUnits(command, targets, cwd);
  if (!after.ok)
    return [
      `Could not ${action.verb} package test services ${targets.join(", ")}: ${ran.output.trim()}`,
      after.message,
    ];
  const standing = targets.filter((unit) => isStanding(after.states.get(unit)));
  if (standing.length === 0) return [];
  return [
    `Could not ${action.verb} package test services ${standing.join(", ")}: ${ran.output.trim()}`,
  ];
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
  const listed = await listPackageTestUnits(command, units, cwd);
  if (!listed.ok) throw new Defect(listed.message);
  const failed = units.filter((unit) => listed.states.get(unit) === "failed");
  const remaining = units.filter((unit) => {
    const active = listed.states.get(unit);
    return isStanding(active) && active !== "failed";
  });
  // Both run before either failure is reported, so one cannot strand the other.
  const problems = [
    ...(await runUnitAction(
      command,
      { verb: "clear", subcommand: "reset-failed", timeoutSec: 10 },
      failed,
      cwd,
    )),
    ...(await runUnitAction(
      command,
      { verb: "stop", subcommand: "stop", timeoutSec: 65 },
      remaining,
      cwd,
    )),
  ];
  if (problems.length > 0) throw new Defect(problems.join("\n"));
}
