/** Resolve a role or batch model for a skill's current runtime. */
import { runEntry } from "./cli.ts";
import { readOverlay } from "../consumer.ts";
import { ciRepairPolicySource } from "../ci-repair-policy.ts";
import { delegationModel } from "../model-families.ts";
import { oneOf, RoutingError, runtimeKey } from "./routing-fields.ts";
import {
  STAGES,
  SUBAGENT_ROLES,
  subagentModelCell,
  workBatchModelCell,
} from "./routing.ts";

/**
 * The configuration a role is resolved from. The `ci_repair` role is
 * control-plane policy — a driver repairing a pull request must not let the
 * branch being repaired choose or invalidate its own repair delegate — so
 * inside a driver it reads the trusted base snapshot with the host layers
 * over it (`shared/ci-repair-policy.ts`), never the checkout, and a failed
 * lookup stops the resolution instead of falling back to the pull request's
 * files. Every other role keeps the working-tree configuration.
 */
function roleOverlay(role: string): Record<string, unknown> {
  if (role !== "ci_repair") return readOverlay();
  const source = ciRepairPolicySource();
  if (source.from === "trusted") return source.values;
  if (source.from === "working-tree") return readOverlay();
  throw new RoutingError(
    `routing.subagents.ci_repair: the ${source.branch} branch's configuration cannot be read (${source.reason})`,
  );
}

export async function main([
  role,
  runtime,
  stage,
  ...extra
]: string[]): Promise<number> {
  try {
    if (
      role === undefined ||
      runtime === undefined ||
      extra.length > 0 ||
      (role === "work_batch" && stage !== undefined)
    )
      throw new RoutingError(
        "Usage: resolve-role.ts <role|work_batch> <runtime> [stage]",
      );
    runtimeKey(runtime, "runtime");
    const overlay = roleOverlay(role);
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
        model: cell === undefined ? null : delegationModel(runtime, cell.model),
      }),
    );
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

// The review skill starts it as a program of its own, in its base snapshot.
if (import.meta.main) runEntry(() => main(process.argv.slice(2)));
