/**
 * Path confinement, cryptographic Git object verification, TOCTOU-safe local
 * file reading (without following symlinks) and static import discovery for
 * check programs.
 */
import { createHash } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import { errnoCode } from "../../../plugin/shared/errors.ts";
import { ok } from "../../../plugin/shared/outcome.ts";
import { sha256 } from "../canonical.ts";
import { type ResolveOutcome, resolveFailed } from "./types.ts";

/** Maximum bytes read for any single procedure asset (2 MiB). */
export const MAX_ASSET_BYTES = 2 * 1024 * 1024;
const MAX_SEGMENT_BYTES = 255;

const CONTROL_OR_BACKSLASH = /[\p{Cc}\\]/u;
const WINDOWS_DRIVE = /^[A-Za-z]:/;

/** JS/TS source extensions supported and statically scanned for Bun check programs. */
export const SCANNED_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ts",
  ".mts",
  ".cts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
]);

function hasUnsafePathChars(raw: string): boolean {
  return (
    raw.startsWith("/") ||
    raw.startsWith("~") ||
    WINDOWS_DRIVE.test(raw) ||
    raw.includes("\0") ||
    raw.includes("`") ||
    CONTROL_OR_BACKSLASH.test(raw)
  );
}

function validateRelativeSegments(
  raw: unknown,
  field: string,
  location: string,
  options: { maxLength?: number; checkSegmentBytes: boolean; label: string },
): ResolveOutcome<string> {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    (options.maxLength !== undefined && raw.length > options.maxLength)
  ) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must be a non-empty ${options.label}`,
      { field, location },
    );
  }
  if (hasUnsafePathChars(raw)) {
    return resolveFailed(
      "path-escape",
      `${field} in ${location} must be a safe ${options.label} (${JSON.stringify(raw)})`,
      { field, location },
    );
  }
  for (const segment of raw.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      return resolveFailed(
        "path-escape",
        `${field} in ${location} must not contain empty, '.' or '..' segments (${JSON.stringify(raw)})`,
        { field, location },
      );
    }
    if (
      options.checkSegmentBytes &&
      Buffer.byteLength(segment) > MAX_SEGMENT_BYTES
    ) {
      return resolveFailed(
        "path-escape",
        `${field} in ${location} has a path segment exceeding ${MAX_SEGMENT_BYTES} bytes`,
        { field, location },
      );
    }
  }
  return ok(raw);
}

/** Validate a package-relative file path. */
export function validateSafeRelativePath(
  raw: unknown,
  field: string,
  location: string,
): ResolveOutcome<string> {
  return validateRelativeSegments(raw, field, location, {
    checkSegmentBytes: true,
    label: "relative path",
  });
}

/** Validate a repository-relative glob/path pattern. */
export function validateRepoPathPattern(
  raw: unknown,
  field: string,
  location: string,
): ResolveOutcome<string> {
  return validateRelativeSegments(raw, field, location, {
    maxLength: 512,
    checkSegmentBytes: false,
    label: "path pattern",
  });
}

/** Resolve a relative import specifier against `fromFile` inside a package root. */
export function resolvePackageImport(
  fromFile: string,
  specifier: string,
  field: string,
  location: string,
): ResolveOutcome<string> {
  if (hasUnsafePathChars(specifier)) {
    return resolveFailed(
      "path-escape",
      `import ${JSON.stringify(specifier)} from ${fromFile} escapes the package`,
      { field, location },
    );
  }
  const baseDir = posix.dirname(fromFile);
  const joined = posix.normalize(
    baseDir === "." ? specifier : `${baseDir}/${specifier}`,
  );
  if (joined === "." || joined === ".." || joined.startsWith("../")) {
    return resolveFailed(
      "path-escape",
      `import ${JSON.stringify(specifier)} from ${fromFile} escapes the package root`,
      { field, location },
    );
  }
  return validateSafeRelativePath(joined, field, location);
}

/** Compute the Git object identifier (`sha1` or `sha256`) for raw uncompressed Git object bytes. */
export function gitObjectId(
  type: "commit" | "tree" | "blob",
  content: Uint8Array,
  algorithm: "sha1" | "sha256",
): string {
  const header = Buffer.from(`${type} ${content.byteLength}\0`, "ascii");
  return createHash(algorithm).update(header).update(content).digest("hex");
}

/** One entry parsed from a raw binary Git tree object. */
export interface GitTreeEntry {
  mode: string;
  name: string;
  oid: string;
}

/** Parse a raw binary Git tree object (`<mode> <name>\0<oid-bytes>`). */
export function parseGitTree(
  bytes: Uint8Array,
  oidBytes: 20 | 32,
  location: string,
): ResolveOutcome<readonly GitTreeEntry[]> {
  const entries: GitTreeEntry[] = [];
  const buf = Buffer.from(bytes);
  let offset = 0;

  while (offset < buf.length) {
    const space = buf.indexOf(0x20, offset);
    if (space === -1) {
      return resolveFailed(
        "tampered",
        `${location}: malformed Git tree entry`,
        {
          location,
        },
      );
    }
    const mode = buf.subarray(offset, space).toString("ascii");
    const nul = buf.indexOf(0x00, space + 1);
    if (nul === -1 || nul + 1 + oidBytes > buf.length) {
      return resolveFailed(
        "tampered",
        `${location}: truncated Git tree entry`,
        {
          location,
        },
      );
    }
    const name = buf.subarray(space + 1, nul).toString("utf8");
    const oid = buf.subarray(nul + 1, nul + 1 + oidBytes).toString("hex");
    entries.push({ mode, name, oid });
    offset = nul + 1 + oidBytes;
  }
  return ok(entries);
}

/** Safe `lstatSync` wrapper that converts non-ENOENT OS errors to `ResolveOutcome`. */
export function safeLstat(
  target: string,
  field: string | undefined,
  location: string,
): ResolveOutcome<BigIntStats | undefined> {
  try {
    return ok(lstatSync(target, { throwIfNoEntry: false, bigint: true }));
  } catch (error) {
    return resolveFailed("unreadable", `${location}: could not inspect path`, {
      field,
      location,
      cause: error,
    });
  }
}

function walkConfinedSegments(
  realRoot: string,
  relPath: string,
  field: string,
  location: string,
): ResolveOutcome<{ path: string; stat: BigIntStats }> {
  const segments = relPath.split("/");
  let current = realRoot;
  let lastStat: BigIntStats | undefined;
  for (let i = 0; i < segments.length; i++) {
    current = resolve(current, segments[i] ?? "");
    const rel = relative(realRoot, current);
    if (
      rel === "" ||
      rel === ".." ||
      rel.startsWith(`..${sep}`) ||
      isAbsolute(rel)
    ) {
      return resolveFailed(
        "path-escape",
        `${field} in ${location} escapes its root directory`,
        { field, location },
      );
    }
    const inspected = safeLstat(current, field, location);
    if (!inspected.ok) return inspected;
    const stat = inspected.value;
    if (stat === undefined) {
      return resolveFailed(
        "missing-file",
        `${field} in ${location} references missing file ${JSON.stringify(relPath)}`,
        { field, location },
      );
    }
    if (stat.isSymbolicLink()) {
      return resolveFailed(
        "symlink-refused",
        `${field} in ${location} traverses a symbolic link at ${JSON.stringify(segments.slice(0, i + 1).join("/"))}`,
        { field, location },
      );
    }
    if (i < segments.length - 1 && !stat.isDirectory()) {
      return resolveFailed(
        "missing-file",
        `${field} in ${location} has a non-directory path component`,
        { field, location },
      );
    }
    lastStat = stat;
  }
  return lastStat === undefined
    ? resolveFailed("missing-file", `${field} in ${location} was not found`, {
        field,
        location,
      })
    : ok({ path: current, stat: lastStat });
}

const READ_CHUNK_BYTES = 64 * 1024;

function readBoundedFd(
  fd: number,
  maxBytes: number,
  field: string | undefined,
  location: string,
): ResolveOutcome<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const scratch = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes + 1));
  while (true) {
    const remaining = maxBytes + 1 - total;
    const toRead = Math.min(scratch.byteLength, remaining);
    const n = readSync(fd, scratch, 0, toRead, null);
    if (n === 0) break;
    total += n;
    if (total > maxBytes) {
      return resolveFailed(
        "unreadable",
        `${location} exceeded the ${maxBytes}-byte limit while reading`,
        { field, location },
      );
    }
    chunks.push(new Uint8Array(scratch.subarray(0, n)));
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return ok(out);
}

/**
 * Open a regular file with `O_NONBLOCK | O_NOFOLLOW`, verify its type, link
 * count (no hardlinks), size bound and optional expected `(dev, ino)` identity,
 * and return bounded bytes.
 */
export function readRegularFileNoFollow(
  filePath: string,
  field: string | undefined,
  location: string,
  maxBytes: number,
  verifyAfterOpen?: (opened: {
    dev: bigint;
    ino: bigint;
  }) => ResolveOutcome<true>,
): ResolveOutcome<Uint8Array> {
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = openSync(
      filePath,
      constants.O_RDONLY | constants.O_NONBLOCK | noFollow,
    );
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ELOOP") {
      return resolveFailed(
        "symlink-refused",
        `${location} is a symbolic link`,
        {
          field,
          location,
          cause: error,
        },
      );
    }
    return resolveFailed(
      code === "ENOENT" ? "missing-file" : "unreadable",
      `${location} could not be opened`,
      { field, location, cause: error },
    );
  }

  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) {
      return resolveFailed(
        "invalid-type",
        `${location} is not a regular file`,
        {
          field,
          location,
        },
      );
    }
    if (stat.nlink > 1n) {
      return resolveFailed("symlink-refused", `${location} is a hard link`, {
        field,
        location,
      });
    }
    if (stat.size > BigInt(maxBytes)) {
      return resolveFailed(
        "unreadable",
        `${location} exceeds the ${maxBytes}-byte limit`,
        { field, location },
      );
    }
    if (verifyAfterOpen !== undefined) {
      const checked = verifyAfterOpen({ dev: stat.dev, ino: stat.ino });
      if (!checked.ok) return checked;
    }
    return readBoundedFd(fd, maxBytes, field, location);
  } catch (error) {
    return resolveFailed("unreadable", `${location} could not be read`, {
      field,
      location,
      cause: error,
    });
  } finally {
    closeSync(fd);
  }
}

/** Safely read a regular file strictly inside `rootDir` without following symlinks or TOCTOU swaps. */
export function readConfinedLocalFile(
  rootDir: string,
  relativePath: string,
  field: string,
  location: string,
  maxBytes: number = MAX_ASSET_BYTES,
): ResolveOutcome<{ path: string; bytes: Uint8Array; sha256: string }> {
  const validPath = validateSafeRelativePath(relativePath, field, location);
  if (!validPath.ok) return validPath;

  let realRoot: string;
  try {
    realRoot = realpathSync(rootDir);
  } catch (error) {
    return resolveFailed(
      "unreadable",
      `${location}: trusted root directory cannot be resolved`,
      { field, location, cause: error },
    );
  }

  const before = walkConfinedSegments(
    realRoot,
    validPath.value,
    field,
    location,
  );
  if (!before.ok) return before;

  const bytes = readRegularFileNoFollow(
    before.value.path,
    field,
    `${field} in ${location} (${validPath.value})`,
    maxBytes,
    (opened) => {
      // Re-walk every segment without following symlinks and confirm the opened fd matches the confined inode.
      const after = walkConfinedSegments(
        realRoot,
        validPath.value,
        field,
        location,
      );
      if (!after.ok) return after;
      const same =
        after.value.stat.dev === opened.dev &&
        after.value.stat.ino === opened.ino;
      return same
        ? ok(true)
        : resolveFailed(
            "tampered",
            `${field} in ${location} changed while being opened`,
            { field, location },
          );
    },
  );
  return bytes.ok
    ? ok({
        path: validPath.value,
        bytes: bytes.value,
        sha256: sha256(bytes.value),
      })
    : bytes;
}

const ALLOWED_BUILTIN_PREFIXES = ["node:", "bun:"] as const;

function loaderForExtension(ext: string): "ts" | "tsx" | "js" | "jsx" {
  if (ext === ".tsx") return "tsx";
  if (ext === ".jsx") return "jsx";
  return ext.endsWith("ts") ? "ts" : "js";
}

function classifyImportSpecifier(
  filePath: string,
  specifier: string,
  field: string,
  location: string,
): ResolveOutcome<string | null> {
  if (ALLOWED_BUILTIN_PREFIXES.some((prefix) => specifier.startsWith(prefix))) {
    return ok(null);
  }
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    return resolvePackageImport(filePath, specifier, field, location);
  }
  if (
    specifier.startsWith("/") ||
    specifier.includes("://") ||
    specifier.startsWith("file:")
  ) {
    return resolveFailed(
      "path-escape",
      `${field} in ${location}: ${filePath} imports forbidden path ${JSON.stringify(specifier)}`,
      { field, location },
    );
  }
  return resolveFailed(
    "unauthorized",
    `${field} in ${location}: ${filePath} imports external package ${JSON.stringify(specifier)}, which is not allowed in isolated checks`,
    { field, location },
  );
}

/** Scan static import/export/require specifiers of a JS/TS/JSX/TSX file without executing it. */
export function scanStaticImports(
  filePath: string,
  bytes: Uint8Array,
  field: string,
  location: string,
): ResolveOutcome<readonly string[]> {
  const ext = posix.extname(filePath).toLowerCase();
  if (!SCANNED_SOURCE_EXTENSIONS.has(ext)) return ok([]);

  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location}: ${filePath} is not valid UTF-8`,
      { field, location, cause: error },
    );
  }

  let scanned: ReturnType<Bun.Transpiler["scanImports"]>;
  try {
    scanned = new Bun.Transpiler({
      loader: loaderForExtension(ext),
    }).scanImports(source);
  } catch (error) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location}: could not parse imports in ${filePath}`,
      { field, location, cause: error },
    );
  }

  const resolved: string[] = [];
  for (const item of scanned) {
    const target = classifyImportSpecifier(
      filePath,
      item.path,
      field,
      location,
    );
    if (!target.ok) return target;
    if (target.value !== null) resolved.push(target.value);
  }
  return ok(resolved);
}
