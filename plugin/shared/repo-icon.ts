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
 * Every read is contained within the repository root, and the containment is
 * decided on the open descriptor itself: the candidate is resolved after
 * following links, and then, with its descriptor open, the file the
 * descriptor refers to is resolved from the descriptor and must be inside the
 * root. A directory anywhere in the path — a parent as much as the final
 * component — swapped for a link in any window before that resolution is
 * therefore outside the root and refused rather than followed out of the
 * repository. A platform that exposes no view of an open file's path binds
 * the descriptor's device and inode to those of the path resolved inside the
 * root before the open instead, which a swap can only redirect to another
 * file. The open is nonblocking, so a FIFO put in the path's place is
 * refused by its descriptor's type rather than waited on. Reads are capped
 * at 64 KiB and checked to be valid SVG markup or PNG bytes, so an
 * unconfigured or broken path never breaks a tick and can never exfiltrate
 * files outside the repository.
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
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

/**
 * The first chunk a PNG datastream must hold after its signature: the
 * `IHDR` header chunk, as its length (13) and type name. A file that stops
 * at the signature has no header and no pixels.
 */
const PNG_IHDR_HEAD = new Uint8Array([
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function isPng(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_MAGIC.length + PNG_IHDR_HEAD.length) return false;
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) return false;
  }
  for (let i = 0; i < PNG_IHDR_HEAD.length; i += 1) {
    if (bytes[PNG_MAGIC.length + i] !== PNG_IHDR_HEAD[i]) return false;
  }
  return true;
}

/**
 * Whether the decoded text is an SVG document: its root element is an
 * `<svg>` (after any XML prolog, doctype or leading comments) and it closes
 * that root. Text that merely mentions the tags (an HTML page holding an
 * inline SVG, a comment) is not an icon.
 */
function isSvg(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  const text = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes)
    .trim()
    // Leading prologs, doctypes and comments may precede the root element.
    .replace(/^<\?xml[\s\S]*?\?>\s*/i, "")
    .replace(/^<!DOCTYPE[\s\S]*?>\s*/i, "")
    .replace(/^(?:<!--[\s\S]*?-->\s*)+/i, "");
  return (
    /^<svg[\s>]/i.test(text) &&
    (/<\/svg\s*>$/i.test(text) || /\/\s*>$/i.test(text))
  );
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

/** A candidate resolved under its repository root, both canonical. */
interface ContainedCandidate {
  rootReal: string;
  fileReal: string;
  /** The identity the contained path had before the open. */
  stat: Stats;
}

/**
 * The candidate's real path inside the root, refused here when it is absent,
 * outside, not a regular file or too large — the cheap refusal ahead of the
 * open, whose containment the read re-establishes.
 */
function resolveContainedFile(
  repoRoot: string,
  candidate: string,
): ContainedCandidate | null {
  const rootReal = realPath(repoRoot);
  if (rootReal === null) return null;
  const fileReal = realPath(resolve(repoRoot, candidate));
  if (fileReal === null || !isInsideRoot(rootReal, fileReal)) return null;
  const stat = attempt("stat", "cannot stat icon", () => lstatSync(fileReal));
  if (!stat.ok || !stat.value.isFile()) return null;
  return stat.value.size > 0 && stat.value.size <= MAX_REPO_ICON_BYTES
    ? { rootReal, fileReal, stat: stat.value }
    : null;
}

/**
 * Open the icon without following a link that took the final component's
 * place since the containment above resolved `fileReal`, and without waiting
 * for a writer where the path now names a FIFO, or `null`. A link that took
 * a parent component's place is followed here and refused by the check after
 * the open, which resolves the descriptor's own file.
 */
function openContained(fileReal: string): number | null {
  const attempted = attempt("open", "cannot open icon", () =>
    openSync(
      fileReal,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    ),
  );
  return attempted.ok ? attempted.value : null;
}

/**
 * The path an open descriptor refers to, resolved from the descriptor itself
 * rather than from a pathname, so the platform's view of the open file
 * cannot be redirected by a directory swapped on a path after the open; or
 * `null` where the platform exposes no such view.
 */
function descriptorPath(fd: number): string | null {
  for (const view of ["/proc/self/fd", "/dev/fd"]) {
    const resolved = realPath(`${view}/${fd}`);
    if (resolved !== null) return resolved;
  }
  return null;
}

/**
 * Whether the open descriptor is the regular file inside `rootReal` that the
 * containment above decided on, within the size bound — authorized while it
 * is open, never by a pathname resolved after the open. Where the platform
 * resolves a descriptor's own path, that path must be inside the root. Where
 * it exposes no such view, the descriptor's device and inode must be the
 * ones the contained path had before the open: a swap can redirect that
 * path only to another or an outside file, never to the descriptor's file,
 * so the read stays bound to the file that was verified inside.
 */
function stillOneRegularFile(
  opened: ReturnType<typeof fstatSync>,
  rootReal: string,
  candidate: ContainedCandidate,
  fd: number,
): boolean {
  if (!opened.isFile() || opened.size <= 0) return false;
  if (opened.size > MAX_REPO_ICON_BYTES) return false;
  const fromDescriptor = descriptorPath(fd);
  if (fromDescriptor !== null) return isInsideRoot(rootReal, fromDescriptor);
  return (
    candidate.stat.isFile() &&
    candidate.stat.dev === opened.dev &&
    candidate.stat.ino === opened.ino
  );
}

/**
 * Read through the descriptor, stopping one byte past the bound so a file
 * that grows mid-read is refused rather than fully allocated.
 */
function readBounded(fd: number): Uint8Array | null {
  const buffer = Buffer.alloc(MAX_REPO_ICON_BYTES + 1);
  let filled = 0;
  for (;;) {
    const read = readSync(fd, buffer, filled, buffer.length - filled, null);
    if (read === 0) break;
    filled += read;
    if (filled >= buffer.length) return null;
  }
  return filled === 0 ? null : buffer.subarray(0, filled);
}

/**
 * Read the icon file through one descriptor, so the checks describe the file
 * that is actually read rather than a path that could change underneath.
 * The hooks are for tests: `beforeOpen` runs inside the window between the
 * containment resolution and the open, which is where the path can change,
 * and `afterOpen` runs between the open and the check, which is where a path
 * put back inside could otherwise hide the file the open followed.
 */
function readContainedBytes(
  candidate: ContainedCandidate,
  hooks: RepoIconReadHooks,
): Uint8Array | null {
  hooks.beforeOpen?.(candidate.fileReal);
  const fd = openContained(candidate.fileReal);
  if (fd === null) return null;
  try {
    hooks.afterOpen?.(candidate.fileReal);
    return stillOneRegularFile(fstatSync(fd), candidate.rootReal, candidate, fd)
      ? readBounded(fd)
      : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function iconMime(ext: ".svg" | ".png", bytes: Uint8Array): string | null {
  if (bytes.length === 0 || bytes.length > MAX_REPO_ICON_BYTES) return null;
  if (ext === ".svg") return isSvg(bytes) ? "image/svg+xml" : null;
  return isPng(bytes) ? "image/png" : null;
}

/**
 * A hook into one icon read. `beforeOpen` is for tests: it runs after the
 * containment resolution and before the open, so a test can put a link in the
 * path's place inside that window. `afterOpen` is for tests too: it runs
 * after the open and before the check, so a test can put the path back where
 * it was and show that the read is still decided on the descriptor.
 */
export interface RepoIconReadHooks {
  beforeOpen?: (fileReal: string) => void;
  afterOpen?: (fileReal: string) => void;
}

/**
 * Read a single icon file at `candidate` under `repoRoot` and encode it as a
 * bounded base64 `data:` address, or return `null` when absent, outside the
 * repo, oversized, or not a valid SVG/PNG image.
 */
export function readRepoIconFile(
  repoRoot: string,
  candidate: string,
  hooks: RepoIconReadHooks = {},
): string | null {
  if (candidate.trim() === "" || isAbsolute(candidate)) return null;
  // A parent segment makes the path opaque to the reader and the audit's
  // fit check; refuse it rather than resolve it, even when it stays inside.
  if (candidate.split(/[\\/]/).includes("..")) return null;
  const ext = extname(candidate).toLowerCase();
  if (ext !== ".svg" && ext !== ".png") return null;

  const resolved = resolveContainedFile(repoRoot, candidate);
  if (resolved === null) return null;

  const bytes = readContainedBytes(resolved, hooks);
  if (bytes === null) return null;
  const mime = iconMime(ext, bytes);
  if (mime === null) return null;

  const uri = `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
  return isRepoIconDataUrl(uri) ? uri : null;
}

/**
 * Extract `repository.icon` from configuration values.
 *
 * `undefined` — no `repository.icon` is declared, so the conventional paths
 * are scanned. `null` — an icon is declared but malformed (a blank string or
 * a non-string value), so the repository shows no icon rather than silently
 * falling back to a conventional file. A string — the declared path.
 */
export function configuredRepoIconPath(
  values: Record<string, unknown> | undefined,
): string | null | undefined {
  if (!values || !isMapping(values.repository)) return undefined;
  const raw = values.repository.icon;
  // Null reads as not set, the way every configuration field does.
  if (raw === undefined || raw === null) return undefined;
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
}

/**
 * Resolve the repository's icon as a `data:` address, or `undefined` when no
 * valid icon is configured or detected.
 *
 * When `repository.icon` is declared in `.config/jig.yaml`, only that path is
 * used: an invalid explicit path — or a malformed declaration — returns
 * `undefined` rather than silently showing a different file. When it is not
 * declared, `STANDARD_REPO_ICON_PATHS` are tried in order.
 */
export function resolveRepoIcon(
  repoRoot: string,
  values?: Record<string, unknown>,
): string | undefined {
  const configured = configuredRepoIconPath(values);
  if (configured === null) return undefined;
  if (configured !== undefined) {
    return readRepoIconFile(repoRoot, configured) ?? undefined;
  }
  for (const rel of STANDARD_REPO_ICON_PATHS) {
    const uri = readRepoIconFile(repoRoot, rel);
    if (uri !== null) return uri;
  }
  return undefined;
}
