// Scope: cursors a viewer hands back. Each is encrypted and bound to its
// purpose: a reader can neither change it nor see the Hub's own position in it,
// and a cursor of one operation is none of another.
import { createCipheriv, createDecipheriv, createHmac } from "node:crypto";

import {
  refuse,
  succeed,
  type ViewerAccess,
  type ViewerResult,
} from "../../core/viewer/ports.ts";

/** Whose cursor it is. */
export interface CursorOwner {
  readonly epoch: number;
  readonly principalId: string;
  readonly audience: string;
  readonly grantRevision: number;
  readonly scopeDigest: string;
  /** Viewer exchange version bound to the session that opened this cursor. */
  readonly exchangeVersion: number;
}

export const ownerOf = (
  {
    principalId,
    audience,
    grantRevision,
    scopeDigest,
    exchangeVersion,
  }: ViewerAccess,
  epoch: number,
): CursorOwner => ({
  epoch,
  principalId,
  audience,
  grantRevision,
  scopeDigest,
  exchangeVersion: exchangeVersion ?? 1,
});
export const sameViewer = (a: CursorOwner, b: CursorOwner) =>
  a.principalId === b.principalId && a.audience === b.audience;
export const sameGrant = (a: CursorOwner, b: CursorOwner) =>
  a.grantRevision === b.grantRevision && a.scopeDigest === b.scopeDigest;
export const sameExchangeVersion = (a: CursorOwner, b: CursorOwner) =>
  a.exchangeVersion === b.exchangeVersion;

const CIPHER = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;

const foreign = () =>
  refuse("invalid-cursor", "This Hub gave no such feed cursor.");

export function viewerCursors(key: Uint8Array) {
  const nonceKey = createHmac("sha256", key).update("nonce").digest();

  return {
    seal(purpose: string, content: unknown): string {
      const text = JSON.stringify(content);
      // The nonce follows from the content, so every page of a snapshot names
      // the same cursor and no nonce ever serves two contents.
      const iv = createHmac("sha256", nonceKey)
        .update(`${purpose}\n${text}`)
        .digest()
        .subarray(0, IV_BYTES);
      const cipher = createCipheriv(CIPHER, key, iv);
      cipher.setAAD(Buffer.from(purpose));
      const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString(
        "base64url",
      );
    },
    /** The content, if this key sealed it for this purpose. */
    open(purpose: string, cursor: string): ViewerResult<unknown> {
      const bytes = Buffer.from(cursor, "base64url");
      const start = IV_BYTES + TAG_BYTES;
      if (bytes.length <= start || bytes.toString("base64url") !== cursor)
        return foreign();
      const decipher = createDecipheriv(
        CIPHER,
        key,
        bytes.subarray(0, IV_BYTES),
        { authTagLength: TAG_BYTES },
      );
      decipher.setAAD(Buffer.from(purpose));
      decipher.setAuthTag(bytes.subarray(IV_BYTES, start));
      const body = decipher.update(bytes.subarray(start));
      try {
        const text = Buffer.concat([body, decipher.final()]).toString("utf8");
        return succeed(JSON.parse(text));
      } catch {
        // `final` throws for a cursor that this key did not seal so.
        return foreign();
      }
    },
  };
}
