// Scope: the branch one attempt publishes to. The Hub reserves it with the
// offer and the host pushes to it, so both take the name from here.
import { createHash } from "node:crypto";

/** The branch of an attempt. The host names it, so an agent cannot choose
 * where its work goes, and no two attempts share one. */
export function attemptBranch(workId: string, attempt: number): string {
  const item =
    /:([A-Za-z0-9-]{1,64})$/.exec(workId)?.[1] ??
    createHash("sha256").update(workId).digest("hex").slice(-16);
  return `jig/issue-${item}-${attempt}`;
}

/** The number of the issue whose attempt published this branch, if it is one
 * that the function above names after a numeric GitHub issue. */
export const issueOfBranch = (branch: string): string | undefined =>
  /^jig\/issue-([1-9][0-9]{0,7})-[1-9][0-9]*$/.exec(branch)?.[1];

/** The item ID of the issue whose attempt published this branch, whether
 * numeric (GitHub) or an external tracker ID (Linear). */
export const issueItemOfBranch = (branch: string): string | undefined =>
  /^jig\/issue-([A-Za-z0-9-]{1,64})-[1-9][0-9]*$/.exec(branch)?.[1];
