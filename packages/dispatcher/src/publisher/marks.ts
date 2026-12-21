// Scope: the hidden marks in what a follow-up writes on GitHub. They are made
// from the merge and not from the attempt, so another try finds what an earlier
// one wrote, and a write whose answer was lost is found and never repeated.
// They need a secret of this host, so nobody can leave one in advance.
import { createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { hubMark } from "@jig/protocol/hub-mark";
import { readPrivate, writePrivate } from "../private-file.ts";

export interface Marks {
  /** Stands in everything that the follow-ups of this merge write. */
  readonly key: string;
  readonly comment: string;
  /** One issue is filed for a title. */
  readonly filed: (title: string) => string;
}

function markName(directory: string, scope: readonly (string | number)[]) {
  const path = join(directory, "mark-secret");
  let secret = readPrivate(path);
  if (!secret) {
    secret = randomBytes(32).toString("hex");
    writePrivate(path, secret);
  }
  return (...parts: (string | number)[]) =>
    createHmac("sha256", secret)
      .update(JSON.stringify([...scope, ...parts]))
      .digest("hex")
      .slice(0, 32);
}

/** What a pull request ends with: the mark that finds it again, and the Hub it
 * was opened for. */
export const pullMark = (
  directory: string,
  publicationId: string,
  instanceId: string,
) =>
  `<!-- jig:publication ${markName(directory, ["pr-open", publicationId])()} -->\n${hubMark(instanceId)}`;

/** The marks of one merge, under the secret in the publisher's directory. */
export function marksOf(
  directory: string,
  repo: string,
  prNumber: number,
  mergeSha: string,
): Marks {
  const nameOf = markName(directory, [repo, prNumber, mergeSha]);
  const key = `jig:followup ${nameOf()}`;
  return {
    key,
    comment: `<!-- ${key} -->`,
    filed: (title) => `<!-- ${key} ${nameOf(title)} -->`,
  };
}
