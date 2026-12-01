/**
 * Who is asking, as the private-network front tells it, for the act route
 * (`dashboard-acts.ts`). The front (Tailscale Serve) sets two headers on a
 * request it forwards and strips any copy a client sent:
 * `Tailscale-User-Login`, the viewer's tailnet login (absent for a tagged
 * device), and, for the capabilities the route was served with
 * (`tailscale serve --accept-app-caps=<name>`),
 * `Tailscale-App-Capabilities`: a JSON object from each capability's name
 * to the list of values the tailnet's grants give the viewer's device. A
 * value that is not plain ASCII arrives as RFC 2047 encoded words
 * (`=?utf-8?q?…?=`).
 *
 * A login is granted when both hold: it is one `dashboard.acts.logins`
 * lists, compared without case, and the device's grant carries
 * `jig-harness.dev/cap/dashboard` with a value whose `acts` is `true`. The
 * listed login says which person; the capability says the tailnet's policy
 * names the device they act from. The socket is the reason the headers can
 * be believed: only the reader's user and root can open it, so only the
 * front sets them.
 */
import { isRecord } from "../../shared/guards.ts";
import { attempt } from "../../shared/outcome.ts";

/** The capability a tailnet grant gives the devices that may act. */
const ACT_CAPABILITY = "jig-harness.dev/cap/dashboard";

/** What the front says of a request. */
export interface Asker {
  /** The tailnet login, as the front gave it; `null` when it gave none. */
  login: string | null;
  /** The address the front forwarded for (`X-Forwarded-For`); `null` when none. */
  device: string | null;
  /** Whether the device's grant carries the act capability. */
  capable: boolean;
}

/** One RFC 2047 encoded word, in UTF-8, by Q or B encoding. */
const ENCODED_WORD = /=\?utf-8\?([qb])\?([^?]*)\?=/gi;

/** The bytes one encoded word's text stands for. */
function wordBytes(encoding: string, text: string): number[] {
  if (encoding.toLowerCase() === "b") return [...Buffer.from(text, "base64")];
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    const hex = text.slice(i + 1, i + 3);
    if (c === "=" && /^[0-9a-f]{2}$/i.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      i += 2;
    } else bytes.push(c === "_" ? 0x20 : c.charCodeAt(0));
  }
  return bytes;
}

/** A header value with its RFC 2047 encoded words decoded; plain text as it is. The space between two encoded words is not part of the text. */
export function decodeWords(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith("=?")) return value;
  const bytes: number[] = [];
  let rest = trimmed;
  for (const match of trimmed.matchAll(ENCODED_WORD)) {
    bytes.push(...wordBytes(match[1] as string, match[2] as string));
    rest = rest.replace(match[0], "");
  }
  // Anything but the words and the space between them is not one encoded value.
  if (rest.trim() !== "") return value;
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** Whether a `Tailscale-App-Capabilities` value grants the act capability. */
export function grantsActs(header: string | null): boolean {
  if (header === null) return false;
  const read = attempt(
    "malformed",
    "",
    () => JSON.parse(decodeWords(header)) as unknown,
  );
  if (!read.ok || !isRecord(read.value)) return false;
  const values = read.value[ACT_CAPABILITY];
  return (
    Array.isArray(values) &&
    values.some((value) => isRecord(value) && value.acts === true)
  );
}

/** What the front says of `request`. */
export function askerOf(request: Request): Asker {
  const login = request.headers.get("tailscale-user-login");
  return {
    login: login === null || login.trim() === "" ? null : login.trim(),
    device: request.headers.get("x-forwarded-for"),
    capable: grantsActs(request.headers.get("tailscale-app-capabilities")),
  };
}

/** Why `asker` may not act; `null` when its login is listed and its device granted. */
export function ungranted(
  asker: Asker,
  logins: readonly string[],
): string | null {
  if (asker.login === null)
    return "the front named no tailnet login; acts are taken only from a person's own device";
  if (!logins.includes(asker.login.toLowerCase()))
    return `${asker.login} is not in dashboard.acts.logins`;
  if (!asker.capable)
    return `the tailnet grants this device no ${ACT_CAPABILITY} capability with acts: true`;
  return null;
}

/** Why `request` does not come from the dashboard's own page at `origin`; `null` when it does. */
export function crossSite(request: Request, origin: string): string | null {
  if (request.headers.get("origin") !== origin)
    return `an act is taken only from the dashboard's own origin, ${origin}`;
  if (request.headers.get("sec-fetch-site") !== "same-origin")
    return "an act is taken only from a same-origin request (Sec-Fetch-Site: same-origin)";
  return null;
}
