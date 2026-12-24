// Scope: a follow-up that a request limit keeps from starting. It gives its
// attempt back at once and names the time when the limit ends, so the Hub keeps
// that time and this host holds no slot while it waits.
import { retryAfterMs } from "../../../../plugin/shared/outbound/failure.ts";
import { parseHttpDateMs } from "../../../../plugin/shared/time.ts";
import { LinearRateLimited } from "../publisher/problem.ts";
import type { Grant } from "./hub.ts";
import type { GhArgs } from "../gh-calls.ts";
import { ProgramFailed, runGh, ToolFailed } from "./process.ts";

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
class GitHubLimited extends ToolFailed {
  readonly waitMs: number | undefined;
  constructor({ message, exit }: ToolFailed, waitMs: number | undefined) {
    super(message, exit);
    this.waitMs = waitMs;
  }
}

/** The headers and the body of what `gh api --include` printed. */
function answerOf(printed: string): { headers: Headers; body: string } {
  const headers = new Headers();
  const end = /\r?\n\r?\n/.exec(printed);
  if (!printed.startsWith("HTTP/") || !end) return { headers, body: printed };
  for (const line of printed.slice(0, end.index).split(/\r?\n/).slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0)
      headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
  }
  return { headers, body: printed.slice(end.index + end[0].length) };
}

/** How long GitHub asks to wait. Its reset is a time on its own clock, which
 * the answer's date shows. */
function waitIn(headers: Headers, now: () => number): number | undefined {
  const dated = parseHttpDateMs(headers.get("date") ?? "");
  const answeredAtMs = Number.isFinite(dated) ? dated : now();
  const reset = Number(headers.get("x-ratelimit-reset") ?? "");
  const waits = [
    retryAfterMs(headers, () => answeredAtMs) ?? 0,
    headers.get("x-ratelimit-remaining") === "0" && Number.isFinite(reset)
      ? reset * 1_000 - answeredAtMs
      : 0,
  ];
  const wait = Math.max(...waits);
  return wait > 0 ? wait : undefined;
}

const isLimit = ({ exit }: ToolFailed) =>
  /rate limit|abuse detection|HTTP 429/i.test(exit?.stderr ?? "");

/** Read a GitHub REST path with the host's gh, from the argv `gh-calls.ts`
 * built with `--include`. A refusal for a request limit says how long that
 * limit lasts. */
export async function readGitHub(
  gh: string,
  args: GhArgs,
  limits: Limits,
  now: () => number,
): Promise<string> {
  try {
    return answerOf(await runGh(gh, args, limits)).body;
  } catch (error) {
    if (!(error instanceof ToolFailed) || !isLimit(error)) throw error;
    const { headers } = answerOf(error.exit?.stdout ?? "");
    throw new GitHubLimited(error, waitIn(headers, now));
  }
}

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

/** When the work may start again, on the Hub's clock. The grant tells how far
 * this machine's clock is from it. The Hub adds its least wait. */
export const retryAtOf = (
  { waitMs = 0 }: RequestLimited,
  { leaseExpiresAtMs, endsAtMs }: Pick<Grant, "leaseExpiresAtMs" | "endsAtMs">,
  nowMs: number,
): number => Math.ceil(nowMs + leaseExpiresAtMs - endsAtMs + waitMs);
