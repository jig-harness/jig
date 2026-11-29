/**
 * The model a headless pass of a launch stage runs on, from that stage's own
 * row of `routing.stages`: the cell for the admitted account's runtime and
 * the stage's tier, given as the model the runtime takes for it. A stage
 * whose row sets no such cell leaves the pass on the agent's own model: the
 * all-stages `routing.models` row is not read here, so a repository that
 * sets no stage row keeps its passes on the model each account's agent
 * chooses. A routing section that does not read is a failure, which the
 * launch reports while the pass runs on the agent's own model.
 */
import {
  type HarnessName,
  harnessOrDefault,
} from "../../shared/agent-harness/index.ts";
import { runtimeModel } from "../../shared/model-families.ts";
import { attempt, ok, type Outcome } from "../../shared/outcome.ts";
import {
  routingModelCell,
  type Stage,
  type Tier,
} from "../../skills/do-item/scripts/lib/routing.ts";

/**
 * The model of `stage`'s own cell for `vendor`'s runtime at `tier`, `null`
 * where the row sets none; `unreadable`, naming the field, when the routing
 * section does not read.
 */
export function stageOwnModel(
  values: Record<string, unknown> | undefined,
  vendor: HarnessName,
  stage: Stage,
  tier: Tier,
): Outcome<string | null, "unreadable"> {
  if (values === undefined) return ok(null);
  const runtime = harnessOrDefault(vendor).runtime;
  const read = attempt("unreadable", "the routing section does not read", () =>
    routingModelCell(values, runtime, tier, stage),
  );
  if (!read.ok) return read;
  const cell = read.value;
  return ok(
    cell === undefined || !cell.stage
      ? null
      : runtimeModel(runtime, cell.model),
  );
}
