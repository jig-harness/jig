/**
 * The [brief profiles](../../CONFIGURATION.md#host-workers) a host's machine
 * file selects for a worker role: extra guidance Jig adds to the worker's
 * prompt. A profile is the host's own declaration, so it is read failing
 * closed like its other host-local files
 * ([ADR-0028](../../../docs/adr/ADR-0028-a-person-profile-stays-on-the-host.md)):
 * the host points at a path, and a checkout that could change what it holds
 * never supplies guidance to a worker.
 */
import { readHostLocalFile } from "../../../../../plugin/shared/host-local-file.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import type { MachineAccount, MachineFile } from "./config.ts";
import type { WorkerRoleConfig, WorkersSettings } from "./workers-config.ts";

/**
 * The largest brief profile read. A profile is guidance a person writes,
 * not a data file, and it shares the prompt's one process argument with the
 * brief.
 */
export const MAX_PROFILE_BYTES = 64 * 1024;

/** The model a role and account combination routes to, or `null` when neither names one. */
function resolvedModelFor(
  roleConfig: WorkerRoleConfig,
  account: MachineAccount,
): string | null {
  return roleConfig.model ?? account.provider?.model ?? null;
}

/**
 * The guidance in the brief profile at `file`: its text, or why the profile
 * is refused. The file must be the host's own, hold valid UTF-8, carry no NUL
 * byte (which no process argument carries) and stay within
 * `MAX_PROFILE_BYTES`.
 */
export function readBriefProfile(file: string): Outcome<string, "usage"> {
  const read = readHostLocalFile(file, {
    maxBytes: MAX_PROFILE_BYTES,
    strict: true,
  });
  if (!read.ok)
    return failed(
      "usage",
      `worker profile cannot be read: ${read.failure.reason}`,
    );
  if (read.value === null)
    return failed("usage", `worker profile does not exist: ${file}`);
  const guidance = read.value.text.trimEnd();
  if (guidance.trim() === "")
    return failed("usage", `empty worker profile: ${file}`);
  if (guidance.includes("\0"))
    return failed(
      "usage",
      `worker profile holds a NUL byte, which one process argument cannot carry: ${file}`,
    );
  return ok(guidance);
}

/** The profile file a role and account resolve to, or `undefined` when neither names one. */
function profileFileFor(
  role: WorkerRoleConfig,
  account: MachineAccount,
  modelProfiles: WorkersSettings["modelProfiles"],
): string | undefined {
  if (role.profile !== undefined) return role.profile;
  const model = resolvedModelFor(role, account);
  return model === null ? undefined : modelProfiles?.[model];
}

/**
 * The guidance each candidate account of `role` receives, in preference
 * order. Every distinct profile file is read once, before any brief starts,
 * so an unreadable profile stops both worker commands.
 */
export function loadBriefProfiles(
  machine: MachineFile,
  role: WorkerRoleConfig,
  roleName: string,
  modelProfiles: WorkersSettings["modelProfiles"],
): Outcome<ReadonlyMap<string, string>, "usage"> {
  const profiles = new Map<string, string>();
  const files = new Map<string, string>();
  for (const account of machine.accounts) {
    if (!role.accounts.includes(account.name)) continue;
    const file = profileFileFor(role, account, modelProfiles);
    if (file === undefined) continue;
    let guidance = files.get(file);
    if (guidance === undefined) {
      const profile = readBriefProfile(file);
      if (!profile.ok)
        return failed(
          "usage",
          `worker role '${roleName}': ${profile.failure.reason}`,
        );
      guidance = profile.value;
      files.set(file, guidance);
    }
    profiles.set(account.name, guidance);
  }
  return ok(profiles);
}

/**
 * The first brief profile any configured role selects and that cannot be
 * read, or `null` when all of them read: the host's own diagnostic, so a
 * profile both worker commands would refuse is reported before a brief runs.
 */
export function briefProfileProblem(machine: MachineFile): string | null {
  const workers = machine.workers;
  if (workers === undefined) return null;
  for (const [roleName, role] of Object.entries(workers.roles)) {
    const profiles = loadBriefProfiles(
      machine,
      role,
      roleName,
      workers.modelProfiles,
    );
    if (!profiles.ok) return profiles.failure.reason;
  }
  return null;
}
