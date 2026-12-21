// Scope: the two GitHub addresses of the dashboard's sign-in through the Hub's
// GitHub App (device flow). GitHub answers them to no web page, so the front
// passes them on for a person it knows, from the dashboard's own origin. It
// names the App itself, passes only the flow's fields both ways, and keeps and
// logs nothing: the tokens go to the browser, never to the Hub or the host.
import type { IncomingMessage, ServerResponse } from "node:http";

export interface SignInOptions {
  /** The client ID of the Hub's GitHub App. Without it the paths are unknown. */
  readonly githubAppClientId?: string;
  /** GitHub's web origin; only tests name another. */
  readonly githubOrigin?: string;
  /** How long a page may take to send a step; only tests shorten it. */
  readonly signInBodyMs?: number;
}

const PATHS: Readonly<Record<string, string>> = {
  "/github/device/code": "/login/device/code",
  "/github/access-token": "/login/oauth/access_token",
};
/** The steps the page may send, by path: exactly these fields, each of its
 * shape. */
const STEPS: Readonly<
  Record<string, readonly Readonly<Record<string, RegExp>>[]>
> = {
  "/github/device/code": [{}],
  "/github/access-token": [
    {
      device_code: /^[A-Za-z0-9]{1,100}$/,
      grant_type: /^urn:ietf:params:oauth:grant-type:device_code$/,
    },
    {
      refresh_token: /^ghr_[A-Za-z0-9_]{20,400}$/,
      grant_type: /^refresh_token$/,
    },
  ],
};
/** What GitHub's answer may hand back to the page. */
const ANSWERED = [
  "device_code",
  "user_code",
  "verification_uri",
  "expires_in",
  "interval",
  "access_token",
  "refresh_token",
  "refresh_token_expires_in",
  "token_type",
  "error",
];
const BODY_BYTES = 4_096;
const BODY_MS = 10_000;
const GITHUB_MS = 15_000;
/** Where the page asks whether the front knows the App. */
export const OFFER_PATH = "/github/app";

export const isSignInPath = (path: string): boolean =>
  Object.hasOwn(PATHS, path);

function reply(answer: ServerResponse, status: number, body: object): void {
  answer.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  answer.end(JSON.stringify(body));
}

/** What the page sent is no flow step. */
class Unreadable extends Error {
  override name = "Unreadable";
}

/** The page's JSON object. Anything else, or more of it, throws. */
async function bodyOf(
  incoming: IncomingMessage,
): Promise<Record<string, unknown>> {
  let text = "";
  for await (const chunk of incoming) {
    text += String(chunk);
    if (text.length > BODY_BYTES) throw new Unreadable("too long");
  }
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Unreadable("no object");
  return value as Record<string, unknown>;
}

/** The form GitHub gets: the App's own client ID and the fields of one step,
 * or undefined when the page sent anything else. */
function formOf(
  clientId: string,
  path: string,
  asked: Record<string, unknown>,
): URLSearchParams | undefined {
  const fields = Object.entries(asked);
  const known = STEPS[path]?.some(
    (step) =>
      fields.length === Object.keys(step).length &&
      fields.every(
        ([name, value]) =>
          typeof value === "string" &&
          // The page chose the name: `constructor` is no field of a step.
          Object.hasOwn(step, name) &&
          step[name]?.test(value) === true,
      ),
  );
  return known
    ? new URLSearchParams({
        client_id: clientId,
        ...(asked as Record<string, string>),
      })
    : undefined;
}

/** Tell the page whether it can offer the sign-in. */
export function signInOffer(
  { githubAppClientId }: SignInOptions,
  answer: ServerResponse,
): void {
  reply(answer, 200, { signIn: Boolean(githubAppClientId) });
}

/** Pass one step of the flow on. The request already came from a person. */
export async function signInStep(
  options: SignInOptions & { readonly dashboardOrigin: string },
  incoming: IncomingMessage,
  answer: ServerResponse,
  path: string,
  origin: string | undefined,
): Promise<void> {
  const clientId = options.githubAppClientId;
  const target = PATHS[path];
  if (!clientId || !target)
    return reply(answer, 404, { error: "not_configured" });
  // Another site's page cannot send the dashboard's origin.
  if (origin !== options.dashboardOrigin)
    return reply(answer, 403, { error: "wrong_origin" });
  const gone = new AbortController();
  answer.once("close", () => gone.abort());
  // A page that stops sending loses its connection.
  const late = setTimeout(
    () => incoming.destroy(new Unreadable("too slow")),
    options.signInBodyMs ?? BODY_MS,
  );
  const form = await bodyOf(incoming)
    .then(
      (asked) => formOf(clientId, path, asked),
      () => undefined,
    )
    .finally(() => clearTimeout(late));
  if (answer.destroyed || gone.signal.aborted) return;
  if (!form) return reply(answer, 400, { error: "invalid_request" });
  let answered: Record<string, unknown>;
  try {
    const response = await fetch(
      `${options.githubOrigin ?? "https://github.com"}${target}`,
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": "jig-front",
        },
        body: form,
        redirect: "manual",
        signal: AbortSignal.any([gone.signal, AbortSignal.timeout(GITHUB_MS)]),
      },
    );
    if (!response.ok) return reply(answer, 502, { error: "github_refused" });
    answered = Object(await response.json());
  } catch {
    return reply(answer, 502, { error: "github_unreachable" });
  }
  reply(
    answer,
    200,
    Object.fromEntries(
      ANSWERED.flatMap((name) =>
        answered[name] === undefined ? [] : [[name, answered[name]]],
      ),
    ),
  );
}
