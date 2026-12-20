import type { PublicationPreview } from "./contract/entry.ts";

/** The bytes the publisher, Hub and browser agree the person reviewed. */
export function publicationPreviewBytes({
  commit,
  title,
  body,
  files,
  protectedFiles,
  diff,
}: Omit<PublicationPreview, "digest">): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    JSON.stringify([commit, title, body, files, protectedFiles, diff ?? null]),
  );
}
