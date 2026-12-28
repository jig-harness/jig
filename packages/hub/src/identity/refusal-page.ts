// Scope: what a person sees whose sign-in opens no session. Where the provider
// verified them and this Hub gives them nothing: who they are here, so an
// administrator can find them at the provider, and why their groups gave
// nothing. Where the sign-in itself failed: what to do next, and never a word
// the provider sent about it. It is plain HTML with no script, and every word
// from the provider is text.
import type { GroupLack } from "../core/viewer/group-access.ts";
import type { ViewerProfile } from "../storage/viewers.ts";

export interface RefusalPage {
  readonly status: 403 | 503;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** What each answer of the sign-in routes carries. */
export const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "X-Content-Type-Options": "nosniff",
};

/** The parameter of `/auth/login` that has the provider ask who it is. Without
 * it, a provider with an open session gives the same answer again. */
export const OTHER_PERSON = "other";
const AS_SOMEBODY_ELSE = `<p><a href="/auth/login?${OTHER_PERSON}=1">Sign in as somebody else</a></p>`;

const ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escaped = (text: string) =>
  text.replace(/[&<>"']/g, (character) => ENTITIES[character] ?? "");

const GROUPS: Readonly<Record<GroupLack, string>> = {
  missing:
    "Your sign-in named no groups. The provider sends them only when it is set up to.",
  malformed: "Your sign-in named groups in a form this Hub does not read.",
  "too-many":
    "You are in more groups than the provider sends, so this Hub counts none.",
  unmapped: "None of your groups has access to this Hub.",
};

export function refusalPage(
  principalId: string,
  { displayName, email }: ViewerProfile,
  groups: GroupLack | undefined,
): RefusalPage {
  const known = [
    ["Name", displayName],
    ["Email", email],
    ["Your name on this Hub", principalId],
  ].flatMap(([label = "", value]) =>
    value ? [`<dt>${label}</dt><dd>${escaped(value)}</dd>`] : [],
  );
  const body = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>No access</title></head>
<body>
<h1>You have no access to this Hub</h1>
<p>Your company's sign-in worked, but nobody has given you access here.</p>
${groups ? `<p>${GROUPS[groups]}</p>\n` : ""}<dl>${known.join("")}</dl>
<p>Ask the administrator of this Hub for access.</p>
${AS_SOMEBODY_ELSE}
</body>
</html>
`;
  return { status: 403, headers: PAGE_HEADERS, body };
}

/** Why a sign-in ended before the Hub knew who the person is. */
export type SignInProblem = "ended" | "refused" | "failed" | "unavailable";

const PROBLEMS: Readonly<Record<SignInProblem, string>> = {
  ended:
    "This sign-in was used already, took longer than 10 minutes, or began in another browser.",
  refused: "Your company's sign-in did not let you in.",
  failed:
    "This Hub could not check the answer of your company's sign-in. If it happens again, tell the administrator of this Hub.",
  unavailable:
    "Nobody can sign in at the moment. Whoever is signed in already can go on. Try again in a few minutes.",
};

export function signInPage(problem: SignInProblem): RefusalPage {
  const body = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Not signed in</title></head>
<body>
<h1>You are not signed in</h1>
<p>${PROBLEMS[problem]}</p>
<p><a href="/auth/login">Sign in again</a></p>
${problem === "refused" ? `${AS_SOMEBODY_ELSE}\n` : ""}</body>
</html>
`;
  const status = problem === "unavailable" ? 503 : 403;
  return { status, headers: PAGE_HEADERS, body };
}
