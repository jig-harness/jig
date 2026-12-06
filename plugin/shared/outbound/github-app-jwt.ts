import { type KeyObject, sign } from "node:crypto";

const base64url = (text: string | Buffer) =>
  Buffer.from(text).toString("base64url");

/** The App's JWT at `nowMs`: issued a minute back, expiring 9 minutes on. */
export function appJwt(appId: number, key: KeyObject, nowMs: number): string {
  const nowSec = Math.floor(nowMs / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iat: nowSec - 60,
      exp: nowSec + 9 * 60,
      iss: String(appId),
    }),
  );
  const signature = sign(
    "RSA-SHA256",
    Buffer.from(`${header}.${claims}`),
    key,
  ).toString("base64url");
  return `${header}.${claims}.${signature}`;
}
