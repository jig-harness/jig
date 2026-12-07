/**
 * The comment authors whose answers count. A pull request comment is
 * world-writable: anyone who can read a finding can post its outcome token
 * and marker themselves. GitHub's `author_association` (`authorAssociation`
 * in GraphQL) is computed server-side and cannot be spoofed by comment
 * content, so only an author it vouches for as having write access to the
 * repository is trusted.
 *
 * Every script that decides whether a comment answers a finding reads this
 * one set; a second copy would drift.
 */
export const TRUSTED_ASSOCIATIONS = new Set([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
]);

/**
 * Whether `login` names a bot account: GitHub appends `[bot]` to an App's
 * login. A bot's `author_association` is `NONE` for every reader, so a rule
 * that trusts associations alone reads a bot's comment as untrusted; one that
 * has to judge an author without knowing its own identity asks this beside the
 * association.
 */
export function isBotAuthor(login: string | null | undefined): boolean {
  return typeof login === "string" && login.endsWith("[bot]");
}

/**
 * Whether a record's comment counts: written by `self`, the forge login the
 * reading script is signed in as (`null` when it does not know it), or by an
 * author the forge vouches for. The drive ledger and every claim on the
 * forge (`records/forge-claims.ts`) are read through this one rule.
 */
export function isTrustedAuthor(
  login: string,
  association: string,
  self: string | null,
): boolean {
  return (
    (self !== null && self !== "" && login === self) ||
    TRUSTED_ASSOCIATIONS.has(association)
  );
}
