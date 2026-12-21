// Scope: the hidden mark that says which Hub's publisher opened a pull request.
// It proves nothing: anyone who may edit the pull request can write one. It
// lets a second Hub, and a person's local run, notice a Hub that they could not
// know of. The publisher writes it, and the Hub and the harness look for it.
import { issueItemOfBranch } from "./attempt-branch.ts";

export const hubMark = (instanceId: string): string =>
  `<!-- jig:hub ${instanceId} -->`;

/** The Hub that opened a pull request from this branch of the repository
 * itself. The publisher writes its mark last, so the last one counts, whatever
 * an agent put into the text before it. */
export function hubOfPull(branch: unknown, body: unknown): string | undefined {
  if (typeof branch !== "string" || typeof body !== "string") return undefined;
  if (issueItemOfBranch(branch) === undefined) return undefined;
  return [...body.matchAll(/<!-- jig:hub ([A-Za-z0-9._-]{1,128}) -->/g)].at(
    -1,
  )?.[1];
}
