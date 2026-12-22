/**
 * What a planner command needs from its surroundings, in one place a test can
 * replace: the tracker, the configuration, the ops check's runner and the
 * clock. The default reads the repository's own configuration
 * (`shared/consumer.ts`) and opens its tracker through the port.
 */

import { run } from "../../../../../../plugin/shared/proc.ts";
import { currentMs } from "../../../../../../plugin/shared/time.ts";
import { trackerConfig } from "../../../../../../plugin/shared/tracker/config.ts";
import { openTracker } from "../../../shared/tracker/index.ts";
import {
  ANY_KEY_SOURCE,
  issueKeysOrNull,
} from "../../../../../../plugin/shared/tracker/keys.ts";
import { executionPlanBlock } from "../../../shared/pickup/execution-plan-block.ts";
import {
  type OpsCheck,
  type OpsRunner,
  runOpsCheck,
} from "../../../../../../plugin/shared/ops-check.ts";
import { defaultStartEvidence, type StartEvidence } from "./start-evidence.ts";
import { type PlanEpicSettings, planEpicSettings } from "./settings.ts";
import {
  type PlanTracker,
  type ReadContext,
  snapshotSettings,
} from "./tracker-read.ts";

export interface Runtime {
  tracker(): PlanTracker;
  /** The planner's own settings (`plan_epic`). */
  settings(): PlanEpicSettings;
  /** The key a person's argument names, in the tracker's canonical form; `null` when it names none. */
  normalizeKey(input: string): string | null;
  /** The labels and block name the planner reads from the tracker's configuration. */
  readContext(tracker: PlanTracker): ReadContext;
  nowMs(): number;
}

const ANY_KEY = new RegExp(`^${ANY_KEY_SOURCE}$`);

export function defaultRuntime(
  runner?: OpsRunner,
  startEvidence: StartEvidence = defaultStartEvidence(),
): Runtime {
  return {
    tracker: () => openTracker(),
    settings: () => planEpicSettings(),
    normalizeKey: (input) => {
      const keys = issueKeysOrNull();
      if (keys !== null) return keys.normalize(input);
      return ANY_KEY.test(input.trim()) ? input.trim() : null;
    },
    readContext: (tracker) =>
      readContextOf(
        tracker,
        planEpicSettings(),
        runner,
        undefined,
        undefined,
        startEvidence,
      ),
    nowMs: currentMs,
  };
}

/** The read context for a tracker and the planner's settings, with the ops check and the check that a child has not started wired in. */
function readContextOf(
  tracker: PlanTracker,
  settings: PlanEpicSettings,
  runner?: OpsRunner,
  config: Pick<ReturnType<typeof trackerConfig>, "labels"> = trackerConfig(),
  block: string = executionPlanBlock(),
  startEvidence?: StartEvidence,
): ReadContext {
  const command = settings.opsCheckCommand;
  const checkOps =
    command === null
      ? undefined
      : (key: string): Promise<OpsCheck> =>
          runOpsCheck(command, key, runner ?? run);
  return {
    settings: snapshotSettings(tracker, config.labels, block),
    epicTypes: config.labels.epicTypes,
    scope: settings.scope,
    ...(startEvidence === undefined ? {} : { startEvidence }),
    ...(checkOps === undefined ? {} : { checkOps }),
  };
}
