/**
 * The vendor's words for a refused sign-in: an expired or revoked login, or
 * none at all. The dispatcher reads them in a session's startup output and
 * transcript, and the drive's quota reader in a pass's transcript, so both
 * read one account fault the same way. Only a recognised phrase is kept,
 * never the rest of the vendor's error.
 */
const SIGN_IN_PHRASES = [
  "API Error: 401",
  "Failed to authenticate",
  "OAuth session expired",
  "Please run /login",
  "Not logged in",
  "Not logged in · Please run /login",
  "Authentication required · Sign in again to continue",
] as const;
export type SignInPhrase = (typeof SIGN_IN_PHRASES)[number];

/** Keep the recognised phrase, never the rest of a vendor error. */
export function signInPhrase(text: string): SignInPhrase | undefined {
  for (const line of text.split(/\r?\n/)) {
    const message = line
      .trim()
      .replace(/^error:\s*/i, "")
      .toLowerCase();
    const phrase = SIGN_IN_PHRASES.find((candidate) => {
      const expected = candidate.toLowerCase();
      if (!message.startsWith(expected)) return false;
      const remainder = message.slice(expected.length);
      if (candidate === "API Error: 401")
        return remainder === "" || /^[\s.:]/.test(remainder);
      if (candidate === "Not logged in · Please run /login")
        return remainder === "" || /^[.:]/.test(remainder);
      return remainder === "" || /^[.:]/.test(remainder);
    });
    if (phrase !== undefined) return phrase;
  }
  return undefined;
}
