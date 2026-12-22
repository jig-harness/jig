/**
 * Drivers for suites that reach a CI-repair pass. A driver whose base branch
 * cannot be read fails its CI repair closed, and a scratch repository has no
 * fetchable remote, so these wrappers load `fixtures/scratch-policy-preload.ts`
 * ahead of the driver: it names a real commit holding the fixture's
 * configuration as the base, and the repair-policy reader still selects the
 * skill and model from it with its production code.
 */
import { join } from "node:path";
import {
  runDrive as rawRunDrive,
  runDriveIn as rawRunDriveIn,
  spawnDriveIn as rawSpawnDriveIn,
} from "./drive-loop-harness.ts";

/** The preload that gives a scratch driver a readable base commit. */
export const SCRATCH_POLICY_PRELOAD = join(
  import.meta.dir,
  "fixtures",
  "scratch-policy-preload.ts",
);

/** The argv that runs `script` under the preload, for a test's own spawn. */
export function scratchPolicyArgv(script: string, ...args: string[]): string[] {
  return [
    process.execPath,
    "--preload",
    SCRATCH_POLICY_PRELOAD,
    script,
    ...args,
  ];
}

/** `runDrive` with a readable scratch base unless the caller names a preload. */
export const runDrive: typeof rawRunDrive = (fixture, args, cwd, opts = {}) =>
  rawRunDrive(fixture, args, cwd, {
    ...opts,
    preload: opts.preload ?? SCRATCH_POLICY_PRELOAD,
  });

/** `runDriveIn` with a readable scratch base unless the caller names a preload. */
export const runDriveIn: typeof rawRunDriveIn = (
  dir,
  stateDir,
  args,
  cwd,
  opts = {},
) =>
  rawRunDriveIn(dir, stateDir, args, cwd, {
    ...opts,
    preload: opts.preload ?? SCRATCH_POLICY_PRELOAD,
  });

/** `spawnDriveIn` with a readable scratch base unless the caller names a preload. */
export const spawnDriveIn: typeof rawSpawnDriveIn = (
  dir,
  stateDir,
  args,
  cwd,
  opts = {},
) =>
  rawSpawnDriveIn(dir, stateDir, args, cwd, {
    ...opts,
    preload: opts.preload ?? SCRATCH_POLICY_PRELOAD,
  });
