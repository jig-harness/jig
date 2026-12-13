/**
 * Resolve a repository's visual icon as a bounded base64 `data:` address for
 * use in multi-repository views (the dispatch dashboard and hub) and
 * repository-scoped pages.
 *
 * Derive-don't-declare: when `repository.icon` is unset in `.config/jig.yaml`,
 * scan the conventional top-level and `public/` paths that web browsers and
 * multi-repo workspaces already recognise, preferring vector SVG (scalable,
 * light/dark adaptive) and falling back to PNG.
 *
 * Every read is contained within the repository root (resolved after following
 * links), capped at 64 KiB, and checked to be valid SVG markup or PNG bytes so
 * an unconfigured or broken path never breaks a tick and can never exfiltrate
 * files outside the repository.
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { isMapping } from "./config-layers.ts";
import { attempt } from "./outcome.ts";
import { isRepoIconDataUrl, MAX_REPO_ICON_BYTES } from "./repo-icon-url.ts";

/**
 * Conventional paths scanned in priority order when `repository.icon` is not
 * declared. Vector SVGs come first so icons scale crisply and adapt to light
 * and dark themes; `apple-touch-icon.png` and standard PNG names follow.
 */
const STANDARD_REPO_ICON_PATHS: readonly string[] = [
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
];

const PNG_MAGIC = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

function isPng(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_MAGIC.length) return false;
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) return false;
  }
  return true;
}

function isSvg(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes).trim();
  return /<svg[\s>]/i.test(text) && /<\/svg\s*>/i.test(text);
}

function realPath(target: string): string | null {
  const result = attempt("stat", "cannot resolve path", () =>
    realpathSync.native(target),
  );
  return result.ok ? result.value : null;
}

function isInsideRoot(rootReal: string, fileReal: string): boolean {
  const rel = relative(rootReal, fileReal);
  return (
    rel !== "" &&
    !rel.startsWith(`..${sep}`) &&
    rel !== ".." &&
    !isAbsolute(rel)
  );
}

function resolveContainedFile(
  repoRoot: string,
  candidate: string,
): string | null {
  const rootReal = realPath(repoRoot);
  if (rootReal === null) return null;
  const fileReal = realPath(resolve(repoRoot, candidate));
  if (fileReal === null || !isInsideRoot(rootReal, fileReal)) return null;
  const stat = attempt("stat", "cannot stat icon", () => lstatSync(fileReal));
  if (!stat.ok || !stat.value.isFile()) return null;
  return stat.value.size > 0 && stat.value.size <= MAX_REPO_ICON_BYTES
    ? fileReal
    : null;
}

function iconMime(ext: ".svg" | ".png", bytes: Uint8Array): string | null {
  if (bytes.length === 0 || bytes.length > MAX_REPO_ICON_BYTES) return null;
  if (ext === ".svg") return isSvg(bytes) ? "image/svg+xml" : null;
  return isPng(bytes) ? "image/png" : null;
}

/**
 * Read a single icon file at `candidate` under `repoRoot` and encode it as a
 * bounded base64 `data:` address, or return `null` when absent, outside the
 * repo, oversized, or not a valid SVG/PNG image.
 */
export function readRepoIconFile(
  repoRoot: string,
  candidate: string,
): string | null {
  if (candidate.trim() === "" || isAbsolute(candidate)) return null;
  const ext = extname(candidate).toLowerCase();
  if (ext !== ".svg" && ext !== ".png") return null;

  const fileReal = resolveContainedFile(repoRoot, candidate);
  if (fileReal === null) return null;

  const read = attempt("read", "cannot read icon", () =>
    readFileSync(fileReal),
  );
  if (!read.ok) return null;
  const bytes = new Uint8Array(
    read.value.buffer,
    read.value.byteOffset,
    read.value.byteLength,
  );
  const mime = iconMime(ext, bytes);
  if (mime === null) return null;

  const uri = `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
  return isRepoIconDataUrl(uri) ? uri : null;
}

/** Extract `repository.icon` when configured as a non-empty string. */
export function configuredRepoIconPath(
  values: Record<string, unknown> | undefined,
): string | null {
  if (!values || !isMapping(values.repository)) return null;
  const raw = values.repository.icon;
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
}

/**
 * Resolve the repository's icon as a `data:` address, or `undefined` when no
 * valid icon is configured or detected.
 *
 * When `repository.icon` is set in `.config/jig.yaml`, only that path is used
 * (an invalid explicit path returns `undefined` rather than silently showing a
 * different file). When unset, `STANDARD_REPO_ICON_PATHS` are tried in order.
 */
export function resolveRepoIcon(
  repoRoot: string,
  values?: Record<string, unknown>,
): string | undefined {
  const configured = configuredRepoIconPath(values);
  if (configured !== null) {
    return readRepoIconFile(repoRoot, configured) ?? undefined;
  }
  for (const rel of STANDARD_REPO_ICON_PATHS) {
    const uri = readRepoIconFile(repoRoot, rel);
    if (uri !== null) return uri;
  }
  return undefined;
}
