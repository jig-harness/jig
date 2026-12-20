import type { PublicationPreview } from "./contract/entry.ts";

/** The bytes the publisher, Hub and browser agree the person reviewed. */
export function publicationPreviewBytes({
  commit,
  title,
  body,
  files,
  protectedFiles,
  diff,
  round,
}: Omit<PublicationPreview, "digest">): Uint8Array<ArrayBuffer> {
  const review: unknown[] = [
    commit,
    title,
    body,
    files,
    protectedFiles,
    diff ?? null,
  ];
  if (round)
    review.push([
      round.prNumber,
      round.headSha,
      round.baseSha,
      round.baseBranch,
      round.patchDigest ?? null,
      round.replies.map(({ threadId, threadRevision, body, resolve }) => [
        threadId,
        threadRevision,
        body,
        resolve,
      ]),
      ...(round.conflict
        ? [
            [
              round.conflict.outside,
              round.conflict.files.map(({ path, side }) => [
                path,
                side ?? null,
              ]),
            ],
          ]
        : []),
    ]);
  return new TextEncoder().encode(JSON.stringify(review));
}

/** Fixed messages that can be shown in Work and recorded in recovery state. */
export const publicationRefusals = {
  "branch-absent": "The approved branch is missing.",
  "branch-moved":
    "The approved branch no longer points to the approved commit.",
  "base-changed": "The approved destination branch changed.",
  "another-pull": "Another pull request uses the approved branch.",
  "push-unproven": "There is no recorded push of the approved commit.",
  "destination-changed":
    "The saved approval does not match this publication's destination.",
} as const;
