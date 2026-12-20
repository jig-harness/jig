import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonicalPath, cloneCheckouts, primaryCheckout } from "./checkout.ts";
import {
  gcConfiguration,
  type MachineConfig,
  type RepositoryEntry,
} from "./config.ts";
import { baseDeclaration, gcGit as git } from "./git.ts";
import { failed, ok, type Outcome } from "../../../../plugin/shared/outcome.ts";
import { dump, load } from "../../../../plugin/shared/yaml.ts";
import { isMapping } from "../../../../plugin/shared/config-layers.ts";
import { remoteHeadBranch, worktreeRemote } from "./kinds/worktree-proof.ts";
import { exclusiveInstallLock } from "../../../../plugin/shared/gc-lock.ts";
import {
  detectScheduler,
  jobPreviewOutcome,
  restoreScheduler,
  type SchedulerSnapshot,
  snapshotScheduler,
  updateJob,
} from "./scheduler/scheduler.ts";
import { gcJobSpec } from "./job-spec.ts";
import { jobNotToRemove } from "./refresh-job.ts";
import { stopped } from "./runner.ts";
import { jigHome } from "../record.ts";

/** What `jig gc install` was asked to do. */
export interface InstallOptions {
  repository: string;
  /** The installed harness program the job runs; null when the job is removed. */
  program: string | null;
  confirm: boolean;
  uninstall: boolean;
  machine: boolean;
}
/** The clone install acts for: its primary checkout and every path to it. */
type Registered = { root: string; clone: Set<string> };
/**
 * `jig gc install`: preview the machine entry and the job, and with
 * `confirm` write them. A refused configuration exits 2 and any other
 * refusal 1, each with its reason on standard error (`stopped`).
 */
export async function install(options: InstallOptions): Promise<number> {
  // Removal needs only machine policy: a broken checkout cannot obstruct it.
  const repositoryText = options.uninstall ? null : undefined;
  const registered = await installRegistration(options, repositoryText);
  if (!registered.ok) return stopped(registered.failure);
  const { root } = registered.value;
  const configuration = gcConfiguration(root, repositoryText);
  if (!configuration.ok) return stopped(configuration.failure);
  const { machine, machinePath, repositoryValues } = configuration.value;
  const repositories = await nextRepositories(
    options,
    machine,
    registered.value,
    repositoryValues.repository,
  );
  if (!repositories.ok) return stopped(repositories.failure);
  const next = nextMachineConfig(options, machine, repositories.value);
  const noEntries = machineHasNoEntries(next);
  // The job names no repository: removing one while others remain changes
  // only the machine entry, and keeps the job and the programs it recorded.
  const keepJob = options.uninstall && !noEntries;
  console.log(`Machine entry preview (${machinePath}):\n${dump({ gc: next })}`);
  if (!printJobPreview(keepJob, next.hour, options.program ?? "", noEntries))
    return 1;
  if (!options.confirm) {
    console.log(
      "Preview only. Repeat with --yes to confirm these bounds and update the scheduler.",
    );
    return 0;
  }
  return exclusiveInstallLock(() =>
    writeEntry({
      root,
      repositoryText,
      machine,
      machinePath,
      next,
      keepJob,
      noEntries,
      program: options.program ?? "",
    }),
  );
}

/**
 * The machine entry after this install or removal. Machine-wide removal
 * withdraws every machine kind's authority, the terminal kind's included:
 * reinstalling a repository must not revive it.
 */
function nextMachineConfig(
  options: InstallOptions,
  machine: MachineConfig,
  repositories: MachineConfig["repositories"],
): MachineConfig {
  const next: MachineConfig = {
    ...machine,
    repositories,
    ...(options.machine ? { receipts: false } : {}),
  };
  if (options.machine) {
    delete next.orca;
  }
  return next;
}

function machineHasNoEntries(machine: MachineConfig): boolean {
  const terminals =
    machine.orca !== undefined && !machine.disabled.includes("orca-terminals");
  return machine.repositories.length === 0 && !machine.receipts && !terminals;
}

function printJobPreview(
  keepJob: boolean,
  hour: number,
  program: string,
  noEntries: boolean,
): boolean {
  const preview = keepJob
    ? ok("Scheduler preview: the jig-gc job is unchanged")
    : jobPreviewOutcome(gcJobSpec(hour), program, noEntries);
  if (!preview.ok) {
    console.error(preview.failure.reason);
    return false;
  }
  console.log(preview.value);
  return true;
}
/**
 * The clone install acts for. Machine-wide removal names no clone, so it
 * never identifies one; removing a repository's entry identifies the clone
 * against the machine's entries, so a checkout Git cannot read can still be
 * removed.
 */
async function installRegistration(
  options: InstallOptions,
  repositoryText: null | undefined,
): Promise<Outcome<Registered>> {
  const supplied = resolve(options.repository);
  if (options.machine) return ok({ root: supplied, clone: new Set<string>() });
  if (!options.uninstall) return registration(supplied, undefined);
  const own = gcConfiguration(supplied, repositoryText);
  return own.ok ? registration(supplied, own.value.machine) : own;
}
/**
 * The machine's entries once install acts: none for machine-wide removal,
 * the other clones' for removal, and theirs with the proposed entry for
 * this clone otherwise.
 */
async function nextRepositories(
  options: InstallOptions,
  machine: MachineConfig,
  registered: Registered,
  repository: unknown,
): Promise<Outcome<MachineConfig["repositories"]>> {
  if (options.machine) return ok([]);
  const others = otherClones(machine, registered.root, registered.clone);
  if (options.uninstall) return ok(others);
  const proposed = await proposedEntry(registered.root, repository);
  return proposed.ok ? ok([...others, proposed.value]) : proposed;
}
/**
 * Writes the machine entry and, unless the job is kept, updates the job,
 * under the install lock. A failed job update restores the previous entry
 * and job (`rollBack`).
 */
async function writeEntry(plan: {
  root: string;
  repositoryText: null | undefined;
  machine: MachineConfig;
  machinePath: string;
  next: MachineConfig;
  keepJob: boolean;
  noEntries: boolean;
  program: string;
}): Promise<number> {
  const { machinePath, next, noEntries } = plan;
  const original = previousMachineText(machinePath);
  // Refuse a concurrent edit after the preview rather than overwrite it.
  const reread = gcConfiguration(plan.root, plan.repositoryText);
  if (!reread.ok) return stopped(reread.failure);
  if (JSON.stringify(reread.value.machine) !== JSON.stringify(plan.machine))
    return stopped({
      code: "changed",
      reason: "Machine configuration changed during preview; retry install",
    });
  const values: unknown = original ? load(original) : {};
  if (!isMapping(values))
    return stopped({
      code: "invalid",
      reason: "Machine configuration must be a mapping",
    });
  if (plan.keepJob) {
    writeMachine(machinePath, dump({ ...values, gc: next }));
    console.log("Scheduler unchanged: the job still serves the others");
    return 0;
  }
  // A job another Jig home owns is never removed, even if it was installed
  // after the preview.
  const kept = await jobNotToRemove(jigHome(process.env.JIG_HOME));
  if (kept !== null) {
    console.log(`The gc job: ${kept.why}`);
    return kept.failed ? 1 : 0;
  }
  // Captured before anything changes, so a failure can put back the job
  // that was actually running rather than one rebuilt from this copy.
  const scheduler = detectScheduler();
  if (!scheduler.ok) return stopped(scheduler.failure);
  // A removal keeps a job it cannot decode as bytes, so it can still remove it.
  const previousJob = await snapshotScheduler(scheduler.value, gcJobSpec(), {
    removal: noEntries,
  });
  if (!previousJob.ok) return stopped(previousJob.failure);
  mkdirSync(dirname(machinePath), { recursive: true, mode: 0o700 });
  writeMachine(machinePath, dump({ ...values, gc: next }));
  const job = await updateJob(gcJobSpec(next.hour), plan.program, noEntries);
  if (!job.ok)
    return stopped({
      ...job.failure,
      reason: `${job.failure.reason}; ${await rollBack(machinePath, original, previousJob.value)}`,
    });
  console.log(`Scheduler ${noEntries ? "removed" : "updated"}: ${job.value}`);
  return 0;
}
/**
 * The path the entry names, the clone's primary checkout, from which the
 * declaration's relative roots resolve whichever worktree install runs in;
 * and every worktree path of the clone, canonical (`canonicalPath`).
 * Removal (`machine` given) from a checkout Git cannot read falls back to the
 * supplied path only when an entry names the same path, so a failure never
 * removes nothing and succeeds.
 */
async function registration(
  supplied: string,
  machine?: MachineConfig,
): Promise<Outcome<{ root: string; clone: Set<string> }, "unidentified">> {
  let checkouts: Awaited<ReturnType<typeof cloneCheckouts>>;
  try {
    checkouts = await cloneCheckouts(supplied);
  } catch (error) {
    checkouts = failed("git-failed", message(error), error);
  }
  if (checkouts.ok) {
    const root = primaryCheckout(supplied, checkouts.value);
    return ok({
      root,
      clone: new Set(
        [root, supplied, ...checkouts.value.worktrees].map(canonicalPath),
      ),
    });
  }
  const own = canonicalPath(supplied);
  if (machine?.repositories.some((entry) => canonicalPath(entry.path) === own))
    return ok({ root: supplied, clone: new Set([own]) });
  return failed(
    "unidentified",
    `Cannot identify the clone at ${supplied}: ${checkouts.failure.reason}`,
  );
}
/**
 * The machine's entries for other clones. An entry naming another of this
 * clone's worktrees (an earlier installer registered the worktree it ran
 * in, or spelled the clone through another path) is this clone's too: the
 * new entry replaces it, with bounds confirmed afresh, and removal takes it
 * with it.
 */
function otherClones(
  machine: MachineConfig,
  root: string,
  clone: Set<string>,
): MachineConfig["repositories"] {
  const ours = (entry: { path: string }) =>
    clone.has(canonicalPath(entry.path));
  for (const entry of machine.repositories)
    if (entry.path !== root && ours(entry))
      console.log(
        `Replacing the entry for ${entry.path}, another path to this clone`,
      );
  return machine.repositories.filter((entry) => !ours(entry));
}
/**
 * The entry install proposes for the repository at `root`: the remote
 * collection reads its worktrees against (`worktreeRemote`), that remote's
 * URL, shown for confirmation, and the repository's declared base branch,
 * else the branch that remote's `HEAD` points at.
 */
async function proposedEntry(
  root: string,
  repository: unknown,
): Promise<Outcome<RepositoryEntry>> {
  const remote = worktreeRemote(root);
  if (!remote.ok) return remote;
  const base =
    isMapping(repository) && typeof repository.base_branch === "string"
      ? ok(repository.base_branch)
      : await remoteHeadBranch(root, remote.value);
  if (!base.ok) return base;
  const url = await git(root, ["remote", "get-url", remote.value]);
  if (!url.ok) return url;
  const entry: RepositoryEntry = {
    path: root,
    remote: remote.value,
    remote_url: url.value.trim(),
    base_branch: base.value,
    bounds: { kinds: [], worktree_roots: [], scratch_prefixes: [] },
  };
  const current = await baseDeclaration(entry);
  if (!current.ok) return current;
  return ok({ ...entry, bounds: current.value.declaration });
}
/** Preserve unrelated YAML settings when only the machine's gc entry changes. */
function previousMachineText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function writeMachine(path: string, text: string): void {
  const temporary = join(
    dirname(path),
    `.jig-${process.pid}-${randomUUID()}.tmp`,
  );
  let created = false;
  try {
    writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
    created = true;
    renameSync(temporary, path);
  } finally {
    if (created) rmSync(temporary, { force: true });
  }
}
/** A failed scheduler update restores the previous file and the previous job. */
async function rollBack(
  path: string,
  original: string,
  previousJob: SchedulerSnapshot,
): Promise<string> {
  if (original) writeMachine(path, original);
  else rmSync(path, { force: true });
  const restored = await restoreScheduler(previousJob);
  return restored.ok
    ? "machine configuration and previous scheduler job restored"
    : `machine configuration restored; previous scheduler job not restored: ${restored.failure.reason}`;
}
