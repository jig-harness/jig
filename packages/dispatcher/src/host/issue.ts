// Scope: what an offered issue says now, read from its forge with the host's
// own gh. A worker sees it only through the attempt's snapshot.
import type { WorkerSnapshotFile } from "@jig/protocol/worker-files";
import { ProgramFailed, runTool } from "./process.ts";

export type Issue = NonNullable<WorkerSnapshotFile["tracker"]>;

const TITLE_LIMIT = 256;
const BODY_LIMIT = 32_768;
const LABEL_LIMIT = 64;
export const CUT = "\n[The rest is cut off here.]";

export const clip = (text: string, limit: number, mark = "") =>
  text.length <= limit
    ? text.toWellFormed()
    : text.slice(0, limit - mark.length).toWellFormed() + mark;

interface ForgeIssue {
  readonly number: number;
  readonly state: string;
  readonly title: string;
  readonly body: string | null;
  readonly repository_url: string;
  readonly labels: readonly (string | { readonly name?: string })[];
  readonly pull_request?: object;
}

function isForgeIssue(value: unknown): value is ForgeIssue {
  if (typeof value !== "object" || value === null) return false;
  const issue = value as Record<string, unknown>;
  return (
    typeof issue.number === "number" &&
    typeof issue.state === "string" &&
    typeof issue.title === "string" &&
    (issue.body === null || typeof issue.body === "string") &&
    typeof issue.repository_url === "string" &&
    Array.isArray(issue.labels)
  );
}

/** The issue as it is, or an error that says why no work may start on it. */
export async function readIssue(
  gh: string,
  repo: string,
  itemId: string,
  limits: { signal: AbortSignal; timeoutMs: number },
): Promise<Issue> {
  if (!/^[1-9][0-9]{0,7}$/.test(itemId))
    throw new ProgramFailed("The offer does not name an issue by its number");
  const printed = await runTool(
    gh,
    ["api", "--method", "GET", `repos/${repo}/issues/${itemId}`],
    limits,
  );
  const issue: unknown = JSON.parse(printed);
  if (!isForgeIssue(issue) || issue.pull_request)
    throw new ProgramFailed("The forge did not answer with an issue");
  // A forge answers for a moved issue from its new repository.
  if (
    issue.number !== Number(itemId) ||
    !issue.repository_url.toLowerCase().endsWith(`/repos/${repo}`)
  )
    throw new ProgramFailed("The issue is in another repository now");
  if (issue.state !== "open") throw new ProgramFailed("The issue is closed");
  const labels = issue.labels
    .map((label) => (typeof label === "string" ? label : label.name))
    .filter((name) => name !== undefined && name !== "");
  return {
    sourceInstanceId: repo.slice(0, 128),
    itemId,
    state: issue.state,
    labels: labels
      .map((name) => clip(name as string, LABEL_LIMIT))
      .sort((one, other) => (one < other ? -1 : 1))
      .slice(0, 64),
    title: clip(issue.title, TITLE_LIMIT) || "(no title)",
    body: clip(issue.body ?? "", BODY_LIMIT, CUT),
  };
}
