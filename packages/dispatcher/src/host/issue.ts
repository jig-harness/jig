// Scope: what an offered issue says now, read from its forge with the host's
// own gh. A worker sees it only through the attempt's snapshot.
import {
  DEFAULT_HOLD_LABELS,
  matchedHoldLabel,
} from "@jig/protocol/hold-labels";
import type { WorkerSnapshotFile } from "@jig/protocol/worker-files";
import { ProgramFailed, runTool, ToolFailed } from "./process.ts";

/** The issue can no longer be launched on as the forge shows it now. */
export class IssueIneligible extends ProgramFailed {}

export type Issue = NonNullable<WorkerSnapshotFile["tracker"]>;

const TITLE_LIMIT = 256;
const BODY_LIMIT = 32_768;
const LABEL_LIMIT = 64;
export const CUT = "\n[The rest is cut off here.]";

export const clip = (text: string, limit: number, mark = "") =>
  text.length <= limit
    ? text.toWellFormed()
    : text.slice(0, limit - mark.length).toWellFormed() + mark;

/** Why a GitHub pickup may not launch on the issue as GitHub shows it now. */
function issueClaimRefusal(
  read: {
    readonly state: string;
    readonly labels: readonly string[];
    readonly assignees: readonly string[];
  },
  holdLabels: readonly string[] = DEFAULT_HOLD_LABELS,
): string | undefined {
  if (read.state !== "open") return "The issue is closed";
  const hold = matchedHoldLabel(read.labels, holdLabels);
  if (hold) return `The issue has the label ${hold}`;
  if (read.assignees.length > 0) return "The issue is assigned to someone else";
  return undefined;
}

/** The issue, or an error that says why no work may start on it. */
export async function readOpenIssue(
  ...asked: Parameters<typeof readOpenIssueWithLabels>
): Promise<Issue> {
  return (await readOpenIssueWithLabels(...asked)).issue;
}

/** All raw labels for runner pins, alongside the bounded worker snapshot. */
export async function readOpenIssueWithLabels(
  gh: string,
  repo: string,
  itemId: string,
  limits: Parameters<typeof readIssue>[3],
  holdLabels: readonly string[] = DEFAULT_HOLD_LABELS,
) {
  const snapshot = await readIssue(gh, repo, itemId, limits);
  if (!snapshot.assigneesKnown)
    throw new ToolFailed("The forge's answer omitted assignees");
  const refusal = issueClaimRefusal(
    {
      state: snapshot.issue.state,
      labels: snapshot.labels,
      assignees: snapshot.assignees,
    },
    holdLabels,
  );
  if (refusal) throw new IssueIneligible(refusal);
  return snapshot;
}

/** What the tool printed. An answer that was cut off is no answer. */
function parsed(printed: string): unknown {
  try {
    return JSON.parse(printed);
  } catch {
    throw new ToolFailed("The forge's answer cannot be read");
  }
}

type ForgeAssignee = string | { readonly login: string };

interface ForgeIssue {
  readonly number: number;
  readonly state: string;
  readonly title: string;
  readonly body: string | null;
  readonly repository_url: string;
  readonly labels: readonly (string | { readonly name?: string })[];
  readonly assignee?: ForgeAssignee | null;
  readonly assignees?: readonly ForgeAssignee[];
  readonly pull_request?: object;
  readonly comments?: number;
  readonly type?: { readonly name?: unknown } | null;
}

const isLabel = (value: unknown): value is ForgeIssue["labels"][number] =>
  typeof value === "string" ||
  (typeof value === "object" &&
    value !== null &&
    ["string", "undefined"].includes(typeof Reflect.get(value, "name")));

const isAssignee = (value: unknown): value is ForgeAssignee =>
  (typeof value === "string" && value.trim() !== "") ||
  (typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof Reflect.get(value, "login") === "string" &&
    String(Reflect.get(value, "login")).trim() !== "");

const hasValidAssignees = ({
  assignee,
  assignees,
}: Record<string, unknown>): boolean =>
  (assignee === undefined || assignee === null || isAssignee(assignee)) &&
  (assignees === undefined ||
    (Array.isArray(assignees) && assignees.every(isAssignee)));

function isForgeIssue(value: unknown): value is ForgeIssue {
  if (typeof value !== "object" || value === null) return false;
  const issue = value as Record<string, unknown>;
  return (
    typeof issue.number === "number" &&
    typeof issue.state === "string" &&
    typeof issue.title === "string" &&
    (issue.body === null || typeof issue.body === "string") &&
    typeof issue.repository_url === "string" &&
    Array.isArray(issue.labels) &&
    issue.labels.every(isLabel) &&
    hasValidAssignees(issue)
  );
}

/** The issue as it is, whatever its state, with all of its labels and how many
 * comments it has. */
export async function readIssue(
  gh: string,
  repo: string,
  itemId: string,
  limits: { signal: AbortSignal; timeoutMs: number },
): Promise<{
  readonly issue: Issue;
  readonly labels: readonly string[];
  readonly assignees: readonly string[];
  readonly assigneesKnown: boolean;
  readonly nativeType: string | null;
  readonly comments: number;
}> {
  if (!/^[1-9][0-9]{0,7}$/.test(itemId))
    throw new ProgramFailed("The offer does not name an issue by its number");
  const printed = await runTool(
    gh,
    ["api", "--method", "GET", `repos/${repo}/issues/${itemId}`],
    limits,
  );
  const shown = parsed(printed);
  if (!isForgeIssue(shown))
    throw new ToolFailed("The forge's answer cannot be read as an issue");
  if (shown.pull_request)
    throw new ProgramFailed("The forge did not answer with an issue");
  // A forge answers for a moved issue from its new repository.
  if (
    shown.number !== Number(itemId) ||
    !shown.repository_url.toLowerCase().endsWith(`/repos/${repo}`)
  )
    throw new ProgramFailed("The issue is in another repository now");
  const labels = shown.labels
    .map((label) => (typeof label === "string" ? label : label.name))
    .filter((name) => name !== undefined)
    .filter((name) => name !== "");
  const issue = {
    sourceInstanceId: repo.slice(0, 128),
    itemId,
    state: shown.state,
    labels: labels
      .map((name) => clip(name, LABEL_LIMIT))
      .sort((one, other) => (one < other ? -1 : 1))
      .slice(0, 64),
    title: clip(shown.title, TITLE_LIMIT) || "(no title)",
    body: clip(shown.body ?? "", BODY_LIMIT, CUT),
  };
  const assignees = [
    ...new Set(
      [
        ...(shown.assignees ?? []),
        ...(shown.assignee ? [shown.assignee] : []),
      ].map((user) => (typeof user === "string" ? user : user.login).trim()),
    ),
  ];
  const nativeType =
    typeof shown.type?.name === "string" ? shown.type.name : null;
  return {
    issue,
    labels,
    assignees,
    assigneesKnown: shown.assignees !== undefined,
    nativeType,
    comments: Number(shown.comments ?? 0),
  };
}

/** Raw organization-field names and option values for the same issue. */
export async function readIssueFields(
  gh: string,
  repo: string,
  itemId: string,
  limits: Parameters<typeof readIssue>[3],
): Promise<Readonly<Record<string, string>>> {
  const output = await runTool(
    gh,
    [
      "api",
      "--method",
      "GET",
      `repos/${repo}/issues/${itemId}/issue-field-values?per_page=100`,
    ],
    limits,
  );
  const fields = parsed(output);
  if (!Array.isArray(fields))
    throw new ToolFailed("The forge's issue fields cannot be read");
  return Object.fromEntries(
    fields.flatMap((field: unknown) => {
      if (
        !field ||
        typeof field !== "object" ||
        !("issue_field_name" in field) ||
        typeof field.issue_field_name !== "string"
      )
        return [];
      const option =
        "single_select_option" in field
          ? field.single_select_option
          : undefined;
      return option &&
        typeof option === "object" &&
        "name" in option &&
        typeof option.name === "string"
        ? [[field.issue_field_name, option.name]]
        : [];
    }),
  );
}
