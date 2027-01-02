// Scope: the two commands of a change that one set's program runs for another:
// `check-release` in the new set, right after the switch, and
// `finish-upgrade` in the kept set, for whoever finds a change that was cut off.
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { MANAGED_MARK, personEnv } from "../agent-env.ts";
import { type Place, readInstalled } from "../installed.ts";
import { digestOfOpen } from "../digest.ts";
import { harnessDir } from "../record.ts";
import {
  errorName,
  EXIT,
  exitCodeOf,
  guidance,
  incompatible,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "../refusal.ts";
import { withTrusted } from "../trusted-file.ts";
import type { ChangePlace } from "./change.ts";
import { CHECK_COMMAND, FINISH_COMMAND } from "./command-names.ts";
import { holdInstallLock } from "./lock.ts";
import { type Pending, readPending, wayOut } from "./pending.ts";
import { setProblem } from "./stage.ts";

/** How long the repair waits for a process that makes the change right now. */
const WAIT_MS = 2 * 60_000;
/** How long the dispatcher gets to start and say what it is. */
const START_MS = 30_000;

function refused(refusal: Refusal): number {
  process.stderr.write(guidance(refusal));
  return exitCodeOf(refusal.code);
}

/** Whether the dispatcher of the set starts in this program's own runtime. */
function dispatcherProblem(folder: string): Refusal | undefined {
  const ran = spawnSync(
    process.execPath,
    [
      "--no-install",
      "--no-env-file",
      "--config=/dev/null",
      join(folder, "main.js"),
    ],
    {
      cwd: "/",
      env: { BUN_BE_BUN: "1", HOME: homedir(), PATH: "/usr/bin:/bin" },
      timeout: START_MS,
      killSignal: "SIGKILL",
      encoding: "utf8",
    },
  );
  return ran.status === 0 && ran.stdout.includes('"@jig/dispatcher"')
    ? undefined
    : incompatible(
        `the installed dispatcher does not start (${ran.error === undefined ? `exit ${ran.status ?? ran.signal}` : errorName(ran.error)})`,
      );
}

/** Checks the whole set in force from its own program: 0 when every part is the signed one and both programs start. */
export function checkReleaseCommand(
  args: readonly string[],
  at: Place,
): number {
  if (args.length > 0)
    return refused(refuse("invalid-request", `usage: jig ${CHECK_COMMAND}`));
  const installed = readInstalled(at);
  if (!installed.ok) return refused(installed);
  const { record } = installed.value;
  const problem =
    setProblem(record, record.trustedKey, {
      caller: at.caller,
      platform: at.running.platform,
    }) ?? dispatcherProblem(record.dispatcher.path);
  return problem === undefined ? EXIT.done : refused(problem);
}

/** Finishes a change that was cut off, or takes it back. Waits for a live one. */
export async function finishUpgradeCommand(
  args: readonly string[],
  at: ChangePlace,
): Promise<number> {
  if (args.length > 0)
    return refused(refuse("invalid-request", `usage: jig ${FINISH_COMMAND}`));
  if (process.env[MANAGED_MARK] !== undefined)
    return refused(
      refuse("effect-forbidden", "a managed worker repairs no installation"),
    );
  const pending = readPending(at.home, at.caller);
  // Whoever makes the change does the last steps of a checked one as well.
  if (
    pending.ok &&
    (pending.value === undefined ||
      (pending.value.phase === "checked" && !(await wasCutOff(at.home))))
  )
    return EXIT.done;
  const done = await finishHere(at, WAIT_MS);
  return done.ok ? EXIT.done : refused(done);
}

/** Says on standard error what the repair did. */
const say = (line: string): void => {
  process.stderr.write(`jig: ${line}\n`);
};

async function finishHere(
  at: ChangePlace,
  waitMs: number,
): Promise<Outcome<void>> {
  const lock = await holdInstallLock(harnessDir(at.home), waitMs);
  if (!lock.ok) return lock;
  using _held = lock.value;
  const { settle } = await import("./change.ts");
  const settled = await settle(at);
  if (!settled.ok) return settled;
  const { value } = settled;
  if (value.did === "taken-back")
    say("an upgrade that was cut off before the switch is taken back");
  if (value.did === "returned") say(value.why.reason);
  if (value.did === "finished") {
    const { record, jobs, isToolUpdateLeft } = value.changed;
    say(
      `an upgrade that was cut off is finished: release ${record.sequence} is in force`,
    );
    for (const job of jobs.filter(({ outcome }) => outcome === "failed"))
      say(`${job.target}: failed (${job.detail})`);
    if (isToolUpdateLeft)
      say(
        "the agent tools were not asked yet to update their own copy of the plugin; run the same `jig upgrade` again to have them asked",
      );
  }
  return ok(undefined);
}

/** Whether no process makes the change now, so that it was cut off. */
async function wasCutOff(home: string): Promise<boolean> {
  const lock = await holdInstallLock(harnessDir(home));
  if (lock.ok) lock.value[Symbol.dispose]();
  return lock.ok;
}

/** Has the kept set's own program make the repair, once its bytes are the recorded ones. */
function finishThrough({ kept }: Pending, at: ChangePlace): Outcome<void> {
  const program = withTrusted(
    kept.program,
    "the kept harness",
    at.caller,
    (fd) => digestOfOpen(fd),
  );
  const problem = !program.ok
    ? program
    : program.value === kept.digest
      ? undefined
      : incompatible("the kept harness was changed after the install");
  if (problem !== undefined)
    return incompatible(
      `an upgrade was cut off, and the program that finishes it cannot run: ${problem.reason}. ${wayOut(at.home)}, with the folder of the release it names or a later one`,
    );
  const ran = spawnSync(kept.program, [FINISH_COMMAND], {
    cwd: "/",
    env: { ...personEnv(process.env), JIG_HOME: at.home },
    // Standard output belongs to the command that found the change.
    stdio: ["ignore", 2, 2],
  });
  return ran.status === 0
    ? ok(undefined)
    : incompatible(
        `an upgrade was cut off and could not be finished (exit ${ran.status ?? ran.signal})`,
      );
}

/**
 * Before any other command: when a change was cut off, it is finished or
 * taken back. One that a live process makes is waited for, unless its set
 * passed the check already.
 */
export async function repairFirst(at: ChangePlace): Promise<Outcome<void>> {
  if (!existsSync(harnessDir(at.home))) return ok(undefined);
  const pending = readPending(at.home, at.caller);
  if (!pending.ok) return pending;
  if (pending.value === undefined) return ok(undefined);
  // The set is in force and whole; its last steps hold nobody up.
  if (pending.value.phase === "checked" && !(await wasCutOff(at.home)))
    return ok(undefined);
  return ownDigest(at) === pending.value.kept.digest
    ? finishHere(at, WAIT_MS)
    : finishThrough(pending.value, at);
}

/** The digest of the program that runs, when it can be read. */
function ownDigest({ running }: ChangePlace): string | undefined {
  try {
    const fd = openSync(running.executable, "r");
    try {
      return digestOfOpen(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    process.stderr.write(
      `jig: the running program cannot be read (${errorName(error)})\n`,
    );
    return undefined;
  }
}
