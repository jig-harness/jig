/**
 * Path confinement, cryptographic Git object verification, safe local file
 * reading (without following symlinks) and static import discovery for check
 * programs.
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { posix, relative, resolve, sep } from "node:path";
import { ok } from "../../../plugin/shared/outcome.ts";
import { sha256 } from "../canonical.ts";
import { type ResolveOutcome, resolveFailed } from "./types.ts";

/** Maximum bytes read for any single procedure asset (2 MiB). */
export const MAX_ASSET_BYTES = 2 * 1024 * 1024;
const MAX_SEGMENT_BYTES = 255;

const CONTROL_OR_BACKSLASH = /[\p{Cc}\\]/u;
const WINDOWS_DRIVE = /^[A-Za-z]:/;

function hasUnsafePathChars(raw: string): boolean {
  return (
    raw.startsWith("/") ||
    raw.startsWith("~") ||
    WINDOWS_DRIVE.test(raw) ||
    raw.includes("\0") ||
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

function walkConfinedSegments(
  realRoot: string,
  relPath: string,
  field: string,
  location: string,
): ResolveOutcome<string> {
  const segments = relPath.split("/");
  let current = realRoot;
  for (let i = 0; i < segments.length; i++) {
    current = resolve(current, segments[i] ?? "");
    const rel = relative(realRoot, current);
    if (rel === "" || rel.startsWith("..") || rel.includes(`..${sep}`)) {
      return resolveFailed(
        "path-escape",
        `${field} in ${location} escapes its root directory`,
        { field, location },
      );
    }
    const stat = lstatSync(current, { throwIfNoEntry: false });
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
  }
  return ok(current);
}

function readOpenedFile(
  fd: number,
  realRoot: string,
  fullPath: string,
  relPath: string,
  field: string,
  location: string,
  maxBytes: number,
): ResolveOutcome<{ path: string; bytes: Uint8Array; sha256: string }> {
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return resolveFailed(
        "invalid-type",
        `${field} in ${location} is not a regular file (${relPath})`,
        { field, location },
      );
    }
    if (stat.size > maxBytes) {
      return resolveFailed(
        "unreadable",
        `${field} in ${location} exceeds the ${maxBytes}-byte asset limit`,
        { field, location },
      );
    }
    const realRel = relative(realRoot, realpathSync(fullPath));
    if (realRel.startsWith("..") || realRel === "") {
      return resolveFailed(
        "path-escape",
        `${field} in ${location} resolved outside its root directory`,
        { field, location },
      );
    }
    const bytes = new Uint8Array(readFileSync(fd));
    return ok({ path: relPath, bytes, sha256: sha256(bytes) });
  } catch (error) {
    return resolveFailed(
      "unreadable",
      `${field} in ${location} could not be read (${relPath})`,
      { field, location, cause: error },
    );
  }
}

/** Safely read a regular file strictly inside `rootDir` without following symlinks. */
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

  const walked = walkConfinedSegments(
    realRoot,
    validPath.value,
    field,
    location,
  );
  if (!walked.ok) return walked;

  const noFollow = constants.O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = openSync(
      walked.value,
      constants.O_RDONLY | constants.O_NONBLOCK | noFollow,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      return resolveFailed(
        "symlink-refused",
        `${field} in ${location} is a symbolic link`,
        { field, location, cause: error },
      );
    }
    return resolveFailed(
      code === "ENOENT" ? "missing-file" : "unreadable",
      `${field} in ${location} could not be opened (${validPath.value})`,
      { field, location, cause: error },
    );
  }

  try {
    return readOpenedFile(
      fd,
      realRoot,
      walked.value,
      validPath.value,
      field,
      location,
      maxBytes,
    );
  } finally {
    closeSync(fd);
  }
}

const ALLOWED_BUILTIN_PREFIXES = ["node:", "bun:"] as const;
const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".mts",
  ".cts",
  ".js",
  ".mjs",
  ".cjs",
]);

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

/** Scan static import/export/require specifiers of a JS/TS file without executing it. */
export function scanStaticImports(
  filePath: string,
  bytes: Uint8Array,
  field: string,
  location: string,
): ResolveOutcome<readonly string[]> {
  const ext = posix.extname(filePath).toLowerCase();
  if (!SOURCE_EXTENSIONS.has(ext)) return ok([]);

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
    const loader = ext.endsWith("ts") ? "ts" : "js";
    scanned = new Bun.Transpiler({ loader }).scanImports(source);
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
