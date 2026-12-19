// Scope: what an agent that ended left, as the payload of its order's reply:
// its own report, the files it lists as this harness measured them, and the
// tokens its tool reported.
import type { AgentEnd } from "./agent.ts";
import { collectArtifacts } from "./artifacts.ts";
import { CONTENT_CHECKS, ORDER_KINDS, proposalPayload } from "./orders.ts";
import { fileBelow } from "./paths.ts";
import type { Prepared } from "./prepare.ts";
import type { Order } from "./protocol.ts";
import type { InstalledTool } from "./record.ts";
import { ok, type Outcome, refuse } from "./refusal.ts";
import {
  parseResult,
  RESULT_BYTES,
  RESULT_FILE,
  type ResultField,
} from "./result.ts";
import { now } from "./time.ts";
import { TOOLS } from "./tools.ts";

/** The tokens the tool reported, in the protocol's form. */
function usageOf(
  order: Order,
  tool: InstalledTool,
  end: AgentEnd,
  startedAtMs: number,
): Outcome<unknown> {
  const { provider, usage } = TOOLS[tool.id];
  const models = usage(end.stdout, order.payload.execution.model);
  if (models === undefined)
    return refuse(
      "dependency-unavailable",
      `${tool.id} reported no token usage, which a proposal must carry`,
    );
  const endedAtMs = Math.max(now(), startedAtMs);
  const total = (pick: "input" | "output") =>
    models.reduce((sum, one) => sum + one[pick], 0);
  return ok({
    inputTokens: total("input"),
    outputTokens: total("output"),
    tokenBreakdown: models.map((one) => ({
      provider,
      model: one.model,
      stage: order.kind,
      inputTokens: one.input,
      outputTokens: one.output,
      ...(one.cacheRead === undefined
        ? {}
        : { cacheReadTokens: one.cacheRead }),
      ...(one.cacheWrite === undefined
        ? {}
        : { cacheWriteTokens: one.cacheWrite }),
      startedAtMs,
      endedAtMs,
    })),
  });
}

/** The proposal the agent's files make, checked and measured. */
export function proposalOf(
  order: Order,
  prepared: Prepared,
  end: AgentEnd,
  startedAtMs: number,
): Outcome<Readonly<Record<string, unknown>>> {
  if (end.failure !== undefined)
    return refuse(
      "dependency-unavailable",
      `${prepared.tool.id} could not be started (${end.failure})`,
    );
  if (end.code !== 0)
    return refuse(
      "internal-defect",
      `${prepared.tool.id} ended with ${end.signal ?? `exit code ${end.code}`}`,
    );
  const { artifacts, fields } = ORDER_KINDS[order.kind];
  const body = fileBelow(
    prepared.outputDir,
    RESULT_FILE,
    "the agent's result",
    {
      most: RESULT_BYTES,
    },
  );
  if (!body.ok) return refuse("internal-defect", body.reason);
  const proposal = parseResult(
    body.value.toString("utf8"),
    Object.keys(fields) as ResultField[],
  );
  if (!proposal.ok) return proposal;
  const made = collectArtifacts(
    prepared.outputDir,
    proposal.value.artifacts,
    artifacts,
    CONTENT_CHECKS,
  );
  if (!made.ok) return made;
  const usage = usageOf(order, prepared.tool, end, startedAtMs);
  return usage.ok
    ? proposalPayload(
        order,
        prepared.targets,
        proposal.value,
        made.value,
        usage.value,
      )
    : usage;
}
