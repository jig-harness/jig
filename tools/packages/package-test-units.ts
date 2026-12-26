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

type UnitShowState = {
  readonly active: string;
  readonly job: string;
};

type ShownUnits =
  | { readonly ok: true; readonly units: Map<string, UnitShowState> }
  | { readonly ok: false; readonly message: string };

type StandingResult =
  | { readonly ok: true; readonly standing: string[] }
  | {
      readonly ok: false;
      readonly unresolved: string[];
      readonly message: string;
    };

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

function parseShownBlock(
  block: string,
): readonly [string, UnitShowState] | undefined {
  const fields = new Map<string, string>();
  for (const line of block.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq !== -1)
      fields.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  const id = fields.get("Id");
  const active = fields.get("ActiveState");
  const job = fields.get("Job");
  if (id === undefined || active === undefined || job === undefined)
    return undefined;
  return [id, { active, job }];
}

async function showPackageTestUnits(
  command: readonly string[],
  units: readonly string[],
  cwd: string,
): Promise<ShownUnits> {
  const shown = await runRooted(
    [
      ...command,
      "show",
      "--all",
      "-p",
      "Id",
      "-p",
      "ActiveState",
      "-p",
      "Job",
      "--",
      ...units,
    ],
    { cwd, timeoutSec: 10 },
  );
  if (!shown.reported || shown.code !== 0)
    return {
      ok: false,
      message: `Could not inspect package test services: ${shown.output.trim()}`,
    };
  const entries = shown.stdout
    .split(/(?:\r?\n){2,}/)
    .map(parseShownBlock)
    .filter(
      (entry): entry is readonly [string, UnitShowState] => entry !== undefined,
    );
  return { ok: true, units: new Map(entries) };
}

function hasStandingShowState(state: UnitShowState | undefined): boolean {
  return state?.active !== "inactive" || state.job !== "";
}

async function findStandingTargets(
  command: readonly string[],
  targets: readonly string[],
  states: ReadonlyMap<string, string>,
  cwd: string,
): Promise<StandingResult> {
  const listed = targets.filter((unit) => states.has(unit));
  const inactive = listed.filter((unit) => states.get(unit) === "inactive");
  if (inactive.length === 0) return { ok: true, standing: listed };
  const shown = await showPackageTestUnits(command, inactive, cwd);
  if (!shown.ok)
    return { ok: false, unresolved: listed, message: shown.message };
  const standing = listed.filter(
    (unit) =>
      states.get(unit) !== "inactive" ||
      hasStandingShowState(shown.units.get(unit)),
  );
  return { ok: true, standing };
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
  const failure = (names: readonly string[]) =>
    `Could not ${action.verb} package test services ${names.join(", ")}: ${ran.output.trim()}`;
  if (!ran.reported) return [failure(targets)];
  if (ran.code === 0) return [];
  // A fixture unit can unload or be stopped by its own monitor between list and
  // stop/clear; only units still standing (or inactive with a queued job) count.
  const after = await listPackageTestUnits(command, targets, cwd);
  if (!after.ok) return [failure(targets), after.message];
  const checked = await findStandingTargets(
    command,
    targets,
    after.states,
    cwd,
  );
  if (!checked.ok) return [failure(checked.unresolved), checked.message];
  return checked.standing.length === 0 ? [] : [failure(checked.standing)];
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
  const remaining = units.filter(
    (unit) => listed.states.has(unit) && listed.states.get(unit) !== "failed",
  );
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
