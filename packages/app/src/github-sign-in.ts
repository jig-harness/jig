// Scope: signing in to GitHub through the Hub's GitHub App (ADR-0019,
// "Sign-in through the Hub's GitHub App"). GitHub's device flow gives the
// page a token that acts as the person and ends after eight hours, and a
// refresh token that renews it. GitHub answers those two addresses to no web
// page, so the page asks its own front, which passes the flow's fields on and
// keeps nothing. Both tokens stay in this browser, in the credential vault.

/** What `fetch` the flow uses: the front's own addresses only. */
export type FrontFetch = (url: string, init: RequestInit) => Promise<Response>;

/** The tokens of one sign-in, with their ends on the page's wall clock. */
export interface AppTokens {
  readonly token: string;
  readonly refreshToken: string;
  readonly expiresAtMs: number;
  readonly refreshExpiresAtMs: number;
}

/** What the person types at GitHub, and how often to ask whether they did. */
export interface DeviceCode {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly intervalMs: number;
  readonly expiresAtMs: number;
}

/** GitHub took back the sign-in, or it ended: only a new sign-in helps. */
export class SignInEnded extends Error {
  override name = "SignInEnded";
}

/** The front or GitHub did not answer the flow as it should. */
export class SignInProblem extends Error {
  override name = "SignInProblem";
}

export const APP_TOKEN = /^ghu_[A-Za-z0-9_]{20,400}$/;
const REFRESH_TOKEN = /^ghr_[A-Za-z0-9_]{20,400}$/;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
/** A token is renewed this long before it ends, so no act meets its end. */
export const RENEW_BEFORE_MS = 5 * 60_000;
/** The front gives GitHub 15 seconds; every act waits for a renewal. */
const RENEWAL_MS = 20_000;

/** Whether the front knows the Hub's GitHub App. */
export async function signInOffered(fetch: FrontFetch): Promise<boolean> {
  const response = await fetch("/github/app", {
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
  });
  const body: unknown = response.ok ? await response.json() : undefined;
  return Object(body).signIn === true;
}

async function ask(
  fetch: FrontFetch,
  path: string,
  fields: Record<string, string>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(fields),
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      ...(signal ? { signal } : {}),
    });
  } catch (cause) {
    if (signal?.aborted) throw cause;
    throw new SignInProblem("Could not reach GitHub. Try again in a moment.", {
      cause,
    });
  }
  if (!response.ok)
    throw new SignInProblem(
      response.status === 404
        ? "GitHub App sign-in is not set up here."
        : "Could not reach GitHub. Try again in a moment.",
    );
  const body: unknown = await response.json().catch(() => undefined);
  if (typeof body !== "object" || body === null)
    throw new SignInProblem("GitHub's answer could not be used.");
  return body as Record<string, unknown>;
}

const seconds = (value: unknown) =>
  Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : undefined;

function tokensOf(body: Record<string, unknown>, nowMs: number): AppTokens {
  const {
    access_token: token,
    refresh_token: refreshToken,
    expires_in: expires,
    refresh_token_expires_in: refreshExpires,
  } = body;
  const life = seconds(expires);
  const refreshLife = seconds(refreshExpires);
  if (
    typeof token !== "string" ||
    !APP_TOKEN.test(token) ||
    typeof refreshToken !== "string" ||
    !REFRESH_TOKEN.test(refreshToken) ||
    life === undefined ||
    refreshLife === undefined
  )
    throw new SignInProblem(
      "GitHub gave no expiring token. Ask whoever runs the hub to turn on expiring user tokens for the GitHub App.",
    );
  return {
    token,
    refreshToken,
    expiresAtMs: nowMs + life * 1_000,
    refreshExpiresAtMs: nowMs + refreshLife * 1_000,
  };
}

/** Ask GitHub for a code the person enters at GitHub. */
export async function startSignIn(
  fetch: FrontFetch,
  nowMs: number,
  signal?: AbortSignal,
): Promise<DeviceCode> {
  const body = await ask(fetch, "/github/device/code", {}, signal);
  const {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: uri,
  } = body;
  const interval = seconds(body.interval) ?? 5;
  const expires = seconds(body.expires_in);
  if (
    typeof deviceCode !== "string" ||
    typeof userCode !== "string" ||
    uri !== "https://github.com/login/device" ||
    expires === undefined
  )
    throw new SignInProblem("GitHub's answer could not be used.");
  return {
    deviceCode,
    userCode,
    verificationUri: uri,
    intervalMs: interval * 1_000,
    expiresAtMs: nowMs + expires * 1_000,
  };
}

/** Wait until the person has entered the code at GitHub, then take the
 * tokens. `sleep` resolves after the time it is given, or throws on abort. */
export async function finishSignIn(
  fetch: FrontFetch,
  code: DeviceCode,
  clock: { now: () => number; sleep: (ms: number) => Promise<void> },
  signal?: AbortSignal,
): Promise<AppTokens> {
  let intervalMs = code.intervalMs;
  for (;;) {
    await clock.sleep(intervalMs);
    if (clock.now() >= code.expiresAtMs)
      throw new SignInEnded("The code ended before it was entered.");
    const body = await ask(
      fetch,
      "/github/access-token",
      { device_code: code.deviceCode, grant_type: DEVICE_GRANT },
      signal,
    );
    switch (body.error) {
      case undefined:
        return tokensOf(body, clock.now());
      case "authorization_pending":
        continue;
      case "slow_down":
        intervalMs = (seconds(body.interval) ?? intervalMs / 1_000 + 5) * 1_000;
        continue;
      case "access_denied":
        throw new SignInEnded("The sign-in was declined at GitHub.");
      case "expired_token":
        throw new SignInEnded("The code ended before it was entered.");
      default:
        throw new SignInProblem("GitHub refused the sign-in.");
    }
  }
}

/** New tokens for old. GitHub takes each refresh token once. */
export async function renewSignIn(
  fetch: FrontFetch,
  refreshToken: string,
  nowMs: number,
  signal: AbortSignal,
): Promise<AppTokens> {
  const body = await ask(
    fetch,
    "/github/access-token",
    { refresh_token: refreshToken, grant_type: "refresh_token" },
    AbortSignal.any([signal, AbortSignal.timeout(RENEWAL_MS)]),
  );
  if (body.error === undefined) return tokensOf(body, nowMs);
  // A revoked App, an ended or a used refresh token all answer this way.
  throw new SignInEnded("GitHub no longer accepts this sign-in.");
}
