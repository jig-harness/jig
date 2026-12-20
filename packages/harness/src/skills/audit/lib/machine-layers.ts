/**
 * What the configuration layers of the machine running the audit add: the
 * audit judges the repository's file alone, but the skills on this machine,
 * and `trackerCheck`, also read the user file and the environment.
 */
import { dirname, join } from "node:path";
import { swallow } from "../../../../../../plugin/shared/errors.ts";
import {
  machineFilePath,
  readMachineFile,
} from "../../../../../../plugin/shared/machine-file/config.ts";
import { briefProfileProblem } from "../../../../../../plugin/shared/machine-file/worker-profiles.ts";
import {
  ENV_PREFIX,
  isMapping as isRecord,
  readConfigFile,
  userConfigPath,
  userLayerEnabled,
} from "../../../../../../plugin/shared/config-layers.ts";
import { codexPassArgsProblem } from "../../../../../../plugin/shared/drive/codex-pass-args.ts";
import { passArgsProblem } from "../../../../../../plugin/shared/drive/overlay.ts";
import { at, type Finding, type Schema } from "./schema.ts";

type Config = Record<string, unknown>;

/** The dotted paths of every value set in `config`. */
function leafFields(config: Config, prefix = ""): string[] {
  return Object.entries(config).flatMap(([key, value]) =>
    isRecord(value)
      ? leafFields(value, `${prefix}${key}.`)
      : [`${prefix}${key}`],
  );
}

/** Each host setting a drive reads from the user file, and why a value cannot be it. */
const HOST_SETTINGS: ReadonlyArray<
  [string, (value: unknown) => string | undefined]
> = [
  ["drive.pass_args", passArgsProblem],
  ["drive.codex_pass_args", codexPassArgsProblem],
  [
    "drive.codex_bypass",
    (value) =>
      typeof value === "boolean" ? undefined : "must be true or false",
  ],
];

/** What is wrong with the host's own settings in its user file: a drive here stops on either. */
function hostSettingProblems(user: Config): string[] {
  const drive = user.drive;
  if (drive !== undefined && drive !== null && !isRecord(drive))
    return ["drive must be an object"];
  return HOST_SETTINGS.flatMap(([field, problem]) => {
    const value = at(user, field);
    const wrong =
      value === undefined || value === null ? undefined : problem(value);
    return wrong === undefined ? [] : [`${field} ${wrong}`];
  });
}

/** Whether this machine's local override file sets worker roles, which the audit does not apply. */
function localOverrideSetsWorkers(): boolean {
  try {
    const local = readConfigFile(
      join(dirname(machineFilePath()), "dispatch.local.yaml"),
    );
    return local !== null && local.workers !== undefined;
  } catch (error) {
    // The dispatcher reports an override it cannot read.
    swallow(error, "dispatch.local.yaml unreadable; override not checked");
    return false;
  }
}

/** The finding for a local override the audit cannot apply, if this machine has one. */
function overrideFindings(): Finding[] {
  if (!localOverrideSetsWorkers()) return [];
  return [
    {
      id: "fact:worker-profile-override-unchecked",
      severity: "info",
      message:
        "this machine's dispatch.local.yaml sets worker roles: the audit checks brief profiles in the base file only, and a profile the override selects is checked when a worker command runs",
    },
  ];
}

/**
 * The facts about this machine's layers: a user file that cannot be read,
 * that sets a field only a repository may, or that holds a host setting a
 * drive stops on, and what the user file and the environment add.
 */
export function machineLayers(config: Config, schema: Schema): Finding[] {
  const findings: Finding[] = [];
  const path = userConfigPath();
  let user: Config | null = null;
  try {
    user = userLayerEnabled() ? readConfigFile(path) : null;
  } catch (error) {
    findings.push({
      id: "fact:user-layer-unreadable",
      severity: "warning",
      message: `this machine's user file cannot be read, so every skill here refuses to run: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  const refused = schema.fields
    .filter((f) => f.repository_only && user && at(user, f.path) !== undefined)
    .map((f) => f.path);
  if (refused.length > 0)
    findings.push({
      id: "fact:user-layer-refused",
      severity: "warning",
      message: `this machine's ${path} sets ${refused.join(", ")}, which describe one repository: every skill here refuses the file until they move to the repository's file`,
    });
  for (const problem of user === null ? [] : hostSettingProblems(user))
    findings.push({
      id: "fact:user-layer-invalid",
      severity: "warning",
      message: `this machine's ${path}: ${problem}, and a drive here stops on it`,
    });
  const dispatch = readMachineFile();
  const dispatchProblem = !dispatch.ok ? dispatch.failure.reason : undefined;
  if (dispatchProblem !== undefined)
    findings.push({
      id: "fact:dispatch-machine-config-invalid",
      severity: "warning",
      message: dispatchProblem,
    });
  const profileProblem =
    !dispatch.ok || dispatch.value === null
      ? null
      : briefProfileProblem(dispatch.value);
  if (profileProblem !== null)
    findings.push({
      id: "fact:worker-profile-invalid",
      severity: "warning",
      message: `a worker brief profile in this machine's base file cannot be read, so the worker commands refuse the role unless a local override replaces it: ${profileProblem}`,
    });
  findings.push(...overrideFindings());
  const repository = new Set(leafFields(config));
  const filled = user ? leafFields(user).filter((f) => !repository.has(f)) : [];
  if (filled.length > 0)
    findings.push({
      id: "fact:user-layer",
      severity: "info",
      message: `on this machine ${path} sets ${filled.join(", ")}, which the repository's file leaves unset: the skills here use those values, others get the defaults. The audit judged the repository's file alone, except for the tracker check, which reads the configuration as the skills here do`,
    });
  const variables = Object.keys(process.env).filter((k) =>
    k.startsWith(ENV_PREFIX),
  );
  if (variables.length > 0)
    findings.push({
      id: "fact:environment-layer",
      severity: "info",
      message: `${variables.join(", ")} set values for this run only; the audit ignored them, except for the tracker check, which reads the configuration as the skills here do`,
    });
  return findings;
}
