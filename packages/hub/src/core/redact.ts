// Scope: the last check over every string a log record carries (design/hub-observability.md,
// "Project before logging"). The logger builds records from closed fields first; this
// scrubber is the second line, so a mistake at one call site still writes nothing
// private. It removes credential shapes, diffs and private local paths, and it
// never keeps free text: a value that is not a bounded token is dropped whole.

const REDACTED = "[redacted]";

/** A bounded token: letters, digits and a few separators, no whitespace, no quotes. */
const TOKEN = /^[A-Za-z0-9._:-]{1,64}$/;

/** A secret shape and what stays of it. */
const SHAPES: readonly (readonly [RegExp, string])[] = [
  // A private key block, whole or cut off.
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    REDACTED,
  ],
  // A diff or a hunk: the rest of the value is file content.
  [/diff --git[\s\S]*/g, REDACTED],
  [/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@[\s\S]*/gm, REDACTED],
  // Cookie headers keep nothing after the name.
  [/\b(?:Set-)?Cookie\s*:[^\r\n]*/gi, `Cookie: ${REDACTED}`],
  // A bearer or basic credential as a header writes it.
  [/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, REDACTED],
  // A named credential assigned a value: password=..., csrf-token: ..., signing_key=...
  [
    /\b(?:password|passwd|passphrase|passcode|pass|pwd|pin|otp|totp|hotp|jwt|hmac|secret|token|api[_-]?key|access[_-]?key|client[_-]?key|signing[_-]?key|private[_-]?key|authorization|x-csrf-token|csrf[_-]?token|xsrf[_-]?token|session[_-]?(?:id|token)|client[_-]?secret)\b\s*[:=]\s*[^\s,;&"']+/gi,
    REDACTED,
  ],
  // Code-host, model-provider and chat tokens by their published prefixes.
  [/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED],
  // A signed JSON Web Token.
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
  // A URL's user and password, before its host.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, `$1${REDACTED}@`],
  // A private local path: a home directory, a root home or a user profile.
  [
    /(?:\/(?:home|Users|root)\/|[A-Za-z]:\\Users\\|~\/)[^\s"'`,;)\]}]*/g,
    REDACTED,
  ],
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A long random-looking run: key material in hex or base64, never a word or a short id. */
const RANDOM_RUN = /[A-Za-z0-9+/_-]{32,}={0,2}/g;

function looksRandom(run: string): boolean {
  if (UUID.test(run)) return false;
  return /[0-9]/.test(run) || (/[a-z]/.test(run) && /[A-Z]/.test(run));
}

/** `text` with every secret shape, diff and private path replaced. */
export function scrub(text: string): string {
  let out = text;
  for (const [shape, replacement] of SHAPES)
    out = out.replace(shape, replacement);
  return out.replace(RANDOM_RUN, (run) => (looksRandom(run) ? REDACTED : run));
}

/**
 * A bounded identifier token carried unchanged: a token the scrubber leaves
 * exactly as it is, or null when it is prose or carries a secret shape.
 */
export function safeIdentifier(value: string): string | null {
  if (!TOKEN.test(value)) return null;
  return scrub(value) === value ? value : null;
}

/**
 * A string as a record may carry it: a bounded token scrubbed of anything secret,
 * or null when it is prose. Free text is never logged verbatim.
 */
export function safeToken(value: string): string | null {
  if (!TOKEN.test(value)) return null;
  const scrubbed = scrub(value);
  return scrubbed === value ? value : REDACTED;
}
