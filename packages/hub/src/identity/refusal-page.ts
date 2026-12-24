// Scope: what a person sees whose sign-in the provider verified and this Hub
// gives nothing: who they are here, so an administrator can find them at the
// provider, and why their groups gave nothing. It is plain HTML with no script,
// and every word from the provider is text.
import type { GroupProblem } from "../core/viewer/group-access.ts";
import type { ViewerProfile } from "../storage/viewers.ts";

export interface RefusalPage {
  readonly status: 403;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

const HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "X-Content-Type-Options": "nosniff",
};

const ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escaped = (text: string) =>
  text.replace(/[&<>"']/g, (character) => ENTITIES[character] ?? "");

const GROUPS: Readonly<Record<GroupProblem | "unmapped", string>> = {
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
  groups: GroupProblem | "unmapped" | undefined,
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
</body>
</html>
`;
  return { status: 403, headers: HEADERS, body };
}
