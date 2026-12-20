/**
 * Fetch one issue through the consumer's tracker, with a sub-issue completion
 * analysis.
 *
 * Type: Discovery
 * Input: an issue key in the configured tracker's shape (`ENG-123`, `#123`;
 *   a GitHub issue also by its number or web address)
 * Output: JSON with the issue's details, labels, its facets (`type` and
 *   `size`, `null` for none, and `priority`, 0 for none), the tracker's own
 *   issue type (`nativeType`, `null` where there is none), whether it is an
 *   epic (`isEpic`: the epic label, or an issue type
 *   `issue_tracker.labels.epic_types` lists), children and
 *   `sub_issue_analysis`
 *
 * Usage:
 *     jig skill do-item get_issue <issue-key> [--verbose]
 *
 * Exit codes: 0 found, 2 absent or unreadable (JSON `reason` distinguishes
 * `not-found` from `read-failed`), 1 unexpected error (no tracker configured).
 *
 * The tracker comes from `issue_tracker` in the consumer overlay
 * (`lib/tracker/`).
 */

import {
  formatJson,
  isPrettyJson,
} from "../../../../../plugin/shared/json-out.ts";
import {
  failingAsError,
  parseArgs,
} from "../../../../../plugin/shared/pickup/cli.ts";
import { classifyChildState } from "../../../../../plugin/shared/pickup/child-state.ts";
import { openTracker } from "../../../../../plugin/shared/tracker/index.ts";
import {
  type IssueKeys,
  issueKeysOrNull,
} from "../../../../../plugin/shared/tracker/keys.ts";
import {
  CANONICAL_STATES,
  type Issue,
  type IssueState,
  type IssueSummary,
  type StateMap,
  type Tracker,
} from "../../../../../plugin/shared/tracker/port.ts";

interface ChildOut {
  nativeType?: string | null;
  identifier: string;
  title: string;
  state: IssueState;
  labels?: Array<{ name: string }>;
}

/** Child facts kept in the script transport's stable output shape. */
function childOut(c: IssueSummary): ChildOut {
  return {
    identifier: c.identifier,
    title: c.title,
    state: c.state,
    ...(c.nativeType === undefined ? {} : { nativeType: c.nativeType }),
    ...(c.labels === undefined
      ? {}
      : { labels: c.labels.map((name) => ({ name })) }),
  };
}

/**
 * The script's JSON answer for one issue. `stateNames` are the tracker's own
 * names for the canonical states, read when a child's state has no category.
 */
export function issueResult(
  issue: Issue,
  stateNames?: Readonly<StateMap>,
  childStateNames?: (child: ChildOut) => Readonly<StateMap>,
): Record<string, unknown> {
  // Child labels keep the `{ name }` shape `reconcile_parent_status.ts` reads.
  const children = issue.children.map(childOut);
  const result: Record<string, unknown> = {
    found: true,
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    description: issue.description,
    updatedAt: issue.updatedAt,
    archivedAt: issue.archivedAt,
    // `{ name: "Unknown", type: "unknown" }` is the unreadable-state sentinel
    // the reconciler and do-item's SKILL.md reject, so it is emitted only
    // when the tracker gave neither field. A real state named "Unknown"
    // with no category keeps its empty type and stays readable.
    state:
      issue.state.name || issue.state.type
        ? {
            name: issue.state.name || "Unknown",
            type: issue.state.type,
          }
        : { name: "Unknown", type: "unknown" },
    labels: issue.labels,
    type: issue.type,
    priority: issue.priority,
    size: issue.size,
    nativeType: issue.nativeType,
    isEpic: issue.isEpic,
    url: issue.url,
    parent: issue.parent,
    children,
    assignee: issue.assignee,
    project: issue.project,
  };

  result.sub_issue_analysis = analyzeChildren(
    children,
    stateNames,
    childStateNames,
  );
  return result;
}

function bucketChildren(
  children: ChildOut[],
  stateNames?: Readonly<StateMap>,
  childStateNames?: (child: ChildOut) => Readonly<StateMap>,
) {
  const buckets = {
    completed: [] as string[],
    abandoned: [] as string[],
    incomplete: [] as string[],
  };
  for (const child of children) {
    const bucket = classifyChildState(
      child.state,
      childStateNames?.(child) ?? stateNames,
    );
    buckets[bucket].push(child.identifier);
  }
  return buckets;
}

/** Completion counts use the native workflow vocabulary of each child. */
function analyzeChildren(
  children: ChildOut[],
  stateNames?: Readonly<StateMap>,
  childStateNames?: (child: ChildOut) => Readonly<StateMap>,
): Record<string, unknown> {
  if (children.length === 0) return { total: 0, has_sub_issues: false };
  const { completed, abandoned, incomplete } = bucketChildren(
    children,
    stateNames,
    childStateNames,
  );
  // The denominator is the work that could still complete: abandoned
  // children count in neither the numerator nor the denominator.
  const eligible = children.length - abandoned.length;
  return {
    total: children.length,
    completed: completed.length,
    abandoned: abandoned.length,
    incomplete: incomplete.length,
    progress_percent:
      eligible === 0 ? 100 : Math.round((completed.length / eligible) * 100),
    completed_issues: completed,
    abandoned_issues: abandoned,
    incomplete_issues: incomplete,
    next_issue: incomplete[0] ?? null,
    all_complete: incomplete.length === 0,
  };
}

function notFound(
  issueId: string,
  keys: IssueKeys | null,
): Record<string, unknown> {
  // A tracker that reads a bare number keys issues by number alone (GitHub).
  const byNumber = keys?.normalize("123") != null;
  return {
    error: `Issue ${issueId} not found`,
    found: false,
    reason: "not-found",
    suggestions: [
      byNumber
        ? `Check the issue number (e.g. ${keys?.example}, 123 or the issue's web address)`
        : `Check the key format (e.g. ${keys?.example ?? "ENG-123"}, not just 123)`,
      byNumber
        ? "Check issue_tracker.github.repository in .config/jig.yaml"
        : "Check issue_tracker.team in .config/jig.yaml",
      "Use the tracker's own integration (Linear: the get_issue MCP tool; GitHub: gh issue view)",
    ],
  };
}

/**
 * Fetch one issue. A missing issue carries key hints; a refused or unreadable
 * tracker answer carries its failure without suggesting a different key.
 * Both keep `found: false`, so callers that require a found issue stop.
 * The key is normalized where the configured tracker recognizes it.
 */
export async function getIssue(
  input: string,
  tracker: Tracker = openTracker(),
  keys: IssueKeys | null = issueKeysOrNull(),
): Promise<Record<string, unknown>> {
  const issueId = keys?.normalize(input) ?? input;
  let issue: Issue | null;
  try {
    issue = await tracker.getIssue(issueId);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return {
      error: `Issue ${issueId} could not be read: ${why}`,
      found: false,
      reason: "read-failed",
    };
  }
  if (issue === null) return notFound(issueId, keys);
  const stateNames = Object.fromEntries(
    CANONICAL_STATES.map((s) => [s, tracker.stateName(s, issue)]),
  ) as StateMap;
  return issueResult(
    issue,
    stateNames,
    (child) =>
      Object.fromEntries(
        CANONICAL_STATES.map((state) => [
          state,
          tracker.stateName(state, child.nativeType ?? null),
        ]),
      ) as StateMap,
  );
}

export async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv, {
    flags: ["verbose", "pretty"],
    values: [],
    usage:
      "usage: jig skill do-item get_issue <issue-key> [--verbose] [--pretty]",
  });
  if (!parsed.ok) {
    console.error(parsed.message);
    return 2;
  }
  const verbose = parsed.args.flags.has("verbose");
  const pretty = parsed.args.flags.has("pretty") || isPrettyJson([]);
  const issueId = parsed.args.positional;

  return failingAsError(verbose, async () => {
    if (verbose) console.error(`Fetching issue: ${issueId}`);
    const result = await getIssue(issueId);
    if (verbose) describe(result);
    console.log(formatJson(result, pretty));
    return result.found === true ? 0 : 2;
  });
}

/** What `--verbose` says on stderr about the issue read. */
function describe(result: Record<string, unknown>): void {
  if (result.found !== true) {
    console.error(String(result.error));
    return;
  }
  console.error(`Found: ${String(result.title)}`);
  const analysis = result.sub_issue_analysis as
    | { total?: number; completed?: number; abandoned?: number }
    | undefined;
  if ((analysis?.total ?? 0) > 0) {
    // Same denominator as progress_percent: abandoned children excluded.
    const eligible = (analysis?.total ?? 0) - (analysis?.abandoned ?? 0);
    console.error(`Sub-issues: ${analysis?.completed}/${eligible} complete`);
  }
}
