// Scope: what an offered issue says now, read from its forge with the host's
// own gh. A worker sees it only through the attempt's snapshot.
import type { AuthorTrust } from "@jig/protocol/author-trust";
import {
  DEFAULT_HOLD_LABELS,
  matchedHoldLabel,
} from "@jig/protocol/hold-labels";
import type { WorkerSnapshotFile } from "@jig/protocol/worker-files";
import { ghCall, type GhArgs } from "../gh-calls.ts";
import {
  AnswerUnreadable,
  ProgramFailed,
  runGh,
  ToolFailed,
} from "./process.ts";

/** How one issue read runs its `gh` call: plain, or with the answer's headers
 * (`--include`) for a reader of rate-limit headers. */
export interface IssueReader {
  readonly includeHeaders?: boolean;
  readonly run: (args: GhArgs) => Promise<string>;
}

/** The issue can no longer be launched on as the forge shows it now. */
export class IssueIneligible extends ProgramFailed {}

export type Issue = NonNullable<WorkerSnapshotFile["tracker"]>;

const TITLE_LIMIT = 256;
const BODY_LIMIT = 32_768;
const COMMENT_LIMIT = 8_192;
const LABEL_LIMIT = 64;
export const CUT = "\n[The rest is cut off here.]";

export const clip = (text: string, limit: number, mark = "") =>
  text.length <= limit
    ? text.toWellFormed()
    : text.slice(0, limit - mark.length).toWellFormed() + mark;

/** An issue's description as a worker's snapshot holds it. */
export const snapshotBody = (text: string) => clip(text, BODY_LIMIT, CUT);

/** A comment as a worker's snapshot holds it: its author's words alone, and
 * beside them whether some are missing. One without a text is left out. */
export function snapshotComment(
  author: string,
  written: string,
  createdAtMs: number,
  authorTrust: AuthorTrust,
): NonNullable<Issue["comments"]> {
  const body = written.trim();
  if (!body) return [];
  return [
    {
      author: clip(author, 128),
      body: clip(body, COMMENT_LIMIT),
      createdAtMs,
      authorTrust,
      ...(body.length > COMMENT_LIMIT ? { clipped: true as const } : {}),
    },
  ];
}

/** Why a GitHub pickup may not launch on the issue as GitHub shows it now. An
 * assignee is no reason: the Hub offers assigned issues too, and the host does
 * not know which account the work is for. */
function issueClaimRefusal(
  read: {
    readonly state: string;
    readonly labels: readonly string[];
  },
  holdLabels: readonly string[],
): string | undefined {
  if (read.state !== "open") return "The issue is closed";
  const hold = matchedHoldLabel(read.labels, holdLabels);
  if (hold) return `The issue has the label ${hold}`;
  return undefined;
}

/** The issue, or an error that says why no work may start on it. */
export async function readOpenIssue(
  ...asked: Parameters<typeof readOpenIssueWithLabels>
): Promise<Issue> {
  return (await readOpenIssueWithLabels(...asked)).issue;
}

/** All raw labels for runner pins, alongside the bounded worker snapshot. An
 * empty `holdLabels` asks only whether the issue is open. */
export async function readOpenIssueWithLabels(
  gh: string,
  repo: string,
  itemId: string,
  limits: Parameters<typeof readIssue>[3],
  holdLabels: readonly string[] = DEFAULT_HOLD_LABELS,
  reader?: IssueReader,
) {
  const snapshot = await readIssue(gh, repo, itemId, limits, false, reader);
  const refusal = issueClaimRefusal(
    { state: snapshot.issue.state, labels: snapshot.labels },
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
    throw new AnswerUnreadable("The forge's answer cannot be read");
  }
}

interface ForgeIssue {
  readonly number: number;
  readonly state: string;
  readonly title: string;
  readonly body: string | null;
  readonly repository_url: string;
  readonly labels: readonly (string | { readonly name?: string })[];
  readonly pull_request?: object;
  readonly comments?: number;
  readonly type?: { readonly name?: unknown } | null;
}

const isLabel = (value: unknown): value is ForgeIssue["labels"][number] =>
  typeof value === "string" ||
  (typeof value === "object" &&
    value !== null &&
    ["string", "undefined"].includes(typeof Reflect.get(value, "name")));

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
    issue.labels.every(isLabel)
  );
}

/** The issue as it is, whatever its state, with all of its labels and how many
 * comments it has. */
export async function readIssue(
  gh: string,
  repo: string,
  itemId: string,
  limits: { signal: AbortSignal; timeoutMs: number },
  mayBePull = false,
  reader: IssueReader = {
    run: (args) => runGh(gh, args, limits),
  },
): Promise<{
  readonly issue: Issue;
  readonly labels: readonly string[];
  readonly nativeType: string | null;
  readonly comments: number;
}> {
  if (!/^[1-9][0-9]{0,7}$/.test(itemId))
    throw new ProgramFailed("The offer does not name an issue by its number");
  const args = ghCall(
    reader.includeHeaders ? "followupIssueRead" : "issueRead",
    { repo, item: itemId },
  );
  const shown = parsed(await reader.run(args));
  if (!isForgeIssue(shown))
    throw new AnswerUnreadable("The forge's answer cannot be read as an issue");
  if (shown.pull_request && !mayBePull)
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
    body: snapshotBody(shown.body ?? ""),
  };
  const nativeType =
    typeof shown.type?.name === "string" ? shown.type.name : null;
  return {
    issue,
    labels,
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
  const output = await runGh(
    gh,
    ghCall("issueFieldsRead", { repo, item: itemId }),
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
