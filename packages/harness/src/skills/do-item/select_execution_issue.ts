/**
 * Choose the next issue of an epic from its execution plan.
 *
 * Input (stdin, JSON): `{ description, epic, live, mergedConflictEdges }` —
 * the epic's description, its key, each planned issue's live state category
 * and blockers, and the merge-only conflict edges (`FROM>TO`) whose merge is
 * verified.
 * Output (JSON): `{ present, eligible, gates, mergeConflicts? }`.
 *
 * The block name comes from `do_item.execution_plan_block` in the consumer
 * overlay (default `execution-plan-v1`).
 */
import { readFile } from "node:fs/promises";
import { parseArgs } from "../../../../../plugin/shared/pickup/cli.ts";
import { executionPlanBlock } from "../../../../../plugin/shared/pickup/execution-plan-block.ts";
import {
  DEFAULT_BLOCK,
  eligibleIssues,
  type ExecutionPlan,
  hasExecutionPlanHeading,
  humanGates,
  planContradictions,
  type LiveIssue,
  readExecutionPlan,
} from "../../../../../plugin/shared/pickup/execution-plan.ts";
import { ANY_KEY_SOURCE } from "../../../../../plugin/shared/tracker/keys.ts";
import { TrackerRequestError } from "../../../../../plugin/shared/tracker/port.ts";

/** An issue key of any tracker: the plan is read without the tracker's configuration. */
const KEY = new RegExp(`^${ANY_KEY_SOURCE}$`);
const EDGE = new RegExp(`^${ANY_KEY_SOURCE}>${ANY_KEY_SOURCE}$`);

/** A plan the tracker's `blocks` contradict is refused, naming both issues of each. */
function refuseContradictions(
  plan: ExecutionPlan,
  live: Record<string, LiveIssue>,
): void {
  const contradictions = planContradictions(plan, live);
  if (contradictions.length > 0)
    throw new TrackerRequestError(
      "invalid",
      `Execution plan contradicts the tracker's blocks: ${contradictions.join("; ")}. Remove the wrong side (the tracker's blocks relation, or re-run the planner), then select again`,
    );
}

export function selectExecutionIssue(
  input: {
    description: string;
    epic: string;
    live: Record<string, LiveIssue>;
    mergedConflictEdges: string[];
  },
  block = DEFAULT_BLOCK,
) {
  if (
    typeof input !== "object" ||
    input === null ||
    typeof input.description !== "string" ||
    !KEY.test(input.epic) ||
    typeof input.live !== "object" ||
    input.live === null ||
    Array.isArray(input.live) ||
    !Array.isArray(input.mergedConflictEdges) ||
    !input.mergedConflictEdges.every(
      (e) => typeof e === "string" && EDGE.test(e),
    )
  )
    throw new Error("Malformed execution selection input");
  for (const [issue, live] of Object.entries(input.live)) {
    if (
      !KEY.test(issue) ||
      typeof live !== "object" ||
      live === null ||
      ![
        "triage",
        "backlog",
        "unstarted",
        "started",
        "completed",
        "canceled",
      ].includes(live.state) ||
      !Array.isArray(live.blockedBy) ||
      !live.blockedBy.every(
        (id: unknown) => typeof id === "string" && KEY.test(id),
      )
    )
      throw new Error("Malformed live issue state or blockers");
  }
  const plan = readExecutionPlan(input.description, block);
  if (plan === null) {
    if (hasExecutionPlanHeading(input.description))
      throw new Error(
        `Execution Plan lacks a ${block} block; re-run the planner that wrote it`,
      );
    return { present: false, eligible: [], gates: [] };
  }
  if (plan.epic !== input.epic)
    throw new Error("Execution plan belongs to a different epic");
  refuseContradictions(plan, input.live);
  return {
    present: true,
    eligible: eligibleIssues(plan, input.live, input.mergedConflictEdges),
    gates: humanGates(plan),
    mergeConflicts: plan.edges.filter((e) => e.completion === "merged"),
  };
}

async function readStdin(): Promise<string> {
  process.stdin.setEncoding("utf8");
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

export async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv, {
    flags: [],
    values: ["input"],
    noPositional: true,
    usage: "Usage: jig skill do-item select_execution_issue [--input <path>]",
  });
  if (!args.ok) {
    console.error(args.message);
    return 2;
  }
  const path = args.args.values.get("input");
  try {
    const text = await (path === undefined
      ? readStdin()
      : readFile(path, "utf8"));
    console.log(
      JSON.stringify(
        selectExecutionIssue(JSON.parse(text), executionPlanBlock()),
      ),
    );
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
