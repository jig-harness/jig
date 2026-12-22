import { hex } from "./authority.ts";

const encode = new TextEncoder();
const SELECTION = /^[a-f0-9]{96}$/;

const content = (scope: readonly unknown[], after: string) =>
  encode.encode(JSON.stringify(["viewer.token.list", ...scope, after]));

export async function makeTokenPageCursor(
  key: CryptoKey,
  scope: readonly unknown[],
  after: string,
) {
  const mac = await crypto.subtle.sign("HMAC", key, content(scope, after));
  return after + hex(new Uint8Array(mac));
}

export async function readTokenPageCursor(
  key: CryptoKey,
  scope: readonly unknown[],
  cursor: string,
) {
  if (!SELECTION.test(cursor)) return undefined;
  const after = cursor.slice(0, 32);
  const tag = cursor.slice(32);
  const mac = new Uint8Array(32);
  for (let i = 0; i < mac.length; i++)
    mac[i] = Number.parseInt(tag.slice(i * 2, i * 2 + 2), 16);
  return (await crypto.subtle.verify("HMAC", key, mac, content(scope, after)))
    ? after
    : undefined;
}
