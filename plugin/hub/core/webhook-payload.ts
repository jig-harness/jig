/**
 * What webhook intake reads from a verified delivery's payload: where a
 * GitHub delivery belongs, and which Linear issue and team a Linear
 * delivery is about. Read only after the signature verified.
 */
import { attempt } from "../../shared/outcome.ts";
import {
  DIRECTORY_PARTITION,
  parsePartition,
  repositoryPartition,
} from "./partitions.ts";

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
  const partition = repositoryPartition(name);
  return parsePartition(partition).ok ? partition : DIRECTORY_PARTITION;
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
    return { issue: text(data?.id), team: teamOf(data) };
  const issue = record(data?.issue);
  return {
    issue: text(data?.issueId) ?? text(issue?.id),
    team: teamOf(issue),
  };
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
