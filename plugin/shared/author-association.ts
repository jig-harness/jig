/**
 * What GitHub's `author_association` says about a comment's author.
 * Portable: the hub's core reads it.
 *
 * An association is a hint about the author, never proof of repository
 * write access: an organization member or a collaborator can hold read
 * access only. A decision that trusts a comment's content (an answer, a
 * claim, a ledger) reads the author's permission through
 * `trusted-authors.ts`; this module serves readers that only weigh a
 * comment, such as how soon to read a pull request again.
 */
export const VOUCHED_ASSOCIATIONS: ReadonlySet<string> = new Set([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
]);
