// Scope: cursors a viewer hands back. Each carries its content with a keyed
// hash over it and its purpose, so a reader can trust what it names but not
// change it, and a cursor of one operation is none of another.
import { createHmac, timingSafeEqual } from "node:crypto";

const HASH_BYTES = 32;

export function viewerCursors(key: Uint8Array) {
  const hash = (purpose: string, body: Uint8Array) =>
    createHmac("sha256", key).update(`${purpose}\n`).update(body).digest();

  return {
    seal(purpose: string, content: unknown): string {
      const body = Buffer.from(JSON.stringify(content));
      return Buffer.concat([hash(purpose, body), body]).toString("base64url");
    },
    /** The content, or undefined unless this key sealed it for this purpose. */
    open(purpose: string, cursor: string): unknown {
      const bytes = Buffer.from(cursor, "base64url");
      const body = bytes.subarray(HASH_BYTES);
      if (!body.length || bytes.toString("base64url") !== cursor)
        return undefined;
      return timingSafeEqual(bytes.subarray(0, HASH_BYTES), hash(purpose, body))
        ? (JSON.parse(body.toString("utf8")) as unknown)
        : undefined;
    },
  };
}
