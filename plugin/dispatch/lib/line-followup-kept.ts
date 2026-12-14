/**
 * The line after a tick that read a repository but could not read its pull
 * requests (the forge's rate limit was spent, say). Its follow-up needs come
 * from the merged pull requests the tick lists, so such a tick plans none and
 * the repository's part of the line would carry none: every follow-up need
 * would leave, close after a second such tick and open again, framed anew, in
 * the next tick that reads. The needs of the stage `followup` the line before
 * held for that repository stay as they were, with their time, reason and
 * decisions, until a tick that reads the pull requests no longer plans them,
 * its pull request's follow-up starts, or a person answers them.
 */
import type { LineNeed, LineSnapshot } from "./dashboard-contract.ts";

/** Whether two needs are the same need: one repository, stage, target and cause. */
const sameNeed = (a: LineNeed, b: LineNeed): boolean =>
  a.repo === b.repo &&
  a.stage === b.stage &&
  a.target === b.target &&
  a.cause === b.cause;

/**
 * `line`, with each repository of `unread` (slugs the tick read whose pull
 * requests did not read) holding the follow-up needs of `before` that `line`
 * does not already hold. Everything else is `line`'s own.
 */
export function keepFollowupNeeds(
  line: LineSnapshot,
  before: LineSnapshot | null,
  unread: ReadonlySet<string>,
): LineSnapshot {
  if (before === null || unread.size === 0) return line;
  const kept = before.needs.filter(
    (n) =>
      n.stage === "followup" &&
      unread.has(n.repo) &&
      !line.needs.some((now) => sameNeed(now, n)),
  );
  return kept.length === 0
    ? line
    : { ...line, needs: [...line.needs, ...kept] };
}
