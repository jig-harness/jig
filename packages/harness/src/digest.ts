// Scope: the two byte forms the trust chain is built on: a SHA-256 digest
// written `sha256:<hex>`, and canonical JSON (object keys sorted, no
// whitespace), the form a release signature covers; and the SHA-1 git names a
// blob by.
import { createHash } from "node:crypto";
import { readSync } from "node:fs";
import { type Checkpoint, checkPoint } from "./time.ts";

export const DIGEST = /^sha256:[0-9a-f]{64}$/;

export const digestOf = (bytes: string | Uint8Array): string =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** A digest's hex part, as a directory name uses it. */
export const hexOf = (digest: string): string => digest.slice("sha256:".length);

const READ_SIZE = 1 << 20;

/** The digest of everything in the open file, read in pieces. */
export function digestOfOpen(fd: number, checkpoint?: Checkpoint): string {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(READ_SIZE);
  for (let at = 0; ; ) {
    checkPoint(checkpoint);
    const size = readSync(fd, buffer, 0, buffer.length, at);
    if (size === 0) return `sha256:${hash.digest("hex")}`;
    hash.update(buffer.subarray(0, size));
    at += size;
  }
}

/** `value` as JSON with every object's keys sorted and no whitespace. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  const fields = value as Readonly<Record<string, unknown>>;
  return `{${Object.keys(fields)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(fields[key])}`)
    .join(",")}}`;
}

/** The SHA-1 of a blob of `bytes`, as a git tree names it. */
export const blobSha1 = (bytes: Buffer): string =>
  createHash("sha1") // NOSONAR: git names blobs by SHA-1 by its repository format.
    .update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]))
    .digest("hex");
