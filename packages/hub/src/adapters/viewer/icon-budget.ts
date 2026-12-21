// Scope: bound the total serialized size of `repoIcons` inside viewer feed
// replies so an icon set can never push a snapshot page or change batch over
// the client's response limit.
import { createHash } from "node:crypto";

/** Maximum serialized UTF-8 byte budget for `repoIcons` in one feed reply (1 MiB). */
export const MAX_REPO_ICONS_BYTES = 1_048_576;
/** Safe payload ceiling for a single feed reply, leaving headroom below 4 MiB. */
export const MAX_FEED_REPLY_BYTES = 3_145_728;

export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function entryBytes(repoId: string, uri: string): number {
  // Account for `"repoId":"uri",` inside the serialized JSON object.
  return (
    Buffer.byteLength(JSON.stringify(repoId), "utf8") +
    Buffer.byteLength(JSON.stringify(uri), "utf8") +
    2
  );
}

/**
 * Select a deterministic subset of icons whose serialized JSON fits within
 * `budgetBytes`. Smaller icons fit first (tie-breaking by `repoId`) so compact
 * vector marks are never crowded out by a few large raster files; repositories
 * left out fall back to their generated badges in the dashboard.
 */
export function boundRepoIcons(
  icons: Readonly<Record<string, string>>,
  budgetBytes = MAX_REPO_ICONS_BYTES,
): Record<string, string> {
  if (budgetBytes < 2) return {};
  const ranked = Object.entries(icons)
    .map(([repoId, uri]) => ({
      repoId,
      uri,
      bytes: entryBytes(repoId, uri),
    }))
    .sort((a, b) => a.bytes - b.bytes || a.repoId.localeCompare(b.repoId));
  const selected: Record<string, string> = {};
  let used = 2;
  for (const { repoId, uri, bytes } of ranked) {
    if (used + bytes > budgetBytes) continue;
    selected[repoId] = uri;
    used += bytes;
  }
  return selected;
}

/** Remaining icon byte budget for a feed reply given its base JSON payload. */
export function iconHeadroom(basePayload: unknown): number {
  return Math.min(
    MAX_REPO_ICONS_BYTES,
    Math.max(0, MAX_FEED_REPLY_BYTES - jsonBytes(basePayload) - 64),
  );
}

export function iconsDigest(
  icons: Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (icons === undefined) return undefined;
  return createHash("sha256")
    .update(
      JSON.stringify(
        Object.entries(icons).sort(([a], [b]) => a.localeCompare(b)),
      ),
    )
    .digest("hex");
}
