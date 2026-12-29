// Scope: the front's part in signing in with the company's identity provider.
// The Hub runs the sign-in and keeps the sessions, on its `auth` listener. The
// front passes a sign-in and whatever carries a session there, with that cookie
// and without the person the private network names, so that no request brings
// the Hub two identities. It reads, keeps and logs nothing of either cookie.
import type { IncomingMessage, ServerResponse } from "node:http";
import { JIRA_CALLBACK_PATH } from "./jira-callback.ts";

export interface CompanySignInOptions {
  /** The Hub's private Unix `auth` socket. Without it the front passes on no
   * sign-in and no cookie. */
  readonly hubAuthSocketPath?: string;
  /** Milliseconds that only go up; only tests set them. */
  readonly signInNow?: () => number;
}

/** One listener of the Hub, and the one identity a request brings to it. */
export interface Destination {
  readonly path: string;
  /** With the leading `?`, where the Hub reads one. */
  readonly query?: string;
  readonly socketPath: string | undefined;
  readonly identity: Readonly<Record<string, string>>;
  /** The cookie to set when the Hub answers that it knows nobody. */
  readonly unknown?: string;
}

/** Where the page asks whether to offer the sign-in, and whether this browser
 * holds a session, which no script can see. */
export const COMPANY_OFFER_PATH = "/company/sign-in";
export const COOKIE = "cookie";

const SESSION = "__Host-jig_session";
const FLOW = "__Host-jig_flow";
const SIGN_IN = ["/auth/login", "/auth/callback"];
const LOGOUT = "/auth/logout";
const ROUTES = new Set([
  ...SIGN_IN.map((path) => `GET ${path}`),
  "GET /auth/me",
  `POST ${LOGOUT}`,
  "POST /auth/logout-all",
]);
const NO_SESSION = `${SESSION}=; Max-Age=0; HttpOnly; Secure; SameSite=Lax; Path=/`;

/** The named cookies, each as it came. The Hub refuses one that came twice. */
function cookies(header: string | undefined, ...names: string[]): string[] {
  return (header ?? "")
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => names.includes(pair.split("=")[0]?.trim() ?? ""));
}

/** Tell the page whether it can offer the sign-in. */
export function companyOffer(
  { hubAuthSocketPath }: CompanySignInOptions,
  reply: ServerResponse,
  cookie: string | undefined,
): void {
  reply.writeHead(200, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  const signIn = hubAuthSocketPath !== undefined;
  const session = signIn && cookies(cookie, SESSION).length > 0;
  reply.end(JSON.stringify({ signIn, session }));
}

/** Where a request goes that signs in or out or carries a session, or undefined
 * when it is the front's viewer's. `served` is its path, when the page or a
 * viewer call. */
export function toAuthListener(
  options: CompanySignInOptions & { readonly dashboardOrigin: string },
  { method, url = "" }: IncomingMessage,
  headers: Readonly<Record<string, string>>,
  served: string | undefined,
): Destination | undefined {
  const { hubAuthSocketPath: socketPath, dashboardOrigin } = options;
  if (socketPath === undefined) return undefined;
  const [asked = ""] = url.split("?");
  const path = ROUTES.has(`${method} ${asked}`) ? asked : served;
  // The answer to a consent goes to `feed`, whoever the browser is.
  if (path === undefined || path === JIRA_CALLBACK_PATH) return undefined;
  const signIn = SIGN_IN.includes(path);
  const kept = cookies(headers[COOKIE], SESSION, ...(signIn ? [FLOW] : []));
  if (path === served && !kept.length) return undefined;
  return {
    path,
    socketPath,
    identity: kept.length ? { [COOKIE]: kept.join("; ") } : {},
    ...(signIn && url.length > path.length + 1
      ? { query: url.slice(path.length) }
      : {}),
    // A session that ended in the Hub would otherwise keep its browser from
    // being the front's viewer again. Another site's page cannot send the
    // dashboard's origin.
    ...(path === LOGOUT && headers.origin === dashboardOrigin
      ? { unknown: NO_SESSION }
      : {}),
  };
}

const SIGN_INS = 10;
const WINDOW_MS = 10 * 60_000;

/** Limits how often each person of the private network begins or ends a
 * sign-in, since the Hub cannot tell apart people who are not signed in. The
 * answer is how many seconds to wait, or 0 to go on. */
export function signInLimit(now = () => performance.now()) {
  const counted = new Map<string, number[]>();
  return (path: string, person: string): number => {
    if (!SIGN_IN.includes(path)) return 0;
    const at = now();
    const recent = (times: number[]) =>
      times.filter((time) => at - time < WINDOW_MS);
    for (const [key, times] of counted)
      if (!recent(times).length) counted.delete(key);
    const key = `${path} ${person.trim().toLowerCase()}`;
    const times = recent(counted.get(key) ?? []);
    const [oldest] = times;
    if (times.length >= SIGN_INS && oldest !== undefined)
      return Math.ceil((oldest + WINDOW_MS - at) / 1_000);
    counted.set(key, [...times, at]);
    return 0;
  };
}
