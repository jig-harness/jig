// Scope: `renew-tokens` for a Jira sign-in. Every use replaces the refresh
// token, and Atlassian answers the old one again for ten minutes. So an attempt
// is noted before it is sent, the new refresh token is on disk before anything
// else happens, and a run that was cut short is repeated within that time. The
// reader gets the access token only when it passes the checks of the consent.
// When Atlassian or a check refuses, that is written down first and then the
// reader's token goes, so the next start finishes what a stop cut short.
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
import { assertFixed } from "./jira-folder.ts";
import { hubOf } from "./jira-hub.ts";
import {
  type Attempt,
  emptyStatus,
  folderOf,
  type JiraSignInConfig,
  keep,
  readAccessToken,
  readClientSecret,
  readSignIn,
  recordStanding,
  servesSameProjects,
  type SignIn,
  signInFile,
  type Standing,
  takeTokenAway,
  tokenFile,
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
/** A change of the account that takes longer was cut short, and is told. */
const HAND_OVER_MS = 2 * MINUTE_MS;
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
  const { app, cloudId } = config;
  return JSON.stringify({
    event,
    app,
    cloudId,
    file: tokenFile(config),
    ...more,
  });
}

const isRefusal = (error: unknown) =>
  error instanceof SignInRefused ||
  error instanceof AccessRefused ||
  (error instanceof OnlyRefreshToken && error.isRefused);

/** What was written down against the sign-in and holds until an answer ends it,
 * or undefined. */
function withdrawn({ endedAt, attempt }: SignIn): Standing | undefined {
  if (endedAt !== undefined)
    return {
      state: "ended",
      since: endedAt,
      reason: "Atlassian ended the consent",
    };
  return attempt?.refusal === undefined
    ? undefined
    : { state: "refused", since: attempt.firstAt, reason: attempt.refusal };
}

/** What a failure asks of a person, if anything. An outage after a refusal
 * does not end the refusal. */
function standingAfter(error: unknown, held?: SignIn): Standing {
  const now = { since: held?.attempt?.firstAt, reason: reasonOf(error) };
  // A file that cannot be written does not mend itself either.
  if (isRefusal(error) || !(error instanceof PassingProblem))
    return { ...now, state: "refused" };
  return (held && withdrawn(held)) ?? { ...now, state: "waiting" };
}

/** What a failed attempt leaves on disk. Only the end of the consent is no
 * failure to report. */
function settle(
  config: JiraSignInConfig,
  given: SignIn,
  lostBefore: string | undefined,
  error: unknown,
): Standing {
  const isEnd = error instanceof ConsentEnded;
  const isOver = isEnd || isRefusal(error);
  if (!isOver && !(error instanceof OnlyRefreshToken)) throw error;
  // The old refresh token is used up, whatever the new pair may do.
  let held =
    error instanceof OnlyRefreshToken
      ? { ...given, refreshToken: error.refreshToken }
      : given;
  const { attempt, ...rest } = held;
  const { firstAt, lastAt, refusals = 0 } = attempt as Attempt;
  if (isEnd) held = { ...rest, endedAt: Temporal.Now.instant().toString() };
  else if (isOver) {
    // An answer that was lost before this refusal may still be asked for.
    const isLost = error instanceof SignInRefused && lostBefore !== undefined;
    held = {
      ...rest,
      attempt: {
        firstAt,
        lastAt,
        refusals: refusals + 1,
        refusal: reasonOf(error),
        ...(isLost ? { lostAt: lostBefore } : {}),
      },
    };
  }
  try {
    writeSignIn(config, held);
  } finally {
    // Also where the disk takes no note.
    if (isOver) takeTokenAway(config);
  }
  if (!isEnd) throw error;
  const { site, accountId, endedAt } = held;
  console.error(
    report("jira-sign-in-ended", config, { site, accountId, endedAt }),
  );
  process.exitCode = 1;
  return withdrawn(held) as Standing;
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
    keep(config, held, tokens, early);
    console.log(
      report("jira-token-renewed", config, { endsAt: String(tokens.endsAt) }),
    );
    return { state: "signed-in" };
  } catch (error) {
    return settle(config, held, lostBefore, error);
  }
}

/** Whether another account has just taken the sign-in over. This run then has
 * the settings of the one before, until the change puts the new ones in place. */
function isHandedOver({ clientId }: JiraSignInConfig, held: SignIn): boolean {
  const nowMs = Temporal.Now.instant().epochMilliseconds;
  return (
    held.clientId !== clientId &&
    held.earlierAccounts !== undefined &&
    isWithin(msOf(held.consentedAt), nowMs, HAND_OVER_MS)
  );
}

/** What this run finds and does. Undefined where it only waits: after a
 * failure that was told already, or for a change of the account to end. */
async function renewDue(
  config: JiraSignInConfig,
  admit: Admit,
): Promise<Standing | undefined> {
  const found = readSignIn(config, { anyClient: true });
  if (found && isHandedOver(config, found)) return undefined;
  const held = readSignIn(config);
  if (!held)
    throw new RenewalProblem(
      "No account has consented yet: run consent-jira first",
    );
  const before = withdrawn(held);
  // A stop may have come between the note and this.
  if (before) takeTokenAway(config);
  if (held.endedAt !== undefined) return before;
  if (!servesSameProjects(config, held)) {
    takeTokenAway(config);
    throw new RenewalProblem(
      "The served projects have changed: run consent-jira again",
    );
  }
  const secret = readClientSecret(config);
  const nowMs = Temporal.Now.instant().epochMilliseconds;
  const due = dueOf(config, held, nowMs);
  if (due === "later") return before;
  if (due === "no") return { state: "signed-in" };
  // Before the note: a request that the budget does not grant is no attempt.
  await admit();
  const early = due === "early" ? (held.early ?? 0) + 1 : 0;
  return await attempt(config, secret, held, early, admit);
}

/** The sign-in as it is on disk now, if that can be read. */
function heldNow(config: JiraSignInConfig): SignIn | undefined {
  let held: SignIn | undefined;
  try {
    held = readSignIn(config);
  } catch (error) {
    // The run says so itself.
    void error;
  }
  return held;
}

function failed(
  config: JiraSignInConfig,
  error: unknown,
  held?: SignIn,
): Standing {
  const reason = reasonOf(error);
  console.error(report("jira-token-renewal-failed", config, { reason }));
  process.exitCode = 1;
  return standingAfter(error, held);
}

function turnOf(config: JiraSignInConfig): Disposable {
  try {
    return takeTurn(signInFile(config), JIRA_TURN_MS);
  } catch (error) {
    // A lock that cannot be used, and not one that another run holds.
    if (!(error instanceof PassingProblem)) emptyStatus(config);
    throw error;
  }
}

/** One run under the lock, with its standing beside the sign-in. */
async function run(
  config: JiraSignInConfig,
  admit: Admit,
): Promise<Standing | undefined> {
  assertFixed(folderOf(config));
  using _turn = turnOf(config);
  let standing: Standing | undefined;
  try {
    standing = await renewDue(config, admit);
  } catch (error) {
    standing = failed(config, error, heldNow(config));
  }
  if (standing) recordStanding(config, heldNow(config), standing);
  return standing;
}

/** One run of the timer. */
export async function renewJira(config: JiraSignInConfig): Promise<void> {
  const hub = hubOf(config);
  let standing: Standing | undefined;
  try {
    standing = await run(config, hub.admit);
  } catch (error) {
    // It never had its turn.
    standing = failed(config, error);
    if (standing.state === "waiting") return;
  }
  if (standing) await hub.tell(standing);
}
