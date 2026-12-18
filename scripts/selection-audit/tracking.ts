// Scope: the selection audit's one high-priority tracking issue. A selection
// miss opens it (labelled `area:gates`, best-effort native `Bug` type and
// `High` priority), or comments on it when it is already open, so repeated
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

export interface SelectionTrackingPort {
  listOpen(signal?: AbortSignal): Promise<TrackerIssue[]>;
  create(
    content: SelectionIssueContent,
    signal?: AbortSignal,
  ): Promise<TrackerIssue>;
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
  return { action: "created", issue: created };
}

function parseCreatedIssue(stdout: string): TrackerIssue {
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
  };
}

/**
 * GitHub implementation of `SelectionTrackingPort`. Reuses `githubTracking`
 * for listing and commenting, and creates new issues with configured labels
 * plus best-effort native issue type.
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
      const issue = parseCreatedIssue(created.stdout);
      // Best-effort: set native issue type when supported by the repository.
      if (content.type) {
        call([
          `${endpoint}/${issue.id}`,
          "--method",
          "PATCH",
          "-f",
          `type=${content.type}`,
        ]);
      }
      return issue;
    },
  };
}
