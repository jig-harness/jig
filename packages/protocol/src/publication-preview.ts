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
      ...(round.outsideConflictFiles ? [round.outsideConflictFiles] : []),
    ]);
  return new TextEncoder().encode(JSON.stringify(review));
}
