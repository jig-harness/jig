/**
 * The model a headless pass of a launch stage runs on, from that stage's own
 * row of `routing.stages`: the cell for the admitted account's runtime and
 * the stage's tier, given as the model the runtime takes for it. A stage
 * whose row sets no such cell, and a routing section that does not read,
 * leave the pass on the agent's own model: the all-stages `routing.models`
 * row is not read here, so a repository that sets no stage row keeps its
 * passes on the model each account's agent chooses.
 */
import {
  type HarnessName,
  harnessOrDefault,
} from "../../shared/agent-harness/index.ts";
import { swallow } from "../../shared/errors.ts";
import { runtimeModel } from "../../shared/model-families.ts";
import {
  routingModelCell,
  type Stage,
  type Tier,
} from "../../skills/do-item/scripts/lib/routing.ts";

/** The model of `stage`'s own cell for `vendor`'s runtime at `tier`, `null` where the row sets none. */
export function stageOwnModel(
  values: Record<string, unknown> | undefined,
  vendor: HarnessName,
  stage: Stage,
  tier: Tier,
): string | null {
  if (values === undefined) return null;
  const runtime = harnessOrDefault(vendor).runtime;
  try {
    const cell = routingModelCell(values, runtime, tier, stage);
    if (cell === undefined || !cell.field.startsWith("routing.stages."))
      return null;
    return runtimeModel(runtime, cell.model);
  } catch (error) {
    // The configuration's own load reports a routing section that does not read.
    swallow(
      error,
      `routing.stages.${stage} does not read; the agent's own model`,
    );
    return null;
  }
}
