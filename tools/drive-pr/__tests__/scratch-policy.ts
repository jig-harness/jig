/**
 * Drivers for suites that reach a CI-repair pass. A driver whose base branch
 * cannot be read fails its CI repair closed, and a scratch repository has no
 * fetchable remote, so these wrappers load `fixtures/scratch-policy-preload.ts`
 * ahead of the driver: it names a real commit holding the fixture's
 * configuration as the base, and the repair-policy reader still selects the
 * skill and model from it with its production code.
 */
import { SCRATCH_POLICY_PRELOAD } from "./drive-loop-harness.ts";

export {
  SCRATCH_POLICY_PRELOAD,
  runDrive,
  runDriveIn,
  spawnDriveIn,
} from "./drive-loop-harness.ts";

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
