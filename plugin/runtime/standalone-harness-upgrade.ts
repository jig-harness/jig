/**
 * Before a start: a change from one installed set to another that was cut off
 * is finished or taken back. Its record (`upgrade.json`,
 * [RECORDS.md](../RECORDS.md#the-record-of-an-upgrade)) names the set that was
 * kept. That set worked before the change, so its program makes the repair,
 * once its bytes are the recorded ones; this launcher only starts it. While
 * another process makes the change, that program waits for it, so nothing
 * starts from a set that was not checked.
 *
 * The `jig` command comes here through the launcher, and the dispatcher
 * through `standalone-dispatcher.ts`. Two at the same moment are kept apart by
 * the lock that the repair takes.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { attempt, failed, ok } from "../shared/outcome.ts";
import { type Infer, matches, s } from "../shared/shapes.ts";
import {
  errorName,
  trustedDigest,
  trustedText,
} from "./standalone-harness-files.ts";
import { type Checked, DIGEST } from "./standalone-harness-release.ts";

/** The command of every installed `jig` that makes the repair. */
const FINISH = "finish-upgrade";
/** Longer than that command waits for a live change and then needs itself. */
const FINISH_MS = 15 * 60_000;
/** The mark of an agent's process, which repairs nothing. */
const MANAGED = "JIG_MANAGED_WORKER";

/** What is read of the record: a later release may say more, and name other phases. */
const PENDING = s.object({
  schema: s.literal("jig-upgrade/v1"),
  phase: s.string({ minLength: 1, maxLength: 32 }),
  kept: s.object({
    program: s.string({ minLength: 1, maxLength: 4096 }),
    digest: s.string({ pattern: DIGEST.source }),
  }),
});

const refused = (reason: string, cause?: unknown): Checked<never> =>
  failed("version-incompatible", reason, cause);

/** The change under way beside the installation record, or null. */
function pendingAt(
  path: string,
  cwd: string | null,
): Checked<Infer<typeof PENDING> | null> {
  if (!existsSync(path)) return ok(null);
  const read = trustedText("the record of the upgrade", path, cwd);
  if (!read.ok)
    // Whoever made the change may have ended it since.
    return existsSync(path)
      ? refused(read.failure.reason, read.failure.cause)
      : ok(null);
  const parsed = attempt("invalid", path, (): unknown =>
    JSON.parse(read.value.text),
  );
  return parsed.ok && matches(PENDING, parsed.value)
    ? ok(parsed.value as Infer<typeof PENDING>)
    : refused(
        `the record of the upgrade ${path} is not in the form this launcher reads, so it is left alone; the jig that wrote it finishes the upgrade`,
      );
}

/** How the kept set's program settles a change: what is started, and how. */
export interface Repair {
  readonly program: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
}

/** The repair that the change beside the record at `recordFile` needs, or null when none is left unchecked. `isWhole` asks for the last steps of a checked one instead. */
export function repairOf(
  recordFile: string,
  env: NodeJS.ProcessEnv,
  cwd: string | null,
  isWhole = false,
): Checked<Repair | null> {
  if (env[MANAGED] !== undefined) return ok(null);
  const path = join(dirname(recordFile), "upgrade.json");
  const pending = pendingAt(path, cwd);
  if (!pending.ok) return pending;
  // A checked set is whole and in force. What is left to do holds nobody up.
  if (pending.value === null || (pending.value.phase === "checked") !== isWhole)
    return ok(null);
  const { program, digest } = pending.value.kept;
  const bytes = trustedDigest("the kept harness", program, cwd);
  const problem = !bytes.ok
    ? bytes.failure.reason
    : bytes.value === digest
      ? null
      : `the kept harness ${program} was changed after the install`;
  if (problem !== null)
    return refused(
      `an upgrade was cut off, and the program that finishes it cannot run: ${problem}. Run the jig that ${recordFile} names under \`harness\` with \`upgrade --release <folder>\`, with the folder of the release it names or a later one`,
    );
  return ok({
    program,
    args: [FINISH],
    env: { ...env, JIG_HOME: dirname(dirname(recordFile)) },
    timeoutMs: FINISH_MS,
  });
}

/** What a repair that ended with `said` came to. */
export const repaired = (
  status: number | null,
  said: string,
  cause?: unknown,
): Checked<undefined> =>
  status === 0
    ? ok(undefined)
    : refused(
        `an upgrade was cut off and could not be finished (${said})`,
        cause,
      );

/** Has the kept set's program settle a change that is not checked yet, or with `isWhole` one that is, if there is one beside the record at `recordFile`. */
export function settleUpgrade(
  recordFile: string,
  env: NodeJS.ProcessEnv,
  cwd: string | null,
  isWhole = false,
): Checked<undefined> {
  const repair = repairOf(recordFile, env, cwd, isWhole);
  if (!repair.ok) return repair;
  if (repair.value === null) return ok(undefined);
  const { program, args, timeoutMs, env: given } = repair.value;
  const ran = spawnSync(program, args, {
    cwd: "/",
    env: given,
    // Standard output belongs to the command that found the change.
    stdio: ["ignore", 2, 2],
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  return repaired(
    ran.status,
    ran.error === undefined
      ? `exit ${ran.status ?? ran.signal}`
      : errorName(ran.error),
    ran.error,
  );
}
