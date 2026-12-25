// Scope: `renew-tokens` for a Jira sign-in. Every use replaces the refresh
// token, and Atlassian answers the old one again for ten minutes. So an attempt
// is noted before it is sent, the new refresh token is on disk before anything
// else happens, and a run that was cut short is repeated within that time.
import { tokenDigestOf } from "@jig/protocol/token-file";
import { reasonOf, RenewalProblem, takeTurn } from "./credential-files.ts";
import {
  ConsentEnded,
  LostAnswer,
  OnlyRefreshToken,
  REQUEST_MS,
  requestTokens,
} from "./jira-atlassian.ts";
import {
  assertOnlyWriter,
  type JiraSignInConfig,
  keep,
  readAccessToken,
  readClientSecret,
  readSignIn,
  recordSignInStatus,
  type SignIn,
  signInFile,
  type Tokens,
  writeSignIn,
} from "./jira-sign-in.ts";

/** Longer than another renewal can take: two deadlines and its writes. */
export const JIRA_TURN_MS = 2 * REQUEST_MS + 15_000;
/** The timer runs every minute. After ten, two of three runs send nothing. A
 * slower pace could repeat a lost answer too late. */
const EVERY_RUN_MS = 10 * 60_000;
const SLOW_MS = 170_000;

const msOf = (instant: string) =>
  Temporal.Instant.from(instant).epochMilliseconds;

type Due = "no" | "later" | "now";

/** Whether to ask, from what is on disk. */
function dueOf(config: JiraSignInConfig, held: SignIn, nowMs: number): Due {
  const { attempt } = held;
  if (attempt) {
    const pausedMs = nowMs - msOf(attempt.lastAt);
    return nowMs - msOf(attempt.firstAt) > EVERY_RUN_MS &&
      pausedMs >= 0 &&
      pausedMs < SLOW_MS
      ? "later"
      : "now";
  }
  const access = readAccessToken(config);
  if (!access?.endsAt || tokenDigestOf(access.token) !== held.tokenDigest)
    return "now";
  const halfMs = held.lifeSeconds * 500;
  // The reader owns the token file, so its end alone cannot put a renewal off.
  return nowMs < msOf(held.renewedAt) ||
    nowMs >= msOf(held.renewedAt) + halfMs ||
    nowMs >= access.endsAt.epochMilliseconds - halfMs
    ? "now"
    : "no";
}

/** The same refresh token once more when the answer is lost. */
async function renewed(
  config: JiraSignInConfig,
  secret: string,
  { refreshToken }: SignIn,
): Promise<Tokens> {
  const grant = {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  } as const;
  try {
    return await requestTokens(config, secret, grant);
  } catch (error) {
    if (!(error instanceof LostAnswer)) throw error;
    return await requestTokens(config, secret, grant);
  }
}

function report(event: string, config: JiraSignInConfig, more: object): string {
  const { app, cloudId, tokenFile: file } = config;
  return JSON.stringify({ event, app, cloudId, file, ...more });
}

/** What a failed attempt leaves on disk, under the lock. */
function settle(config: JiraSignInConfig, held: SignIn, error: unknown): void {
  if (error instanceof ConsentEnded) {
    const { attempt: _attempt, ...rest } = held;
    const ended = { ...rest, endedAt: Temporal.Now.instant().toString() };
    writeSignIn(config, ended);
    recordSignInStatus(config, ended);
    console.error(
      report("jira-sign-in-ended", config, {
        site: held.site,
        accountId: held.accountId,
        endedAt: ended.endedAt,
      }),
    );
    process.exitCode = 1;
    return;
  }
  // The old refresh token is used up, whatever the new pair may do.
  if (error instanceof OnlyRefreshToken)
    writeSignIn(config, { ...held, refreshToken: error.refreshToken });
  recordSignInStatus(config, held, reasonOf(error));
  throw error;
}

async function attempt(
  config: JiraSignInConfig,
  secret: string,
  before: SignIn,
): Promise<void> {
  const now = Temporal.Now.instant().toString();
  const noted: SignIn = {
    ...before,
    attempt: { firstAt: before.attempt?.firstAt ?? now, lastAt: now },
  };
  try {
    // A disk that takes no note stops the run while the token is unused.
    writeSignIn(config, noted);
    const tokens = await renewed(config, secret, noted);
    const held = keep(config, noted, tokens);
    recordSignInStatus(config, held);
    console.log(
      report("jira-token-renewed", config, { endsAt: String(tokens.endsAt) }),
    );
  } catch (error) {
    settle(config, noted, error);
  }
}

/** Without the secret nothing renews, which the page must not hide. */
function secretFor(config: JiraSignInConfig, held: SignIn): string {
  try {
    return readClientSecret(config);
  } catch (error) {
    recordSignInStatus(config, held, reasonOf(error));
    throw error;
  }
}

/** One run of the timer. */
export async function renewJira(config: JiraSignInConfig): Promise<void> {
  try {
    assertOnlyWriter(config);
    using _turn = takeTurn(signInFile(config), JIRA_TURN_MS);
    const held = readSignIn(config);
    if (!held)
      throw new RenewalProblem(
        "No account has consented yet: run consent-jira first",
      );
    const secret = secretFor(config, held);
    const due = held.endedAt
      ? "no"
      : dueOf(config, held, Temporal.Now.instant().epochMilliseconds);
    if (due === "no") recordSignInStatus(config, held);
    if (due === "now") await attempt(config, secret, held);
  } catch (error) {
    console.error(
      report("jira-token-renewal-failed", config, { reason: reasonOf(error) }),
    );
    process.exitCode = 1;
  }
}
