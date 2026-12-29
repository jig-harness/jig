/**
 * Portable validation for repository icon `data:` URIs.
 *
 * Shared between the host-side icon loader (`repo-icon.ts`), the state
 * database validator (`line-store.ts`), and the dashboard browser bundle
 * (`dashboard/src/`), so it uses no runtime-specific modules or globals.
 */

/** Maximum raw byte size of a repository icon file (64 KiB). */
export const MAX_REPO_ICON_BYTES = 65_536;

const REPO_ICON_URI_PATTERN =
  /^data:image\/(?:svg\+xml|png);base64,([A-Za-z0-9+/]+={0,2})$/;

/**
 * Whether `value` is a bounded base64 `data:` URI for an SVG or PNG image
 * (≤ 64 KiB decoded), safe to pass to an `<img src>` attribute without
 * executing scripts or reaching external origins.
 */
export function isRepoIconDataUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = REPO_ICON_URI_PATTERN.exec(value);
  if (match === null) return false;
  const payload = match[1];
  if (payload === undefined || payload.length === 0 || payload.length % 4 !== 0)
    return false;
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  const decodedBytes = (payload.length / 4) * 3 - padding;
  return decodedBytes > 0 && decodedBytes <= MAX_REPO_ICON_BYTES;
}
