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
import { swallow } from "../../plugin/shared/errors.ts";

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
 * back rather than thrown. `nodeId` is the issue's GraphQL id, for
 * `setFields`.
 */
export interface CreatedSelectionIssue extends TrackerIssue {
  nodeId?: string;
  warnings?: string[];
}

export interface SelectionTrackingPort {
  listOpen(signal?: AbortSignal): Promise<TrackerIssue[]>;
  create(
    content: SelectionIssueContent,
    signal?: AbortSignal,
  ): Promise<CreatedSelectionIssue>;
  comment(id: string, body: string, signal?: AbortSignal): Promise<void>;
  /**
   * Set the native fields (type, priority) of a created issue, as its own
   * bounded step after the create: the issue exists whatever this does, so
   * what it could not set comes back as warnings.
   */
  setFields?(
    issue: CreatedSelectionIssue,
    content: SelectionIssueContent,
    signal?: AbortSignal,
  ): Promise<string[]>;
  /**
   * Set the native fields an already open issue lacks, as its own bounded
   * step: a create interrupted between the issue and its fields leaves one
   * that only ever gets comments. A field someone has set, to any value, is
   * theirs and stays; what could not be read or set comes back as warnings.
   */
  repairFields?(
    issue: TrackerIssue,
    content: SelectionIssueContent,
    signal?: AbortSignal,
  ): Promise<string[]>;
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
  /** Native type or priority updates that failed on the tracking issue. */
  warnings?: string[];
}

/** What the native field updates of a created issue may take, apart from the create. */
const FIELD_UPDATE_DEADLINE_MS = 30_000;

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
  const content: SelectionIssueContent = {
    title: input.title ?? SELECTION_AUDIT_TITLE,
    body: `${SELECTION_AUDIT_MARKER}\n\n${input.report}`,
    labels: input.labels ?? SELECTION_AUDIT_LABELS,
    type: input.type ?? "Bug",
    priority: input.priority ?? "High",
  };
  const listed = await runBounded(deadlineMs, "listing", (signal) =>
    port.listOpen(signal),
  );
  const existing = oldestTrackingIssue(listed);
  if (existing) {
    await runBounded(deadlineMs, "comment", (signal) =>
      port.comment(existing.id, input.report, signal),
    );
    const warnings = await fieldStep(port, "repairFields", existing, content);
    return {
      action: "commented",
      issue: existing,
      ...(warnings.length ? { warnings } : {}),
    };
  }
  const created = await runBounded(deadlineMs, "create", (signal) =>
    port.create(content, signal),
  );
  const { warnings: createWarnings = [], nodeId, ...issue } = created;
  const warnings = [
    ...createWarnings,
    ...(await fieldStep(
      port,
      "setFields",
      { ...issue, ...(nodeId ? { nodeId } : {}) },
      content,
    )),
  ];
  return {
    action: "created",
    issue,
    ...(warnings.length ? { warnings } : {}),
  };
}

/** One field step of the tracking issue, each failure (a spent budget too) a warning. */
async function fieldStep(
  port: SelectionTrackingPort,
  step: "setFields" | "repairFields",
  issue: CreatedSelectionIssue,
  content: SelectionIssueContent,
): Promise<string[]> {
  const work = port[step];
  if (!work) return [];
  try {
    return await runBounded(
      FIELD_UPDATE_DEADLINE_MS,
      "field update",
      (signal) => work.call(port, issue, content, signal),
    );
  } catch (error) {
    return [
      `setting the native fields failed: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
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
  const failure = set.ok
    ? priorityResponseProblem(set.stdout, nodeId)
    : set.stderr.trim() || set.stdout.trim() || "no detail";
  return failure
    ? [`setting the ${PRIORITY_FIELD} field to ${priority} failed: ${failure}`]
    : [];
}

/**
 * Why a mutation answer does not show the priority set on the requested issue,
 * if it does not: GraphQL answers a rejected mutation with an `errors` body and
 * a success status, and a success status with an empty or foreign body proves
 * nothing.
 */
function priorityResponseProblem(
  stdout: string,
  nodeId: string,
): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return "the response was not JSON";
  }
  if (!isRecord(value)) return "the response was not an object";
  if (Array.isArray(value.errors) && value.errors.length) return stdout.trim();
  return updatedIssueId(value) === nodeId
    ? undefined
    : "the response did not name the updated issue";
}

/** The id `data.updateIssue.issue.id` holds in a mutation answer, if it holds one. */
function updatedIssueId(answer: Record<string, unknown>): unknown {
  let at: unknown = answer;
  for (const key of ["data", "updateIssue", "issue", "id"])
    at = isRecord(at) ? at[key] : undefined;
  return at;
}

const READ_PRIORITY = `query SelectionAuditFields($id: ID!, $first: Int!) {
  node(id: $id) { ... on Issue { issueFieldValues(first: $first) {
    pageInfo { hasNextPage }
    nodes { __typename ... on IssueFieldSingleSelectValue { field { ... on IssueFieldSingleSelect { name } } } }
  } } }
}`;

/** How many field values one read asks for; a longer list is not read as lacking a field. */
const FIELD_VALUES_READ = 100;

/** What an open tracking issue already has set natively, or why that could not be read. */
type FieldState =
  | {
      typed: boolean;
      nodeId: string;
      /** `unknown` carries why the Priority field could not be read. */
      priority: "set" | "unset" | { problem: string };
    }
  | { problem: string };

function readFieldState(call: Call, issuePath: string): FieldState {
  const got = call([issuePath]);
  const issue = got.ok ? parseJson(got.stdout) : undefined;
  // An omitted or malformed `type` is not proof the issue has none: only an
  // explicit null is read as untyped.
  if (
    !isRecord(issue) ||
    typeof issue.node_id !== "string" ||
    !(issue.type === null || isRecord(issue.type))
  )
    return {
      problem: `reading the issue's native fields failed: ${got.ok ? "unreadable response" : got.stderr.trim() || "no detail"}`,
    };
  const read = call([
    "graphql",
    "-f",
    `query=${READ_PRIORITY}`,
    "-f",
    `id=${issue.node_id}`,
    "-F",
    `first=${FIELD_VALUES_READ}`,
  ]);
  const priority = read.ok ? priorityState(read.stdout) : undefined;
  return {
    typed: isRecord(issue.type),
    nodeId: issue.node_id,
    priority: priority ?? {
      problem: `reading the issue's ${PRIORITY_FIELD} field failed: ${read.ok ? "unreadable, partial or too long a response" : read.stderr.trim() || "no detail"}`,
    },
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    swallow(error, "selection-audit: malformed JSON from GitHub API");
    return undefined;
  }
}

/** A field-values answer's `issueFieldValues`, or undefined when it is unreadable or partial. */
function issueFieldValues(stdout: string): unknown {
  const answer = parseJson(stdout);
  if (!isRecord(answer)) return undefined;
  if (Array.isArray(answer.errors) && answer.errors.length) return undefined;
  let values: unknown = answer;
  for (const key of ["data", "node", "issueFieldValues"])
    values = isRecord(values) ? values[key] : undefined;
  return values;
}

/** A returned value's single-select field name, null for another type, undefined when unreadable. */
function valueFieldName(node: unknown): string | null | undefined {
  if (!isRecord(node) || typeof node.__typename !== "string") return undefined;
  if (node.__typename !== "IssueFieldSingleSelectValue") return null;
  const field = node.field;
  return isRecord(field) && typeof field.name === "string"
    ? field.name
    : undefined;
}

/** Whether a field-values answer holds a Priority value; unreadable, or too long to be sure, is neither. */
function priorityState(stdout: string): "set" | "unset" | undefined {
  const values = issueFieldValues(stdout);
  if (!isRecord(values) || !Array.isArray(values.nodes)) return undefined;
  let priority = false;
  for (const node of values.nodes) {
    const name = valueFieldName(node);
    if (name === undefined) return undefined;
    if (name === PRIORITY_FIELD) priority = true;
  }
  if (priority) return "set";
  const pageInfo = values.pageInfo;
  return isRecord(pageInfo) && pageInfo.hasNextPage === false
    ? "unset"
    : undefined;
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
      return parseCreatedIssue(created.stdout);
    },
    async repairFields(issue, content, signal) {
      const call = withinDeadline(
        api,
        signal,
        (message) => new SelectionTrackingError(message),
      );
      const state = readFieldState(call, `${endpoint}/${issue.id}`);
      if ("problem" in state) return [state.problem];
      return [
        ...(state.typed ? [] : setType(call, endpoint, issue.id, content.type)),
        ...(state.priority === "unset"
          ? setPriority(call, state.nodeId, content.priority)
          : typeof state.priority === "object"
            ? [state.priority.problem]
            : []),
      ];
    },
    async setFields(issue, content, signal) {
      const call = withinDeadline(
        api,
        signal,
        (message) => new SelectionTrackingError(message),
      );
      return [
        ...setType(call, endpoint, issue.id, content.type),
        ...setPriority(call, issue.nodeId, content.priority),
      ];
    },
  };
}
