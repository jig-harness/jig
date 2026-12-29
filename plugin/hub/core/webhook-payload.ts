/**
 * What webhook intake reads from a verified delivery's payload: where a
 * GitHub delivery belongs, and which Linear issue and team a Linear
 * delivery is about. Read only after the signature verified.
 */
import { attempt } from "../../shared/outcome.ts";
import { parseMs } from "../../shared/time.ts";
import {
  DIRECTORY_PARTITION,
  parsePartition,
  repositoryPartition,
} from "./partitions.ts";
import type { GitHubReadHint } from "./webhook-operations.ts";
import { linearIssueId } from "./world-facts.ts";

/** A parsed JSON object's fields. */
export type Payload = Readonly<Record<string, unknown>>;

function record(value: unknown): Payload | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Payload)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** The body as a JSON object; null when it is not one. */
export function parsePayload(body: string): Payload | null {
  const parsed = attempt("malformed", "the body is not JSON", (): unknown =>
    JSON.parse(body),
  );
  return parsed.ok ? record(parsed.value) : null;
}

/**
 * The partition a GitHub delivery belongs to: its repository's, when it
 * names one the partitions take; else the directory's (an App's own
 * events, an organization's).
 */
export function githubPartition(payload: Payload): string {
  const name = text(record(payload.repository)?.full_name);
  if (name === null) return DIRECTORY_PARTITION;
  const partition = repositoryPartition(name.toLowerCase());
  return parsePartition(partition).ok ? partition : DIRECTORY_PARTITION;
}

/** Only this many pull numbers are needed to bound a GitHub delivery's routing hint. */
const MOST_HINT_PULLS = 50;

/** GitHub's positive pull request number, when present. */
function pullNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

/** A delivery's pull requests or head, without retaining its body. */
export function githubReadHint(
  payload: Payload,
  event: string,
): GitHubReadHint {
  const check = record(payload.check_run) ?? record(payload.check_suite);
  const head = text(check?.head_sha ?? payload.sha);
  const number = pullNumber(directPullNumber(payload, event));
  return {
    pulls:
      number === null
        ? checkPullNumbers(check?.pull_requests, record(payload.repository)?.id)
        : [number],
    head: head !== null && /^[a-f0-9]{40,64}$/i.test(head) ? head : null,
  };
}

function directPullNumber(payload: Payload, event: string): unknown {
  const pull = record(payload.pull_request);
  if (pull?.number != null) return pull.number;
  if (event === "pull_request" && payload.number != null) return payload.number;
  const issue = record(payload.issue);
  return record(issue?.pull_request) === null ? undefined : issue?.number;
}

function checkPullNumbers(listed: unknown, repositoryId: unknown): number[] {
  const pulls = new Set<number>();
  if (!Array.isArray(listed)) return [];
  for (const value of listed) {
    const request = record(value);
    const baseRepository = record(record(request?.base)?.repo);
    if (repositoryId !== undefined && baseRepository?.id !== repositoryId)
      continue;
    const candidate = pullNumber(request?.number);
    if (candidate !== null) pulls.add(candidate);
    if (pulls.size > MOST_HINT_PULLS) return [];
  }
  return [...pulls];
}

/** A source timestamp safe for ordering issue placements. */
export function linearPlacementVersion(payload: Payload): number | undefined {
  if (payload.type !== "Issue") return undefined;
  const data = record(payload.data);
  const version =
    payload.action === "remove"
      ? text(payload.createdAt)
      : text(data?.updatedAt ?? data?.createdAt);
  const at = version === null ? Number.NaN : parseMs(version);
  if (Number.isSafeInteger(at)) return at;
  return payload.action === "remove"
    ? (linearTimestamp(payload) ?? undefined)
    : undefined;
}

/** The issue a Linear delivery is about, by its own id, and its team's key when the payload says it. */
export interface LinearSubject {
  readonly issue: string | null;
  readonly team: string | null;
}

/** The team key an identifier such as `ENG-123` starts with. */
function teamOfIdentifier(identifier: unknown): string | null {
  const match = /^([A-Za-z0-9]+)-\d+$/.exec(text(identifier) ?? "");
  return match === null ? null : (match[1] as string).toUpperCase();
}

/** An issue object's team key: its team's, else its identifier's prefix. */
function teamOf(issue: Payload | null): string | null {
  const key = text(record(issue?.team)?.key);
  return key === null ? teamOfIdentifier(issue?.identifier) : key.toUpperCase();
}

/**
 * The issue a Linear delivery is about: an `Issue` delivery's own data,
 * or another delivery's (a comment's, a reaction's) `issueId` or `issue`.
 * A delivery about no issue (a project's, a cycle's) has none.
 */
export function linearSubject(payload: Payload): LinearSubject {
  const data = record(payload.data);
  if (payload.type === "Issue")
    return { issue: webhookIssueId(data?.id), team: teamOf(data) };
  const issue = record(data?.issue);
  return {
    issue: webhookIssueId(data?.issueId) ?? webhookIssueId(issue?.id),
    team: teamOf(issue),
  };
}

function webhookIssueId(value: unknown): string | null {
  return linearIssueId(value) ?? text(value);
}

/** The delivery's own time, epoch milliseconds, as Linear writes it in `webhookTimestamp`. */
export function linearTimestamp(payload: Payload): number | null {
  const at = payload.webhookTimestamp;
  return typeof at === "number" && Number.isFinite(at) ? at : null;
}

/** What a Linear delivery's event is called: its payload's `type`. */
export function linearEvent(payload: Payload): string {
  return text(payload.type) ?? "unknown";
}
