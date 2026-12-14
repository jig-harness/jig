#!/usr/bin/env bun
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
 *     bun get_issue.ts <issue-key> [--verbose]
 *
 * Exit codes: 0 found, 2 absent or unreadable (JSON `reason` distinguishes
 * `not-found` from `read-failed`), 1 unexpected error (no tracker configured).
 *
 * The tracker comes from `issue_tracker` in the consumer overlay
 * (`lib/tracker/`).
 */

import { formatJson, isPrettyJson } from "../../../shared/json-out.ts";
import { failingAsError, parseArgs, runEntry } from "./lib/cli.ts";
import { openTracker } from "./lib/tracker/index.ts";
import { type IssueKeys, issueKeysOrNull } from "./lib/tracker/keys.ts";
import {
  CANONICAL_STATES,
  type Issue,
  type IssueState,
  type IssueSummary,
  type StateMap,
  type Tracker,
} from "./lib/tracker/port.ts";

interface ChildOut {
  nativeType?: string | null;
  identifier: string;
  title: string;
  state: IssueState;
  labels?: Array<{ name: string }>;
}

/**
 * The state categories a tracker reports. A recognized category is
 * authoritative; the name is consulted only when the tracker gives none.
 * Exported so `reconcile_parent_status.ts` applies the same precedence.
 */
export const KNOWN_STATE_TYPES = new Set([
  "triage",
  "backlog",
  "unstarted",
  "started",
  "completed",
  "canceled",
  "duplicate",
]);

/**
 * The fallback's whole state names, compared exactly (case-insensitive). A
 * substring match would read "Incomplete" as complete and "Not done" as done,
 * hiding unfinished children from a parent's completion verdict; a name
 * outside these sets stays incomplete.
 */
const ABANDONED_STATE_NAMES = new Set(["canceled", "cancelled", "duplicate"]);
const COMPLETED_STATE_NAMES = new Set([
  "done",
  "complete",
  "completed",
  "finished",
  "closed",
]);

/**
 * Whether a tracker state name is the given configured name. Names compare
 * trimmed and case-insensitively everywhere a state name is matched, so the
 * child classification below and the parent-status reconciler cannot
 * disagree about one state.
 */
export function stateNameEquals(
  name: string | undefined,
  configured: string | null,
): boolean {
  return (
    configured !== null &&
    (name ?? "").trim().toLowerCase() === configured.trim().toLowerCase()
  );
}

/**
 * Which completion bucket a sub-issue's state falls in.
 *
 * `abandoned` (canceled, duplicate) is terminal but not delivered: such a
 * child will never complete, so counting it as incomplete would keep
 * `all_complete` false forever on any parent that cancelled a child.
 *
 * Category first, name second. Once the category is recognized it alone
 * decides; a state named "Canceled Backlog Items" whose category is
 * `completed` is done. Names are the fallback for a tracker answer that
 * carries no category: the consumer's own `issue_tracker.states` names
 * first, when given, so a `done` named "Shipped" is complete and an
 * `in_review` named "Closed" is not; then the common English names.
 */
export function classifyChildState(
  state: Partial<IssueState> | undefined,
  stateNames?: Readonly<StateMap>,
): "completed" | "abandoned" | "incomplete" {
  const type = (state?.type ?? "").toLowerCase();
  if (KNOWN_STATE_TYPES.has(type)) {
    if (type === "canceled" || type === "duplicate") return "abandoned";
    if (type === "completed") return "completed";
    return "incomplete";
  }
  const name = (state?.name ?? "").trim().toLowerCase();
  const configured =
    stateNames === undefined
      ? undefined
      : CANONICAL_STATES.find((s) => {
          const configured = stateNames[s];
          return configured !== null && stateNameEquals(name, configured);
        });
  if (configured === "canceled" || configured === "duplicate")
    return "abandoned";
  if (configured === "done") return "completed";
  if (configured !== undefined) return "incomplete";
  if (ABANDONED_STATE_NAMES.has(name)) return "abandoned";
  if (COMPLETED_STATE_NAMES.has(name)) return "completed";
  return "incomplete";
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

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2), {
    flags: ["verbose", "pretty"],
    values: [],
    usage: "usage: get_issue.ts <issue-key> [--verbose] [--pretty]",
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

if (import.meta.main) runEntry(main);
