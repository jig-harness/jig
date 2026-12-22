// Scope: what an agent that ended left, as the payload of its order's reply:
// its own report, the files it lists as this harness measured them, and the
// tokens its tool reported.
import type { AgentEnd } from "./agent.ts";
import { classifyAntigravityFailure, GOOGLE_TOKENS } from "./antigravity.ts";
import {
  type Collected,
  collectArtifacts,
  isDiscarded,
  type Secret,
} from "./artifacts.ts";
import { CONTENT_CHECKS, ORDER_KINDS, proposalPayload } from "./orders.ts";
import { isolationRefusal, signInsOf } from "./isolation.ts";
import { patchApplyProblem } from "./patch-check.ts";
import { fileBelow } from "./paths.ts";
import type { Prepared } from "./prepare.ts";
import { askedIn, mayAsk, type Question } from "./question.ts";
import type { Order } from "./protocol.ts";
import type { InstalledTool } from "./record.ts";
import { malformedHandIn, ok, type Outcome, refuse } from "./refusal.ts";
import {
  parseResult,
  type Proposal,
  RESULT_BYTES,
  RESULT_FILE,
  RESULT_SCHEMA,
  type ResultField,
} from "./result.ts";
import {
  correctionProblem,
  questionCorrectionProblem,
  type RefusedHandIn,
} from "./refused-handin.ts";
import { now } from "./time.ts";
import { type ModelUsage, readsOnly, TOOLS } from "./tools.ts";
import { startingCommit } from "./working-rules.ts";

/** The tokens the tool reported, in the protocol's form. */
function usageOf(
  order: Order,
  tool: InstalledTool,
  end: AgentEnd,
  startedAtMs: number,
  secrets: readonly string[],
  streamedUsage?: { readonly models: readonly ModelUsage[] | undefined },
): Outcome<unknown> {
  const { provider, usage } = TOOLS[tool.id];
  const models =
    streamedUsage === undefined
      ? usage(end.stdout, order.payload.execution.model)
      : streamedUsage.models;
  if (models === undefined)
    return refuse(
      "dependency-unavailable",
      `${tool.id} reported no token usage, which a proposal must carry`,
    );
  if (
    models.some(({ model }) => secrets.some((secret) => model.includes(secret)))
  )
    return refuse("internal-defect", "the agent's usage held its sign-in");
  const endedAtMs = Math.max(now(), startedAtMs);
  const total = (pick: "input" | "output") =>
    models.reduce((sum, one) => sum + one[pick], 0);
  return ok({
    inputTokens: total("input"),
    outputTokens: total("output"),
    tokenBreakdown: models.map((one) => ({
      provider: one.provider ?? provider,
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
      ...(one.reasoning === undefined
        ? {}
        : { reasoningTokens: one.reasoning }),
      startedAtMs,
      endedAtMs,
    })),
  });
}

/** Tool-level execution failure before reading result files. */
function endProblem(toolId: InstalledTool["id"], end: AgentEnd) {
  const notIsolated = isolationRefusal(toolId, end);
  if (notIsolated !== undefined) return notIsolated;
  if (toolId === "antigravity") {
    const failure = classifyAntigravityFailure(end);
    if (failure !== undefined) return failure;
  }
  if (end.failure !== undefined)
    return refuse(
      "dependency-unavailable",
      `${toolId} could not be started (${end.failure})`,
    );
  if (end.code !== 0)
    return refuse(
      "dependency-unavailable",
      `${toolId} ended with ${end.signal ?? `exit code ${end.code}`}`,
    );
  return undefined;
}

/** Reject patch artifacts or code-fix claims produced by a read-only tool. */
function readOnlyArtifactProblem(
  toolId: InstalledTool["id"],
  kind: Order["kind"],
  proposal: {
    readonly artifacts: readonly { readonly kind: string }[];
    readonly threadOutcomes?: readonly { readonly disposition: string }[];
    readonly summaryOutcomes?: readonly { readonly disposition: string }[];
  },
) {
  if (!readsOnly(toolId, kind)) return undefined;
  if (proposal.artifacts.some((a) => a.kind === "patch"))
    return refuse(
      "effect-forbidden",
      `read-only ${toolId} attempts may not propose code patches`,
    );
  const claimedFix =
    proposal.threadOutcomes?.some((t) => t.disposition === "fixed") === true ||
    proposal.summaryOutcomes?.some((s) => s.disposition === "fixed") === true;
  if (claimedFix)
    return refuse(
      "effect-forbidden",
      `read-only ${toolId} attempts may not claim fixed code dispositions`,
    );
  return undefined;
}

interface HandedIn {
  readonly proposal: Proposal;
  readonly made: Collected;
}

/** Reads the result envelope and all listed files with the same checks as
 * hand-in. `asks` says whether the order lets its agent ask a person. */
export function readHandIn(
  kind: Order["kind"],
  outputDir: string,
  held: readonly Secret[] = [],
  asks = false,
): Outcome<HandedIn | { readonly question: Question }> {
  const { artifacts, fields } = ORDER_KINDS[kind];
  const body = fileBelow(outputDir, RESULT_FILE, "the agent's result", {
    most: RESULT_BYTES,
  });
  if (!body.ok) return malformedHandIn(body.reason);
  if (isDiscarded(outputDir, body.value, held))
    return refuse("internal-defect", "the agent's result held its sign-in");
  const text = body.value.toString("utf8");
  const asked = askedIn(text, RESULT_SCHEMA, asks);
  if (asked !== undefined)
    return asked.ok ? ok({ question: asked.value }) : asked;
  const proposal = parseResult(text, Object.keys(fields) as ResultField[]);
  if (!proposal.ok) return proposal;
  const made = collectArtifacts(
    outputDir,
    proposal.value.artifacts,
    artifacts,
    CONTENT_CHECKS,
    held,
  );
  return made.ok ? ok({ proposal: proposal.value, made: made.value }) : made;
}

/** Check that a proposed patch applies cleanly to the order's starting commit. */
export function handInPatchProblem(
  kind: Order["kind"],
  outputDir: string,
  made: Collected,
  commit: string,
  gitCommonDir: string,
  gitProgram = process.env.JIG_CHECKOUT_GIT ?? "/usr/bin/git",
): string | undefined {
  const patchRef = made.refs.find((ref) => ref.kind === "patch");
  if (!patchRef) return undefined;
  const bytes = fileBelow(outputDir, patchRef.relativePath, "the patch file", {
    most: 64 << 20,
  });
  if (!bytes.ok) return bytes.reason;
  return patchApplyProblem(
    gitCommonDir,
    commit,
    bytes.value,
    kind === "conflict.resolve",
    gitProgram,
  );
}

/** The proposal the agent's files make, checked and measured, or its question. */
export function proposalOf(
  order: Order,
  prepared: Prepared,
  end: AgentEnd,
  startedAtMs: number,
  extraSecrets: readonly string[] = [],
  streamedUsage?: { readonly models: readonly ModelUsage[] | undefined },
  original?: RefusedHandIn,
  gitCommonDir?: string,
): Outcome<Readonly<Record<string, unknown>>> {
  const ended = endProblem(prepared.tool.id, end);
  if (ended !== undefined) return ended;
  const secrets = [
    ...signInsOf(prepared.tool.id, process.env),
    ...extraSecrets,
  ];
  const held = [
    ...secrets,
    ...(prepared.tool.id === "antigravity" ? GOOGLE_TOKENS : []),
  ];
  const handIn = readHandIn(
    order.kind,
    prepared.outputDir,
    held,
    mayAsk(order),
  );
  if (!handIn.ok) return handIn;
  if ("question" in handIn.value) {
    const { workId, attempt } = order.payload;
    const { question } = handIn.value;
    return (
      questionCorrectionProblem(original) ?? ok({ workId, attempt, question })
    );
  }
  const { proposal, made } = handIn.value;
  const readOnly = readOnlyArtifactProblem(
    prepared.tool.id,
    order.kind,
    proposal,
  );
  if (readOnly !== undefined) return readOnly;
  const commit = startingCommit(order);
  const patchProblem =
    gitCommonDir && commit
      ? handInPatchProblem(
          order.kind,
          prepared.outputDir,
          made,
          commit,
          gitCommonDir,
        )
      : undefined;
  if (patchProblem !== undefined) return malformedHandIn(patchProblem, true);
  const changed =
    original && correctionProblem(order.kind, original, proposal, made);
  if (changed !== undefined) return changed;
  const usage = usageOf(
    order,
    prepared.tool,
    end,
    startedAtMs,
    secrets,
    streamedUsage,
  );
  return usage.ok
    ? proposalPayload(order, prepared.targets, proposal, made, usage.value)
    : usage;
}
