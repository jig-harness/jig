/** Forge identities are case-insensitive; keep the first display spelling. */
export function uniqueLogins(logins: readonly string[]): string[] {
  const identities = new Map<string, string>();
  for (const login of logins)
    if (!identities.has(login.toLowerCase()))
      identities.set(login.toLowerCase(), login);
  return [...identities.values()];
}

/**
 * A GitHub login, as a pattern source without anchors: at most 39
 * characters in all, letters and digits with single hyphens between them
 * (none leading, trailing or doubled), and optionally one underscore and a
 * three-to-eight character alphanumeric short code, the form of an
 * Enterprise Managed User's login (`<handle>_<shortcode>`, such as
 * `mona_acme`). The short code counts toward the 39. No other underscore is
 * taken. The lookahead bounds the length, so whatever follows the login in
 * a larger pattern (`[bot]`, `/`, the end) must not be a login character.
 * A schema that cannot import this module (the audit's configuration
 * schema) spells the same source out.
 */
export const GITHUB_LOGIN_SOURCE =
  "(?=[A-Za-z0-9_-]{1,39}(?![A-Za-z0-9_-]))[A-Za-z0-9](?:-?[A-Za-z0-9])*(?:_[A-Za-z0-9]{3,8})?";

/** Login grammar older Jig releases accepted in persisted forge identities. */
export const LEGACY_GITHUB_LOGIN_SOURCE =
  "[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:_[A-Za-z0-9]{3,8})?";

/** An organization's name, bounded like GitHub's login grammar. */
const ORG_SOURCE =
  "(?=[A-Za-z0-9-]{1,39}(?![A-Za-z0-9-]))[A-Za-z0-9](?:-?[A-Za-z0-9])*";

/** The suffix GitHub gives an App's bot account (`example-bot[bot]`). */
const BOT_SUFFIX_SOURCE = String.raw`(?:\[bot\])?`;

const ABSOLUTE_END = "(?![\\s\\S])";
const USER_LOGIN = new RegExp(`^${GITHUB_LOGIN_SOURCE}${ABSOLUTE_END}`);
const ANY_LOGIN = new RegExp(
  `^${GITHUB_LOGIN_SOURCE}${BOT_SUFFIX_SOURCE}${ABSOLUTE_END}`,
);
const LEGACY_USER_LOGIN = new RegExp(
  `^${LEGACY_GITHUB_LOGIN_SOURCE}${ABSOLUTE_END}`,
);
const LEGACY_ANY_LOGIN = new RegExp(
  `^${LEGACY_GITHUB_LOGIN_SOURCE}${BOT_SUFFIX_SOURCE}${ABSOLUTE_END}`,
);

/**
 * Whether `value` is a bare GitHub login: no `@`, whitespace, slash or other
 * character a login cannot hold. An App's `[bot]` suffix is accepted only
 * with `bot: true`, for a caller that takes bot accounts; a caller that
 * reads only a person's or an owner's login leaves it out. Compare logins
 * without case (`uniqueLogins`).
 */
export function isGithubLogin(
  value: unknown,
  options: { bot?: boolean; legacy?: boolean } = {},
): value is string {
  const pattern = options.legacy
    ? options.bot === true
      ? LEGACY_ANY_LOGIN
      : LEGACY_USER_LOGIN
    : options.bot === true
      ? ANY_LOGIN
      : USER_LOGIN;
  return typeof value === "string" && pattern.test(value);
}

/**
 * A reviewer to request: a login, or `org/team` with an organization's own
 * name (never a managed user's), with or without `@`.
 */
export const REVIEWER = new RegExp(
  `^@?(?:${GITHUB_LOGIN_SOURCE}|${ORG_SOURCE}/[A-Za-z0-9._-]+)${ABSOLUTE_END}`,
);

/** A reviewer as `gh pr create --reviewer` takes it: without the `@`. */
export function reviewerArg(reviewer: string): string {
  return reviewer.replace(/^@/, "");
}
