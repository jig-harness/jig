// Scope: why a publication ends without a pull request. `failed` means the
// attempt's own work is of no use; `person` means only a person can go on.
import {
  formatPublicationRefusal,
  type PublicationRefusalCode,
} from "@jig/protocol/publication-preview";
import { retryAfterMs } from "../../../../plugin/shared/outbound/failure.ts";
import { parseHttpDateMs } from "../../../../plugin/shared/time.ts";

export class PublicationProblem extends Error {
  override name = "PublicationProblem";
  readonly ends: "failed" | "person";
  constructor(ends: PublicationProblem["ends"], message: string) {
    super(message);
    this.ends = ends;
  }
}

/** A refusal that only a person can resolve, keyed in `publicationRefusals`. */
export const person = (code: PublicationRefusalCode, detail?: string) =>
  new PublicationProblem("person", formatPublicationRefusal(code, detail));

/** Something outside did not answer, and nothing was changed. Ask again. */
export class Unanswered extends Error {
  override name = "Unanswered";
}

/** A request limit refused the whole operation before applying it. The
 * message names the limit, and a refusal proof keeps it as its reason.
 * `httpStatus` is the status of the answer, where the limit came as one. */
export class RateLimited extends Unanswered {
  readonly retryAfterMs: number | undefined;
  readonly httpStatus: 403 | 429 | undefined;
  constructor(message: string, retryAfterMs?: number, httpStatus?: 403 | 429) {
    super(message);
    this.retryAfterMs = retryAfterMs;
    this.httpStatus = httpStatus;
  }
}

/** Linear refused the whole operation before applying it. */
export class LinearRateLimited extends RateLimited {
  constructor(retryAfterMs?: number) {
    super("Linear rate limit", retryAfterMs, 429);
  }
}

/** Jira refused a request for a spent quota, before applying it. */
export class JiraRateLimited extends RateLimited {
  constructor(httpStatus: 403 | 429, retryAfterMs?: number) {
    super("Jira rate limit", retryAfterMs, httpStatus);
  }
}

/** Whether an issue's own tracker asks to be left alone for a while. */
export const isTrackerLimit = (
  error: unknown,
): error is LinearRateLimited | JiraRateLimited =>
  error instanceof LinearRateLimited || error instanceof JiraRateLimited;

/** GitHub refused a request for a rate limit, primary or secondary. A
 * GraphQL refusal comes in an answer of status 200, and names no status. */
export class GitHubRateLimited extends RateLimited {
  constructor(httpStatus: 403 | 429 | undefined, retryAfterMs?: number) {
    super("GitHub rate limit", retryAfterMs, httpStatus);
  }
}

/** The reasons by which a stored refusal is known again as a limit's. */
export const RATE_LIMITS: ReadonlySet<string> = new Set([
  "Linear rate limit",
  "GitHub rate limit",
  "Jira rate limit",
]);

/** How long GitHub asks to wait: its `Retry-After`, or the reset of a spent
 * limit. The reset is a time on GitHub's clock, which the answer's date shows. */
export function gitHubWaitMs(
  headers: Headers,
  now: () => number,
): number | undefined {
  const dated = parseHttpDateMs(headers.get("date") ?? "");
  const answeredAtMs = Number.isFinite(dated) ? dated : now();
  const reset = Number(headers.get("x-ratelimit-reset") ?? "");
  const wait = Math.max(
    retryAfterMs(headers, () => answeredAtMs) ?? 0,
    headers.get("x-ratelimit-remaining") === "0" && Number.isFinite(reset)
      ? reset * 1_000 - answeredAtMs
      : 0,
  );
  return wait > 0 ? wait : undefined;
}

/** GitHub's refusal of a request for a rate limit: a 429, or a 403 that names
 * the limit by its headers or its text. Any other 403 is a refusal. */
export function gitHubRateLimit(
  status: number,
  headers: Headers,
  text: string,
  now: () => number,
): GitHubRateLimited | undefined {
  if (status !== 429 && status !== 403) return undefined;
  const named =
    status === 429 ||
    headers.get("x-ratelimit-remaining") === "0" ||
    headers.has("retry-after") ||
    /rate limit/i.test(text);
  return named
    ? new GitHubRateLimited(status, gitHubWaitMs(headers, now))
    : undefined;
}

/** Why an issue keeps the state it has. Thrown before a write is sent. */
export class StateStays extends Error {
  override name = "StateStays";
}
