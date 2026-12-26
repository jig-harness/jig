// Scope: `renew-tokens` for a Jira sign-in. Every use replaces the refresh
// token, and Atlassian answers the old one again for ten minutes. So an attempt
// is noted before it is sent, the new refresh token is on disk before anything
// else happens, and a run that was cut short is repeated within that time. The
// reader gets the access token only when it passes the checks of the consent,
// and loses the one it has when Atlassian or a check refuses.
import { tokenDigestOf } from "@jig/protocol/token-file";
import {
  PassingProblem,
  reasonOf,
  RenewalProblem,
  takeTurn,
} from "./credential-files.ts";
import {
  AccessRefused,
  type Admit,
  CHECKS_MS,
  checkAccess,
  ConsentEnded,
  LostAnswer,
  OnlyRefreshToken,
  REQUEST_MS,
  requestTokens,
  SignInRefused,
} from "./jira-atlassian.ts";
import { hubOf } from "./jira-hub.ts";
import {
  assertOnlyWriter,
  assertOwnTokenFile,
  type Attempt,
  type JiraSignInConfig,
  keep,
  readAccessToken,
  readClientSecret,
  readSignIn,
  recordSignInStatus,
  servesSameProjects,
  type SignIn,
  signInFile,
  type Standing,
  takeTokenAway,
  type Tokens,
  writeSignIn,
} from "./jira-sign-in.ts";

/** Longer than another renewal can take: its deadlines and its writes. */
export const JIRA_TURN_MS = 2 * REQUEST_MS + CHECKS_MS + 15_000;
const MINUTE_MS = 60_000;
/** The timer runs every minute. After ten, two of three runs send nothing. A
 * slower pace could repeat a lost answer too late. */
const EVERY_RUN_MS = 10 * MINUTE_MS;
const SLOW_MS = 170_000;
const LONGEST_WAIT_MS = 60 * MINUTE_MS;
/** A timer's run may come a little early. */
const EARLY_RUN_MS = 10_000;

const msOf = (instant: string) =>
  Temporal.Instant.from(instant).epochMilliseconds;

/** One minute after the first time, then twice as long after each. */
const waitAfter = (times: number) =>
  Math.min(2 ** (times - 1) * MINUTE_MS, LONGEST_WAIT_MS) - EARLY_RUN_MS;

/** Whether less than this has passed. A clock that was set back waits for
 * nothing. */
const isWithin = (sinceMs: number, nowMs: number, ms: number) =>
  nowMs >= sinceMs && nowMs - sinceMs < ms;

/** Refusals wait longer and longer, unless an answer was lost: that one has to
 * be asked for again while Atlassian still takes the used refresh token. */
function isPaused(
  { firstAt, lastAt, lostAt, refusals = 0 }: Attempt,
  nowMs: number,
): boolean {
  const mayBeLost = lostAt !== undefined || refusals === 0;
  if (
    mayBeLost &&
    isWithin(msOf(lostAt ?? lastAt), nowMs, EVERY_RUN_MS + SLOW_MS)
  )
    return (
      nowMs - msOf(firstAt) > EVERY_RUN_MS &&
      isWithin(msOf(lastAt), nowMs, SLOW_MS)
    );
  return refusals > 0 && isWithin(msOf(lastAt), nowMs, waitAfter(refusals));
}

type Due = "no" | "later" | "early" | "now";

/** Whether to ask, from what is on disk. */
function dueOf(config: JiraSignInConfig, held: SignIn, nowMs: number): Due {
  const { attempt, early = 0 } = held;
  if (attempt) return isPaused(attempt, nowMs) ? "later" : "now";
  const renewedMs = msOf(held.renewedAt);
  const halfMs = held.lifeSeconds * 500;
  // The reader owns the token file, so its end alone cannot put a renewal off.
  if (!isWithin(renewedMs, nowMs, halfMs)) return "now";
  const access = readAccessToken(config);
  const isHeld =
    access?.endsAt !== undefined &&
    tokenDigestOf(access.token) === held.tokenDigest &&
    nowMs < access.endsAt.epochMilliseconds - halfMs;
  if (isHeld) return "no";
  // Nor can a reader that loses its token again and again make it run each time.
  return early > 0 && isWithin(renewedMs, nowMs, waitAfter(early))
    ? "later"
    : "early";
}

/** The same refresh token once more when the answer is lost. */
async function renewed(
  config: JiraSignInConfig,
  secret: string,
  { refreshToken }: SignIn,
  admit: Admit,
): Promise<Tokens> {
  const grant = {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  } as const;
  try {
    return await requestTokens(config, secret, grant);
  } catch (error) {
    if (!(error instanceof LostAnswer)) throw error;
    await admit();
    return await requestTokens(config, secret, grant);
  }
}

function report(event: string, config: JiraSignInConfig, more: object): string {
  const { app, cloudId, tokenFile: file } = config;
  return JSON.stringify({ event, app, cloudId, file, ...more });
}

const ended = ({ endedAt }: SignIn): Standing => ({
  state: "ended",
  since: endedAt,
  reason: "Atlassian ended the consent",
});

const isRefusal = (error: unknown) =>
  error instanceof SignInRefused ||
  error instanceof AccessRefused ||
  (error instanceof OnlyRefreshToken && error.isRefused);

/** The refusal that no later answer has ended, or undefined. */
const refusedBefore = ({ attempt }: SignIn): Standing | undefined =>
  attempt?.refusal === undefined
    ? undefined
    : { state: "refused", since: attempt.firstAt, reason: attempt.refusal };

/** What a failure asks of a person, if anything. An outage after a refusal
 * does not end the refusal. */
function standingAfter(error: unknown, held?: SignIn): Standing {
  const now = { since: held?.attempt?.firstAt, reason: reasonOf(error) };
  // A file that cannot be written does not mend itself either.
  if (isRefusal(error) || !(error instanceof PassingProblem))
    return { ...now, state: "refused" };
  return (held && refusedBefore(held)) ?? { ...now, state: "waiting" };
}

/** A failure, and how the sign-in stands after it. */
class Settled extends Error {
  readonly standing: Standing;
  constructor(error: unknown, standing: Standing) {
    super(reasonOf(error), { cause: error });
    this.standing = standing;
  }
}

/** What a failed attempt leaves on disk, under the lock. The token goes first:
 * a stop after that leaves a reader without one, never with a wrong one. */
function settle(
  config: JiraSignInConfig,
  held: SignIn,
  lostBefore: string | undefined,
  error: unknown,
): Standing {
  if (error instanceof ConsentEnded) {
    takeTokenAway(config);
    const { attempt: _attempt, ...rest } = held;
    const over = { ...rest, endedAt: Temporal.Now.instant().toString() };
    writeSignIn(config, over);
    recordSignInStatus(config, over, ended(over));
    console.error(
      report("jira-sign-in-ended", config, {
        site: held.site,
        accountId: held.accountId,
        endedAt: over.endedAt,
      }),
    );
    process.exitCode = 1;
    return ended(over);
  }
  // The old refresh token is used up, whatever the new pair may do.
  const refreshToken =
    error instanceof OnlyRefreshToken ? error.refreshToken : held.refreshToken;
  const { firstAt, lastAt, refusals = 0 } = held.attempt as Attempt;
  const standing = standingAfter(error, held);
  if (isRefusal(error)) {
    takeTokenAway(config);
    // An answer that was lost before this refusal may still be asked for.
    const isLost = error instanceof SignInRefused && lostBefore !== undefined;
    writeSignIn(config, {
      ...held,
      refreshToken,
      attempt: {
        firstAt,
        lastAt,
        refusals: refusals + 1,
        refusal: reasonOf(error),
        ...(isLost ? { lostAt: lostBefore } : {}),
      },
    });
  } else if (error instanceof OnlyRefreshToken)
    writeSignIn(config, { ...held, refreshToken });
  recordSignInStatus(config, held, standing);
  throw new Settled(error, standing);
}

async function attempt(
  config: JiraSignInConfig,
  secret: string,
  before: SignIn,
  early: number,
  admit: Admit,
): Promise<Standing> {
  const now = Temporal.Now.instant().toString();
  const { lostAt: lostEarlier, ...earlier }: Omit<Attempt, "lastAt"> =
    before.attempt ?? { firstAt: now };
  const begun = { ...earlier, lastAt: now };
  let held: SignIn = { ...before, attempt: { ...begun, lostAt: now } };
  let lostBefore = lostEarlier;
  try {
    // A disk that takes no note stops the run while the token is unused.
    writeSignIn(config, held);
    const tokens = await renewed(config, secret, held, admit);
    // The old one is used up now, whatever the checks say of the new one.
    lostBefore = undefined;
    held = { ...held, refreshToken: tokens.refreshToken, attempt: begun };
    writeSignIn(config, held);
    const who = await checkAccess(config, tokens, admit);
    if (who.accountId !== held.accountId)
      throw new AccessRefused("The token belongs to another account");
    held = keep(config, held, tokens, early);
    recordSignInStatus(config, held);
    console.log(
      report("jira-token-renewed", config, { endsAt: String(tokens.endsAt) }),
    );
    return { state: "signed-in" };
  } catch (error) {
    return settle(config, held, lostBefore, error);
  }
}

/** Without the secret nothing renews, which the page must not hide. */
function secretFor(config: JiraSignInConfig, held: SignIn): string {
  try {
    return readClientSecret(config);
  } catch (error) {
    recordSignInStatus(config, held, standingAfter(error));
    throw error;
  }
}

/** What this run finds, does and leaves. Undefined where it only waits after a
 * failure that was told already. */
async function run(
  config: JiraSignInConfig,
  admit: Admit,
): Promise<Standing | undefined> {
  assertOnlyWriter(config);
  using _turn = takeTurn(signInFile(config), JIRA_TURN_MS);
  const held = readSignIn(config);
  if (!held)
    throw new RenewalProblem(
      "No account has consented yet: run consent-jira first",
    );
  assertOwnTokenFile(config);
  if (held.endedAt !== undefined) {
    takeTokenAway(config);
    recordSignInStatus(config, held, ended(held));
    return ended(held);
  }
  if (!servesSameProjects(config, held)) {
    takeTokenAway(config);
    const error = new RenewalProblem(
      "The served projects have changed: run consent-jira again",
    );
    recordSignInStatus(config, held, standingAfter(error));
    throw error;
  }
  const secret = secretFor(config, held);
  const nowMs = Temporal.Now.instant().epochMilliseconds;
  const due = dueOf(config, held, nowMs);
  if (due === "later") return refusedBefore(held);
  if (due === "no") {
    recordSignInStatus(config, held);
    return { state: "signed-in" };
  }
  // Before the note: a request that the budget does not grant is no attempt.
  try {
    await admit();
  } catch (error) {
    throw new Settled(error, standingAfter(error, held));
  }
  const early = due === "early" ? (held.early ?? 0) + 1 : 0;
  return await attempt(config, secret, held, early, admit);
}

/** One run of the timer. */
export async function renewJira(config: JiraSignInConfig): Promise<void> {
  const hub = hubOf(config);
  let standing: Standing | undefined;
  try {
    standing = await run(config, hub.admit);
  } catch (error) {
    const isSettled = error instanceof Settled;
    standing = isSettled ? error.standing : standingAfter(error);
    console.error(
      report("jira-token-renewal-failed", config, {
        reason: isSettled ? error.message : standing.reason,
      }),
    );
    process.exitCode = 1;
    // It stopped before it knew how the sign-in stands.
    if (!isSettled && standing.state === "waiting") return;
  }
  if (standing) await hub.tell(standing);
}
