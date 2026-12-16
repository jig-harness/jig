/**
 * Cause identity, version 1. A finding is one cause in one repository: the
 * digest of the identity version, the normalized repository, the procedure
 * instance, the normalized scope and the normalized cause. Spelling must
 * never split a cause in two, so each part is normalized first:
 *
 * - repository: trimmed, NFC, without a scheme, a user, a trailing slash or
 *   a trailing `.git`. A GitHub name, with or without `github.com`, is
 *   lowercased and loses the host (`git@github.com:Example/App.git` is
 *   `example/app`). Any other host is kept and lowercased, its path's case
 *   kept, since it may tell two repositories apart.
 * - instance: trimmed, Unicode NFC.
 * - scope: trimmed, NFC, backslashes as slashes, repeated slashes collapsed,
 *   `.` segments and a trailing `/` removed. Case is kept, because paths
 *   and setting names are case-sensitive.
 * - cause: trimmed, NFC, lowercased, each run of spaces, underscores and
 *   hyphens as one `-`.
 *
 * Changing any rule changes identities, so it needs a new version number and
 * an explicit mapping to the earlier one.
 */
import { createHash } from "node:crypto";

export const IDENTITY_VERSION = 1;

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** JSON text with object keys in sorted order, so equal values read alike. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

export function digestOf(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export function normalizeRepository(text: string): string {
  const bare = text
    .trim()
    .normalize("NFC")
    .replace(/^[a-z][a-z+]*:\/\//i, "")
    .replace(/^[^@/]+@/, "")
    .replace(/^([a-z0-9-]+(?:\.[a-z0-9-]+)+):(?:\d+\/)?/i, "$1/")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  const [first = "", ...rest] = bare.split("/");
  const host = first.toLowerCase();
  if (host === "github.com") return rest.join("/").toLowerCase();
  // `owner/name` with no host is GitHub's, which ignores case.
  if (rest.length < 2 && !host.includes(".")) return bare.toLowerCase();
  return [host, ...rest].join("/");
}

export function normalizeInstance(text: string): string {
  return text.trim().normalize("NFC");
}

/** A path or setting name; the repository's root is `.` however it is written. */
export function normalizeScope(text: string): string {
  const scope = text
    .trim()
    .normalize("NFC")
    .replaceAll("\\", "/")
    .replace(/\/{2,}/g, "/")
    .split("/")
    .filter((segment) => segment !== ".")
    .join("/")
    .replace(/\/+$/, "");
  return scope === "" ? "." : scope;
}

export function normalizeCause(text: string): string {
  return text
    .trim()
    .normalize("NFC")
    .toLowerCase()
    .replace(/[\s_-]+/g, "-");
}

/** The version 1 identity of one cause. */
export function findingId(
  repository: string,
  instance: string,
  scope: string,
  cause: string,
): string {
  return `f${IDENTITY_VERSION}:${digestOf([
    IDENTITY_VERSION,
    normalizeRepository(repository),
    normalizeInstance(instance),
    normalizeScope(scope),
    normalizeCause(cause),
  ])}`;
}
