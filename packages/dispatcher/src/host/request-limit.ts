// Scope: GitHub reads of the host's gh that a request limit, a lost answer or
// a fault of GitHub's refused, sorted so that the reader can wait. A pickup's
// read waits within its lease (`retryLinearClaim`). A follow-up that a request
// limit keeps from starting gives its attempt back at once and names the time
// when the limit ends, so the Hub keeps that time and this host holds no slot
// while it waits.
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import { ghRunFailure } from "../../../../plugin/shared/outbound/github.ts";
import {
  gitHubRateLimit,
  gitHubWaitMs,
  JiraRateLimited,
  LinearRateLimited,
  Unanswered,
} from "../publisher/problem.ts";
import { type Grant, mayAnswerLater } from "./hub.ts";
import type { GhArgs } from "../gh-calls.ts";
import {
  AnswerUnreadable,
  ProgramFailed,
  runGh,
  ToolFailed,
} from "./process.ts";

interface Limits {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

/** `waitMs` is how long the limit lasts, when its answer says that. */
export class RequestLimited extends ProgramFailed {
  readonly waitMs: number | undefined;
  constructor(message: string, waitMs?: number) {
    super(message);
    this.waitMs = waitMs;
  }
}

/** The spend cap of the runner's account kept the launch from starting. */
export class SpendCapped extends ProgramFailed {}

/** GitHub refused a request of gh for its limits alone. */
export class GitHubLimited extends ToolFailed {
  readonly waitMs: number | undefined;
  constructor({ message, exit }: ToolFailed, waitMs: number | undefined) {
    super(message, exit);
    this.waitMs = waitMs;
  }
}

/** A read of gh that got no answer, or a fault of GitHub's own. It changed
 * nothing, and the next read may be answered. */
export class GitHubUnanswered extends ToolFailed {
  constructor({ message, exit }: ToolFailed) {
    super(message, exit);
  }
}

/** The status, the headers and the body of what `gh api --include` printed.
 * The status is 0 where it printed none. */
function answerOf(printed: string): {
  status: number;
  headers: Headers;
  body: string;
} {
  const headers = new Headers();
  const end = /\r?\n\r?\n/.exec(printed);
  if (!printed.startsWith("HTTP/") || !end)
    return { status: 0, headers, body: printed };
  const status = Number(/^HTTP\/\S+\s+(\d{3})/.exec(printed)?.[1] ?? 0);
  for (const line of printed.slice(0, end.index).split(/\r?\n/).slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0)
      headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
  }
  return { status, headers, body: printed.slice(end.index + end[0].length) };
}

const isLimit = ({ exit }: ToolFailed) =>
  /rate limit|abuse detection|HTTP 429/i.test(exit?.stderr ?? "");

/** No answer came, or GitHub answered with a fault of its own. */
const isUnanswered = ({ exit }: ToolFailed) => {
  const failure = ghRunFailure({
    code: typeof exit?.code === "number" ? exit.code : 1,
    stderr: exit?.stderr ?? "",
    // The host ends a read at its deadline with a signal, not with a code.
    timedOut: exit?.code === null,
  });
  return (
    failure?.code === "unreachable" ||
    failure?.code === "server-fault" ||
    failure?.code === "too-costly"
  );
};

/** Whether the caller's deadline ended a read, and not a stop of the work. */
const isOutOfTime = ({ aborted, reason }: AbortSignal) =>
  aborted && reason instanceof DOMException && reason.name === "TimeoutError";

/** Read a GitHub REST path with the host's gh, from the argv `gh-calls.ts`
 * built with `--include`. A refusal for a request limit says how long that
 * limit lasts; a read that got no answer, or a fault of GitHub's, says so. */
export async function readGitHub(
  gh: string,
  args: GhArgs,
  limits: Limits,
  now: () => number,
): Promise<string> {
  try {
    return answerOf(await runGh(gh, args, limits)).body;
  } catch (error) {
    const outOfTime = isOutOfTime(limits.signal);
    if (!(error instanceof ToolFailed) || (limits.signal.aborted && !outOfTime))
      throw error;
    // The answer's status and headers name a limit that gh's words may not.
    const { status, headers, body } = answerOf(error.exit?.stdout ?? "");
    if (isLimit(error) || gitHubRateLimit(status, headers, body, now))
      throw new GitHubLimited(error, gitHubWaitMs(headers, now));
    if (outOfTime || isUnanswered(error)) throw new GitHubUnanswered(error);
    throw error;
  }
}

/** Why an issue of Linear's or Jira's could not be read, as the host tells it apart. */
export const trackerReadFailure = (error: unknown): Error =>
  error instanceof ProgramFailed ||
  error instanceof LinearRateLimited ||
  error instanceof JiraRateLimited
    ? error
    : new (error instanceof Unanswered ? AnswerUnreadable : ToolFailed)(
        error instanceof Error ? error.message : String(error),
      );

/** No answer of the tracker's that says anything of what was asked. */
export const isUnread = (error: unknown): error is ToolFailed =>
  error instanceof GitHubUnanswered || error instanceof AnswerUnreadable;

/** Read, and let a refusal for a request limit end the attempt at no cost. */
export async function untilLimited<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof LinearRateLimited)
      throw new RequestLimited(error.message, error.retryAfterMs);
    if (error instanceof GitHubLimited)
      throw new RequestLimited(error.message, error.waitMs);
    throw error;
  }
}

/** Read evidence for work that has an agent. One that could not be read now
 * says nothing of whether it changed, so the finished result can wait for it. */
export async function untilReadable<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await untilLimited(read);
  } catch (error) {
    if (isUnread(error) || mayAnswerLater(error))
      throw new RequestLimited(
        (error as Error).message,
        error instanceof HubRefusal ? error.retryMs : undefined,
      );
    throw error;
  }
}

/** When the work may start again, on the Hub's clock. The grant tells how far
 * this machine's clock is from it. The Hub adds its least wait. */
export const retryAtOf = (
  { waitMs = 0 }: RequestLimited,
  { leaseExpiresAtMs, endsAtMs }: Pick<Grant, "leaseExpiresAtMs" | "endsAtMs">,
  nowMs: number,
): number => Math.ceil(nowMs + leaseExpiresAtMs - endsAtMs + waitMs);
