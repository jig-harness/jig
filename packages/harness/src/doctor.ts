// Scope: `jig doctor`: whether the installed set is the tested one and the
// machine can run it. Each check has a stable id and passes, fails, warns or
// is skipped where it does not apply; a failure names what fixes it. Nothing
// is changed. The installed set's own checks (`harness`, `program:<tool>`,
// `plugin:<tool>`, `release:<part>`) make the exit 4, with the reinstall instructions: the set
// that would run is not the tested one.
import { dirname } from "node:path";
import { commandChecks, hookCheck, scopesCheck } from "./doctor-command.ts";
import { configFitCheck } from "./doctor-fit.ts";
import {
  partChecks,
  pluginCheck,
  programCheck,
  REINSTALL_FIX,
} from "./doctor-tool.ts";
import { gcChecks, gcStatus } from "./gc/status.ts";
import type { DoctorCheck } from "./gc/last-run.ts";
import {
  type Installed,
  ownPluginDrift,
  type Place,
  readInstalled,
  readRecord,
} from "./installed.ts";
import { passReachChecks } from "./pass-reach.ts";
import { EXIT } from "./refusal.ts";
import { trustChecks } from "./trust/doctor.ts";

const label = { pass: "pass", fail: "FAIL", skip: "skip", warn: "WARN" };

/** One check for people: its status, id and detail, and a failure's fix. */
const formatCheck = (check: DoctorCheck): string =>
  `${label[check.status]}  ${check.id}: ${check.detail}${check.fix === undefined ? "" : `\n      fix: ${check.fix}`}`;

const skip = (id: string, detail: string): DoctorCheck => ({
  id,
  status: "skip",
  detail,
});

/** The last line when nothing failed: a warning is not a pass, so each is named. */
function passedLine(checks: readonly DoctorCheck[]): string {
  const warned = checks.filter((check) => check.status === "warn");
  return warned.length === 0
    ? "Every check passes."
    : `No check fails; warnings: ${warned.map((check) => check.id).join(", ")}.`;
}

/** Whether a failed check means the installed set is not the tested one. */
const concernsInstalledSet = (check: DoctorCheck): boolean =>
  check.status === "fail" &&
  (check.id === "harness" ||
    check.id.startsWith("release:") ||
    check.id.startsWith("program:") ||
    (check.id.startsWith("plugin:") && check.id !== "plugin:claude:scopes"));

/** The checks of each recorded tool, or why there are none. */
function toolChecks(
  at: Place,
  installed: Installed | undefined,
  why: string,
  offline: boolean,
): DoctorCheck[] {
  if (installed === undefined) {
    const record = readRecord(at.recordPath, at.caller);
    const ids = record.ok
      ? record.value.tools.flatMap((tool) => [
          `program:${tool.id}`,
          `plugin:${tool.id}`,
        ])
      : ["program:*", "plugin:*"];
    return ids.map((id) => skip(id, why));
  }
  if (installed.record.tools.length === 0)
    return [
      skip("program:*", "no agent tool is recorded; managed work is refused"),
    ];
  // A program that is not the pinned one is never run, not even to list its plugins.
  return installed.record.tools.flatMap((tool) => {
    const program = programCheck(tool);
    return [
      program,
      program.status === "fail"
        ? skip(`plugin:${tool.id}`, `${tool.program} does not verify`)
        : pluginCheck(tool, installed, offline),
    ];
  });
}

/** The release's own plugin when it is as it was installed, for the checks that run its scripts. */
const verifiedPluginRoot = (installed: Installed | undefined): string | null =>
  installed !== undefined && ownPluginDrift(installed) === undefined
    ? installed.record.plugin.path
    : null;

/** Every check, in order: the installed set, the command, what a drive's pass can reach, collection, then the repository's configuration fit. */
async function checksOf(
  at: Place,
  home: string,
  offline: boolean,
): Promise<DoctorCheck[]> {
  const read = readInstalled(at);
  const installed = read.ok ? read.value : undefined;
  const harness: DoctorCheck = read.ok
    ? {
        id: "harness",
        status: "pass",
        detail: `harness ${read.value.record.harness.version}, release ${read.value.record.sequence}: the record, its signed manifest and the program all verify`,
      }
    : {
        id: "harness",
        status: "fail",
        detail: read.reason,
        fix: REINSTALL_FIX,
      };
  const why = "the installed harness does not verify";
  const tools = toolChecks(at, installed, why, offline);
  const claude = tools.find((check) => check.id === "program:claude-code");
  return [
    harness,
    ...(installed === undefined
      ? [skip("trust:release", why)]
      : await trustChecks(installed, { home, caller: at.caller }, offline)),
    ...(installed === undefined
      ? ["release:plugin", "release:dispatcher"].map((id) => skip(id, why))
      : partChecks(installed, at.caller)),
    ...tools,
    ...(installed === undefined
      ? ["plugin:claude:scopes", "bun", "command", "codex-hook", "pass:*"].map(
          (id) => skip(id, why),
        )
      : [
          claude?.status === "fail"
            ? skip("plugin:claude:scopes", "claude-code does not verify")
            : scopesCheck(installed.record, offline),
          ...commandChecks(home, installed.record),
          hookCheck(home, installed.record),
          ...(await passReachChecks(installed.record, { offline })),
        ]),
    ...(await gcChecks(await gcStatus(), installed?.record.harness.path)),
    await configFitCheck(verifiedPluginRoot(installed)),
  ];
}

/** Runs `jig doctor`: 0 when every check passes, 4 when the installed set is not the tested one, 1 when only other checks fail. */
export async function doctorMain(
  args: { json: boolean; offline: boolean; components?: readonly string[] },
  at: Place,
): Promise<number> {
  const home = dirname(dirname(at.recordPath));
  const all = await checksOf(at, home, args.offline);
  const selected = args.components ?? [];
  const checks =
    selected.length === 0
      ? all
      : all.filter(
          (check) => !check.id.startsWith("gc:") || selected.includes("gc"),
        );
  const failed = checks.filter((check) => check.status === "fail");
  if (args.json)
    console.log(JSON.stringify({ ok: failed.length === 0, checks }, null, 2));
  else {
    console.log(
      "Installation and configuration checks; for drive diagnosis run the drive-pr skill's drives.ts --doctor in its repository.",
    );
    for (const check of checks) console.log(formatCheck(check));
    console.log(
      failed.length === 0
        ? passedLine(checks)
        : `Failing: ${failed.map((check) => check.id).join(", ")}.`,
    );
  }
  const ofSet = failed.filter(concernsInstalledSet);
  if (ofSet.length === 0) return failed.length === 0 ? 0 : 1;
  const fixes = new Set(ofSet.map(({ fix }) => fix ?? REINSTALL_FIX));
  for (const fix of fixes) process.stderr.write(`jig: to repair: ${fix}\n`);
  return EXIT.incompatible;
}
