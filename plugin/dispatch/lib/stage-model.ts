/**
 * The model a headless pass of a launch stage runs on, for the admitted
 * account's runtime at the stage's tier: the first of the stage's own cell
 * of `routing.stages`, the all-stages `routing.models` cell and the
 * runtime's default (`sonnet` on Claude Code and `terra` on Codex at the
 * standard tier), each given as the model the runtime takes for it. A
 * runtime with no cell anywhere leaves the pass on the agent's own model.
 *
 * The routing section is the repository's, as its default branch holds it,
 * laid over the host's user file and under the dispatcher's own
 * `JIG__ROUTING` and `JIG__ROUTING__…` variables (`stageRouting`), so a host sets a stage's
 * model for every repository it dispatches and a repository overrides it.
 * Only `routing` is read from the host's layers: every other field the tick
 * reads still comes from the default branch alone. A routing section that
 * does not read is a failure, which the caller reports.
 */
import {
  environmentLayer,
  mergeLayers,
  readConfigFile,
  userConfigPath,
  userLayerEnabled,
} from "../../shared/config-layers.ts";
import {
  type HarnessName,
  harnessOrDefault,
} from "../../shared/agent-harness/index.ts";
import { runtimeModel } from "../../shared/model-families.ts";
import { attempt, ok, type Outcome } from "../../shared/outcome.ts";
import {
  routingModelCell,
  workBatchModelCell,
  type Stage,
  type Tier,
} from "../../skills/do-item/scripts/lib/routing.ts";

/** The environment the host's layers are read from. */
type Env = Record<string, string | undefined>;

/** The `routing` key of `layer` alone, as a layer to merge; empty when it sets none. */
function routingOf(layer: Record<string, unknown>): Record<string, unknown> {
  return Object.hasOwn(layer, "routing") ? { routing: layer.routing } : {};
}

/** The variable that sets `routing` whole, and its fields after `__`. */
const ROUTING_VARIABLE = "JIG__ROUTING";

/** `env` with only the `routing` variables, in any letter case, of the `JIG__` ones, so another section's variable never fails the routing read. */
function routingEnvironment(env: Env): Env {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => {
      const normalized = name.toUpperCase();
      return (
        !normalized.startsWith("JIG__") ||
        normalized === ROUTING_VARIABLE ||
        normalized.startsWith(`${ROUTING_VARIABLE}__`)
      );
    }),
  );
}

/**
 * The routing section a stage's pass reads: the host's user file, the
 * repository's default-branch `values` over it, and the `routing`
 * variables of `env` over both, merged as the configuration layers merge,
 * `routing` alone taken from each; `unreadable`, naming the file or
 * variable, when a host layer does not read.
 */
export function stageRouting(
  values: Record<string, unknown>,
  env: Env = process.env,
): Outcome<Record<string, unknown>, "unreadable"> {
  return attempt("unreadable", "the host's routing does not read", () => {
    const layers: Record<string, unknown>[] = [];
    if (userLayerEnabled(env)) {
      const user = readConfigFile(userConfigPath(env));
      if (user !== null) layers.push(user);
    }
    layers.push(values);
    const environment = environmentLayer(routingEnvironment(env));
    if (environment !== null) layers.push(environment.values);
    return layers.reduce<Record<string, unknown>>(
      (merged, layer) => mergeLayers(merged, routingOf(layer)),
      {},
    );
  });
}

/**
 * The model `stage`'s pass runs on for `vendor`'s runtime at `tier`, `null`
 * where no layer and no default names one, or where no configuration was
 * read (`values` undefined); `unreadable`, naming the field, file or
 * variable, when the routing section does not read.
 */
export function stageModel(
  values: Record<string, unknown> | undefined,
  vendor: HarnessName,
  stage: Stage | undefined,
  tier: Tier,
  env: Env = process.env,
): Outcome<string | null, "unreadable"> {
  if (values === undefined) return ok(null);
  const runtime = harnessOrDefault(vendor).runtime;
  const routing = stageRouting(values, env);
  if (!routing.ok) return routing;
  const read = attempt("unreadable", "the routing section does not read", () =>
    stage === "work_batch"
      ? workBatchModelCell(routing.value, runtime)
      : routingModelCell(routing.value, runtime, tier, stage),
  );
  if (!read.ok) return read;
  const cell = read.value;
  return ok(cell === undefined ? null : runtimeModel(runtime, cell.model));
}
