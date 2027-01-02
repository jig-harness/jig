// Scope: `jig uninstall`: previews what installs and upgrades wrote on this
// machine and, with `--machine --yes`, removes it: the scheduled jobs and
// their entries, the `jig` command, the Codex hook, and the installed harness
// with every release. It stops before anything changes while a program still
// runs from a release. First the installation is taken out of force, so that
// nothing starts from it any more. Its files go last and only when the others
// went, so that no job or command ever names a program that is gone; when one
// of them stays, the installation is put back in force.
import { existsSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { consumerRoot } from "../../../plugin/shared/consumer.ts";
import {
  isAliveSync,
  legacyIdentity,
} from "../../../plugin/shared/liveness.ts";
import { removeClientsJob } from "./clients/timer.ts";
import { removeCodexHook } from "./codex-hook.ts";
import { removeBun } from "./first-install/bun.ts";
import { install as gcInstall } from "./gc/install.ts";
import { jobNotToRemove } from "./gc/refresh-job.ts";
import { isDefaultHome, removeCommand } from "./path-command.ts";
import { harnessDir } from "./record.ts";
import {
  errorName,
  exitCodeOf,
  guidance,
  type Outcome,
  type Refusal,
  refuse,
} from "./refusal.ts";
import { exclusiveInstallLock } from "./shared/gc-lock.ts";
import { holdInstallLock } from "./switch/lock.ts";
import {
  removalProblem,
  removeEmpty,
  removeHarness,
  takeOutOfForce,
} from "./switch/remove.ts";

/** What `jig uninstall` was asked to do. */
export interface UninstallArguments {
  readonly machine: boolean;
  readonly confirm: boolean;
}

/** What one step came to. `blocks`: something may still start the harness, so it stays. */
interface Step {
  readonly code: number;
  readonly blocks: boolean;
}
const DONE: Step = { code: 0, blocks: false };
const FAILED: Step = { code: 1, blocks: true };

/** Removes the `gc` job and its entries, or says why this home leaves them. */
async function uninstallJob(confirm: boolean, home: string): Promise<Step> {
  const kept = await jobNotToRemove(home);
  if (kept !== null) {
    console.log(`The gc job: ${kept.why}`);
    return { code: kept.failed ? 1 : 0, blocks: kept.mayRun };
  }
  const code = await gcInstall({
    repository: consumerRoot(),
    program: null,
    confirm,
    uninstall: true,
    machine: true,
  });
  return { code, blocks: code !== 0 };
}

/** Removes the job that keeps the agent clients current. */
async function uninstallClientsJob(
  confirm: boolean,
  home: string,
): Promise<Step> {
  const removed = await removeClientsJob(home, confirm);
  if (!removed.ok) {
    console.error(`jig: the jig-clients job: ${removed.reason}`);
    return FAILED;
  }
  console.log(removed.value ?? "The jig-clients job: none of this Jig home");
  return DONE;
}

/** Removes the Codex hook, which only the user's own Jig home has. */
async function uninstallHook(confirm: boolean, home: string): Promise<Step> {
  if (!isDefaultHome(home)) {
    console.log("The Codex hook: it belongs to another Jig home and stays");
    return DONE;
  }
  const hook = await exclusiveInstallLock(async () =>
    removeCodexHook({ confirm }),
  );
  console.log(hook.message);
  return hook.failed ? FAILED : DONE;
}

/** Removes the `jig` command and its launcher copies. */
async function uninstallCommand(confirm: boolean, home: string): Promise<Step> {
  const command = await exclusiveInstallLock(async () =>
    removeCommand(home, { confirm }),
  );
  console.log(command.message);
  return command.failed ? FAILED : DONE;
}

/** Runs one titled step; a throw, such as a busy lock, is that step's failure. */
async function step(title: string, remove: () => Promise<Step>): Promise<Step> {
  console.log(`== ${title} ==`);
  try {
    return await remove();
  } catch (error) {
    console.error(
      `jig: ${title} was not removed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return FAILED;
  }
}

/** A lock that its process was killed while taking: nobody else ever reads or removes it. */
const UNFINISHED_LOCK = /^writer\.init-(\d+)-/;

/** The folders that an install made outside the harness's own go when they are empty. */
function removeStateFolders(): void {
  const state = join(homedir(), ".local", "state", "jig");
  const locks = join(state, "gc-locks", "install");
  for (const name of existsSync(locks) ? readdirSync(locks) : []) {
    const pid = UNFINISHED_LOCK.exec(name)?.[1];
    if (pid === undefined) continue;
    const judged = isAliveSync(legacyIdentity(Number(pid)));
    if (judged.ok && judged.value.state === "dead")
      rmSync(join(locks, name), { force: true });
  }
  for (const folder of ["gc-locks/install", "gc-locks", "gc", ""])
    removeEmpty(join(state, folder));
}

function refused(refusal: Refusal): number {
  process.stderr.write(guidance(refusal));
  return exitCodeOf(refusal.code);
}

/** Every step in its order; the caller holds the install lock when `confirm`. `putBack` puts the installation back in force. */
async function removeAll(
  confirm: boolean,
  home: string,
  putBack: () => void = () => undefined,
): Promise<number> {
  const steps = [
    await step("the gc job", () => uninstallJob(confirm, home)),
    await step("the jig-clients job", () => uninstallClientsJob(confirm, home)),
    await step("the jig command", () => uninstallCommand(confirm, home)),
    await step("the Codex hook", () => uninstallHook(confirm, home)),
  ];
  const isBlocked = () => steps.some(({ blocks }) => blocks);
  // Jobs and the command run with this Bun, so it goes after them.
  steps.push(
    await step("Bun", () => {
      console.log(isBlocked() ? "Bun stays as well" : removeBun(home, confirm));
      return Promise.resolve(DONE);
    }),
  );
  steps.push(
    await step("the installed harness", () => {
      if (isBlocked()) {
        putBack();
        console.log(
          `The installed harness stays in ${harnessDir(home)}, because a step before this one failed. Repair that, then run this again.`,
        );
      } else
        console.log(`The installed harness: ${removeHarness(home, confirm)}`);
      return Promise.resolve(DONE);
    }),
  );
  return steps.find(({ code }) => code !== 0)?.code ?? 0;
}

/** Runs `jig uninstall` for the Jig home `home`; a step that fails does not stop the others, and the first failure is the exit. */
export async function uninstallMain(
  { machine, confirm }: UninstallArguments,
  home: string,
): Promise<number> {
  if (!machine) {
    console.log(
      "Nothing to remove without --machine: jig uninstall --machine --yes removes the scheduled jobs and their entries, the jig command, the Codex hook and the installed harness with every release. To remove one repository from collection, run jig gc install --uninstall --repo <path> --yes.",
    );
    return 0;
  }
  const dir = harnessDir(home);
  if (!confirm) {
    const code = await removeAll(false, home);
    const problem = removalProblem(home);
    if (problem !== undefined) console.log(`Not now: ${problem.reason}`);
    console.log("Preview only. Repeat with --yes to remove it.");
    return code;
  }
  const lock = existsSync(dir) ? await holdInstallLock(dir) : undefined;
  if (lock?.ok === false) return refused(lock);
  using _held = lock?.value;
  const problem = removalProblem(home);
  if (problem !== undefined) return refused(problem);
  let out: Outcome<() => void>;
  try {
    out = await takeOutOfForce(home);
  } catch (error) {
    return refused(
      refuse(
        "dependency-unavailable",
        `the installation cannot be taken out of force (${error instanceof Error ? error.message : errorName(error)})`,
      ),
    );
  }
  if (!out.ok) return refused(out);
  console.log(
    `If this is cut off, no jig command is left that starts. Then run ${process.execPath} uninstall --machine --yes to finish it.`,
  );
  const code = await removeAll(true, home, out.value);
  removeStateFolders();
  return code;
}
