/** Resolve a role or batch model for a skill's current runtime. */
import { readOverlay } from "../../../shared/consumer.ts";
import { runtimeModel } from "../../../shared/model-families.ts";
import { oneOf, RoutingError, runtimeKey } from "./lib/routing-fields.ts";
import {
  STAGES,
  SUBAGENT_ROLES,
  subagentModelCell,
  workBatchModelCell,
} from "./lib/routing.ts";

try {
  const [role, runtime, stage, ...extra] = process.argv.slice(2);
  if (
    runtime === undefined ||
    extra.length > 0 ||
    (role === "work_batch" && stage !== undefined)
  )
    throw new RoutingError(
      "Usage: resolve-role.ts <role|work_batch> <runtime> [stage]",
    );
  runtimeKey(runtime, "runtime");
  const overlay = readOverlay();
  const cell =
    role === "work_batch"
      ? workBatchModelCell(overlay, runtime)
      : subagentModelCell(
          overlay,
          runtime,
          oneOf(role, SUBAGENT_ROLES, "role"),
          stage === undefined ? undefined : oneOf(stage, STAGES, "stage"),
        );
  console.log(
    JSON.stringify({
      model: cell === undefined ? null : runtimeModel(runtime, cell.model),
    }),
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
