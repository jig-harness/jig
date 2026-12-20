// Scope: the hidden marks in what a follow-up writes on GitHub. They are made
// from the merge and not from the attempt, so another try finds what an earlier
// one wrote, and a write whose answer was lost is found and never repeated.
import { createHash } from "node:crypto";

const nameOf = (...parts: (string | number)[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);

/** Stands in everything that the follow-ups of this merge write. */
export const followupKey = (repo: string, prNumber: number, mergeSha: string) =>
  `jig:followup ${nameOf(repo, prNumber, mergeSha)}`;

export const commentMark = (key: string) => `<!-- ${key} -->`;

/** One issue is filed for a title. */
export const filedMark = (key: string, title: string) =>
  `<!-- ${key} ${nameOf(title)} -->`;
