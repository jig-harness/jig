// Scope: portable repository-icon contract shared by the Hub reader and the
// Relay browser bundle. Validates bounded SVG/PNG data URIs, raw icon bytes,
// and relative repository icon paths without runtime-specific APIs.

/** Maximum raw byte size of a repository icon file (64 KiB). */
export const MAX_REPO_ICON_BYTES = 65_536;

/**
 * Conventional paths scanned in priority order when `repository.icon` is not
 * declared in `.config/jig.yaml`. Vector SVGs come first so icons scale crisply
 * and adapt to light and dark themes; `apple-touch-icon.png` and standard PNG
 * names follow.
 */
export const STANDARD_REPO_ICON_PATHS = [
  "favicon.svg",
  "public/favicon.svg",
  "apple-touch-icon.png",
  "public/apple-touch-icon.png",
  "favicon.png",
  "public/favicon.png",
  "icon.svg",
  "public/icon.svg",
  "icon.png",
  "public/icon.png",
  "logo.svg",
  "public/logo.svg",
  "logo.png",
  "public/logo.png",
] as const;

const REPO_ICON_URI_PATTERN =
  /^data:image\/(?:svg\+xml|png);base64,([A-Za-z0-9+/]+={0,2})$/;

const PNG_MAGIC = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/** The first chunk a PNG datastream must hold after its signature: `IHDR`. */
const PNG_IHDR_HEAD = new Uint8Array([
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

/** Whether `bytes` begin with a PNG signature and an `IHDR` header chunk. */
export function isPngBytes(bytes: Uint8Array): boolean {
  if (
    bytes.length < PNG_MAGIC.length + PNG_IHDR_HEAD.length ||
    bytes.length > MAX_REPO_ICON_BYTES
  )
    return false;
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) return false;
  }
  for (let i = 0; i < PNG_IHDR_HEAD.length; i += 1) {
    if (bytes[PNG_MAGIC.length + i] !== PNG_IHDR_HEAD[i]) return false;
  }
  return true;
}

/**
 * Whether `bytes` hold a bounded UTF-8 SVG document whose root element is
 * `<svg>` and closes that root (after optional prolog, doctype, or comments).
 */
export function isSvgBytes(bytes: Uint8Array): boolean {
  if (bytes.length === 0 || bytes.length > MAX_REPO_ICON_BYTES) return false;
  if (bytes.includes(0)) return false;
  const text = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes)
    .trim()
    .replace(/^<\?xml[\s\S]*?\?>\s*/i, "")
    .replace(/^<!DOCTYPE[\s\S]*?>\s*/i, "")
    .replace(/^(?:<!--[\s\S]*?-->\s*)+/i, "");
  return (
    /^<svg(?:[\s>]|\/)/i.test(text) &&
    (/<\/svg\s*>$/i.test(text) || /\/\s*>$/i.test(text))
  );
}

/** Media type implied by an icon path's suffix, or null for unsupported types. */
export function repoIconMediaType(
  path: string,
): "image/svg+xml" | "image/png" | null {
  const lower = path.toLowerCase();
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".png")) return "image/png";
  return null;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Normalize a relative `repository.icon` path, or return null when blank,
 * absolute, parent-climbing, containing control characters or backslashes,
 * or naming an unsupported file suffix.
 */
export function normalizeRepoIconPath(candidate: string): string | null {
  const trimmed = candidate.trim();
  if (
    trimmed === "" ||
    trimmed.startsWith("/") ||
    trimmed.includes("\\") ||
    hasControlChar(trimmed)
  )
    return null;
  const parts = trimmed.split("/");
  if (parts.some((part) => part === "" || part === "." || part === ".."))
    return null;
  return repoIconMediaType(trimmed) === null ? null : trimmed;
}

/**
 * Whether `value` is a bounded base64 `data:` URI for an SVG or PNG image
 * (<= 64 KiB decoded), safe to pass to an `<img src>` attribute without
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
