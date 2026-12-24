// Scope: a follow-up that a request limit keeps from starting. It gives its
// attempt back at once and names the time when the limit ends, so the Hub keeps
// that time and this host holds no slot while it waits.
import { LinearRateLimited } from "../publisher/problem.ts";
import type { HostConfig } from "./config.ts";
import type { Grant } from "./hub.ts";
import { ProgramFailed, runTool, ToolFailed } from "./process.ts";

/** The wait when the limit names none, or a shorter one: a follow-up asks
 * several times, and the time that is named may be that of one request. */
const LEAST_WAIT_MS = 60_000;

export class RequestLimited extends ProgramFailed {
  readonly waitMs: number | undefined;
  readonly resetAtMs: number | undefined;
  constructor(
    message: string,
    named: { readonly waitMs?: number; readonly resetAtMs?: number } = {},
  ) {
    super(message);
    this.waitMs = named.waitMs;
    this.resetAtMs = named.resetAtMs;
  }
}

interface Limits {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

/** What gh says when GitHub refused a request for its limits alone. */
const isGitHubLimit = (error: unknown): error is ToolFailed =>
  error instanceof ToolFailed &&
  /rate limit|abuse detection|HTTP 429/i.test(error.exit?.stderr ?? "");

const field = (value: unknown, name: string): Record<string, unknown> => {
  const found =
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)[name]
      : undefined;
  return typeof found === "object" && found !== null
    ? (found as Record<string, unknown>)
    : {};
};

/** When the limit of GitHub's REST API starts again, if it is used up. The
 * question costs nothing of it. */
async function githubReset(
  gh: string,
  limits: Limits,
): Promise<number | undefined> {
  try {
    const answer: unknown = JSON.parse(
      await runTool(gh, ["api", "--method", "GET", "rate_limit"], limits),
    );
    const { remaining, reset } = field(field(answer, "resources"), "core");
    return remaining === 0 && Number.isSafeInteger(reset)
      ? Number(reset) * 1_000
      : undefined;
  } catch (error) {
    if (error instanceof ProgramFailed || error instanceof SyntaxError)
      return undefined;
    throw error;
  }
}

/** Read, and say of a refusal for a request limit when the limit ends. */
export async function untilLimited<T>(
  { gh }: Pick<HostConfig, "gh">,
  limits: Limits,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof LinearRateLimited)
      throw new RequestLimited(
        error.message,
        error.retryAfterMs === undefined ? {} : { waitMs: error.retryAfterMs },
      );
    if (!isGitHubLimit(error)) throw error;
    const resetAtMs = await githubReset(gh, limits);
    throw new RequestLimited(
      error.message,
      resetAtMs === undefined ? {} : { resetAtMs },
    );
  }
}

/** When the work may start again, on the Hub's clock. The grant tells how far
 * this machine's clock is from it. */
export function retryAtOf(
  { waitMs = 0, resetAtMs = 0 }: RequestLimited,
  { leaseExpiresAtMs, endsAtMs }: Pick<Grant, "leaseExpiresAtMs" | "endsAtMs">,
  nowMs: number,
): number {
  const hubNowMs = nowMs + leaseExpiresAtMs - endsAtMs;
  return Math.ceil(
    Math.max(resetAtMs, hubNowMs + Math.max(waitMs, LEAST_WAIT_MS)),
  );
}
