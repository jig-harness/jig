// Scope: the selection audit's one high-priority tracking issue. A selection
// miss opens it (labelled `area:gates`, best-effort native `Bug` type and
// `High` priority set through GitHub's Priority field), or comments on it when it is already open, so repeated
// misses accumulate in one place rather than opening duplicates; when two runs
// race to open it, later misses go to the oldest open one. Passing runs
// leave an open issue alone: a later unrelated commit passing does not prove
// an earlier selection gap was fixed.
//
// Only open issues created by the reconciling identity (`github-actions[bot]`)
// are listed, via the REST listing (never the lagging search index), so an
// outsider quoting the marker is never adopted.
import { isRecord } from "../../lib/record.ts";
import {
  ghProcess,
  type GhTransport,
  withDeadline,
  withinDeadline,
} from "../../modules/M10-environments-deploy/reference/external-preconditions/deadline.ts";
import {
  TRACKER_DEADLINE_MS,
  type TrackerIssue,
} from "../../modules/M10-environments-deploy/reference/external-preconditions/reconcile.ts";
import { githubTracking } from "../nightly/tracking-issue.ts";

/** The marker line identifying the selection audit's one tracking issue. */
export const SELECTION_AUDIT_MARKER =
  "<!-- jig:selection-audit-tracking-issue -->";

export const SELECTION_AUDIT_TITLE =
  "Narrowed CI selection missed a failure on main";

export const SELECTION_AUDIT_LABELS = ["area:gates"] as const;

export class SelectionTrackingError extends Error {}

export interface SelectionIssueContent {
  title: string;
  body: string;
  labels: readonly string[];
  type?: string;
  priority?: "High";
}

/**
 * A created issue, with what could not be set on it: the issue exists and the
 * miss is reported either way, so a failed type or priority update is carried
 * back rather than thrown.
 */
export interface CreatedSelectionIssue extends TrackerIssue {
  warnings?: string[];
}

export interface SelectionTrackingPort {
  listOpen(signal?: AbortSignal): Promise<TrackerIssue[]>;
  create(
    content: SelectionIssueContent,
    signal?: AbortSignal,
  ): Promise<CreatedSelectionIssue>;
  comment(id: string, body: string, signal?: AbortSignal): Promise<void>;
}

export interface SelectionTrackingInput {
  title?: string;
  hasMiss: boolean;
  report: string;
  labels?: readonly string[];
  type?: string;
  priority?: "High";
}

export interface SelectionTrackingResult {
  action: "created" | "commented" | "unchanged";
  issue?: TrackerIssue;
  /** Native type or priority updates that failed on a created issue. */
  warnings?: string[];
}

function runBounded<T>(
  deadlineMs: number,
  what: string,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  return withDeadline(
    deadlineMs,
    `selection-audit tracker ${what}`,
    work,
    (message) => new SelectionTrackingError(message),
  );
}

/**
 * The open issue carrying the marker with the lowest number. Main-branch gates
 * runs and the nightly report reconcile in separate concurrency groups, so two
 * first misses can each list no issue and each open one; every later audit
 * then reports on the oldest, and a person closes the newer duplicate.
 */
function oldestTrackingIssue(
  listed: readonly TrackerIssue[],
): TrackerIssue | undefined {
  const matching = listed.filter((item) =>
    item.body.split(/\r?\n/).includes(SELECTION_AUDIT_MARKER),
  );
  return matching.toSorted((a, b) => Number(a.id) - Number(b.id))[0];
}

/**
 * Open or update the selection-audit tracking issue when a miss occurred.
 * When `hasMiss` is false, makes no tracker calls and returns `unchanged`.
 */
export async function reconcileSelectionMissIssue(
  port: SelectionTrackingPort,
  input: SelectionTrackingInput,
  deadlineMs = TRACKER_DEADLINE_MS,
): Promise<SelectionTrackingResult> {
  if (!input.hasMiss) return { action: "unchanged" };
  const listed = await runBounded(deadlineMs, "listing", (signal) =>
    port.listOpen(signal),
  );
  const existing = oldestTrackingIssue(listed);
  if (existing) {
    await runBounded(deadlineMs, "comment", (signal) =>
      port.comment(existing.id, input.report, signal),
    );
    return { action: "commented", issue: existing };
  }
  const created = await runBounded(deadlineMs, "create", (signal) =>
    port.create(
      {
        title: input.title ?? SELECTION_AUDIT_TITLE,
        body: `${SELECTION_AUDIT_MARKER}\n\n${input.report}`,
        labels: input.labels ?? SELECTION_AUDIT_LABELS,
        type: input.type ?? "Bug",
        priority: input.priority ?? "High",
      },
      signal,
    ),
  );
  const { warnings, ...issue } = created;
  return {
    action: "created",
    issue,
    ...(warnings?.length ? { warnings } : {}),
  };
}

function parseCreatedIssue(stdout: string): TrackerIssue & { nodeId?: string } {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    throw new SelectionTrackingError(
      "GitHub issue create response is not valid JSON",
    );
  }
  if (!isRecord(value))
    throw new SelectionTrackingError("GitHub returned a malformed issue");
  const num = value.number;
  const title = value.title;
  if (
    !Number.isSafeInteger(num) ||
    Number(num) <= 0 ||
    typeof title !== "string"
  )
    throw new SelectionTrackingError("GitHub returned a malformed issue");
  return {
    id: String(num),
    title,
    body: typeof value.body === "string" ? value.body : "",
    ...(typeof value.node_id === "string" ? { nodeId: value.node_id } : {}),
  };
}

/** GitHub's name for the native field the selection audit sets its priority in. */
export const PRIORITY_FIELD = "Priority";

const SET_PRIORITY = `mutation SelectionAuditPriority($id: ID!, $field: String!, $value: String!) {
  updateIssue(input: {id: $id, issueFieldUpdates: [{fieldName: $field, operation: SET, value: $value}]}) { issue { id } }
}`;

type Call = (args: string[]) => ReturnType<GhTransport>;

/** What went wrong setting the native issue type, as warnings. */
function setType(
  call: Call,
  endpoint: string,
  id: string,
  type: string | undefined,
): string[] {
  if (!type) return [];
  const typed = call([
    `${endpoint}/${id}`,
    "--method",
    "PATCH",
    "-f",
    `type=${type}`,
  ]);
  return typed.ok
    ? []
    : [
        `setting the issue type to ${type} failed: ${typed.stderr.trim() || "no detail"}`,
      ];
}

/** What went wrong setting the native Priority field, as warnings. */
function setPriority(
  call: Call,
  nodeId: string | undefined,
  priority: string | undefined,
): string[] {
  if (!priority) return [];
  if (!nodeId)
    return ["setting the priority failed: the created issue has no node id"];
  const set = call([
    "graphql",
    "-f",
    `query=${SET_PRIORITY}`,
    "-f",
    `id=${nodeId}`,
    "-f",
    `field=${PRIORITY_FIELD}`,
    "-f",
    `value=${priority}`,
  ]);
  // GraphQL answers a rejected mutation with an `errors` body and a success status.
  return set.ok && !/"errors"\s*:/.test(set.stdout)
    ? []
    : [
        `setting the ${PRIORITY_FIELD} field to ${priority} failed: ${set.stderr.trim() || set.stdout.trim() || "no detail"}`,
      ];
}

/**
 * GitHub implementation of `SelectionTrackingPort`. Reuses `githubTracking`
 * for listing and commenting, and creates new issues with configured labels,
 * then sets the native issue type and the native Priority field. The issue
 * exists once created, so a failed update is returned as a warning.
 */
export function githubSelectionTracking(
  repository: string,
  creator: string,
  api: GhTransport = ghProcess(),
): SelectionTrackingPort {
  const shared = githubTracking(repository, creator, api);
  const endpoint = `repos/${repository}/issues`;
  return {
    listOpen: (signal) => shared.listOpen(signal),
    comment: (id, body, signal) => shared.comment(id, body, signal),
    async create(content, signal) {
      const call = withinDeadline(
        api,
        signal,
        (message) => new SelectionTrackingError(message),
      );
      const labelArgs = content.labels.flatMap((label) => [
        "-f",
        `labels[]=${label}`,
      ]);
      const created = call([
        endpoint,
        "--method",
        "POST",
        "-f",
        `title=${content.title}`,
        "-f",
        `body=${content.body}`,
        ...labelArgs,
      ]);
      if (!created.ok)
        throw new SelectionTrackingError(
          `GitHub issue create failed: ${created.stderr}`,
        );
      const { nodeId, ...issue } = parseCreatedIssue(created.stdout);
      const warnings = [
        ...setType(call, endpoint, issue.id, content.type),
        ...setPriority(call, nodeId, content.priority),
      ];
      return { ...issue, ...(warnings.length ? { warnings } : {}) };
    },
  };
}
