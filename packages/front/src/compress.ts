// Scope: the replies the front makes smaller for a phone's connection. The page,
// its script, style and font, and the lists of work are text that shrinks to
// a fifth or less. Nothing that carries a secret is compressed: compressing a
// secret beside text a stranger can choose (an issue title) would let its
// length tell of the secret.
import type { IncomingHttpHeaders } from "node:http";
import type { Transform } from "node:stream";
import { constants, createBrotliCompress, createGzip } from "node:zlib";

/** What is compressed: the page's files and the lists, which hold no token. */
const COMPRESSED = new Set([
  "/",
  "/relay.html",
  "/relay.js",
  "/styles.css",
  "/manrope.ttf",
  "/license.third-party.txt",
  "/feed/snapshot",
  "/feed/changes",
  "/feed/work/list",
]);
/** Smaller replies gain less than the encoding costs. */
const SMALLEST = 1_024;

export type Encoding = "br" | "gzip";

/** The encodings a browser names and does not refuse with `q=0`. */
function accepted(header: string | undefined): Set<string> {
  const names = new Set<string>();
  for (const part of (header ?? "").split(",")) {
    const [name = "", ...params] = part.trim().toLowerCase().split(";");
    const refused = params.some((param) =>
      /^\s*q\s*=\s*0(\.0*)?\s*$/.test(param),
    );
    if (name && !refused) names.add(name);
  }
  return names;
}

/** How to encode the Hub's reply to `path`, or undefined to pass it as it is. */
export function encodingFor(
  path: string,
  acceptEncoding: string | undefined,
  status: number | undefined,
  headers: IncomingHttpHeaders,
): Encoding | undefined {
  if (status !== 200 || !COMPRESSED.has(path)) return undefined;
  if (headers["content-encoding"] !== undefined) return undefined;
  const length = Number(headers["content-length"] ?? Number.NaN);
  if (length < SMALLEST) return undefined;
  const names = accepted(acceptEncoding);
  if (names.has("br")) return "br";
  return names.has("gzip") ? "gzip" : undefined;
}

/** A stream that encodes, and sends each part the Hub wrote as it comes, so
 * a held poll still answers at once. */
export function encoder(encoding: Encoding): Transform {
  return encoding === "br"
    ? createBrotliCompress({
        flush: constants.BROTLI_OPERATION_FLUSH,
        params: { [constants.BROTLI_PARAM_QUALITY]: 5 },
      })
    : createGzip({ flush: constants.Z_SYNC_FLUSH, level: 6 });
}
