import type { IncomingMessage } from "node:http";
import { failedCheck, RequestRefusal } from "./refusal.ts";

const SINGLETON_HEADERS = new Set([
  "authorization",
  "content-digest",
  "content-length",
  "cookie",
  "host",
  "linear-delivery",
  "linear-signature",
  "linear-timestamp",
  "origin",
  "signature",
  "signature-input",
  "traceparent",
  "transfer-encoding",
  "x-github-delivery",
  "x-hub-signature-256",
]);

export function readHeaders(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const name = request.rawHeaders[i]?.toLowerCase();
    const value = request.rawHeaders[i + 1];
    if (!name || value === undefined)
      throw new RequestRefusal("invalid-request");
    const jigHeader = name.startsWith("x-jig-");
    if (
      ((jigHeader || SINGLETON_HEADERS.has(name)) && headers.has(name)) ||
      ((jigHeader || name === "host") && value.includes(","))
    ) {
      throw new RequestRefusal("invalid-request");
    }
    headers.append(name, value);
  }
  const trace = headers.get("traceparent");
  if (
    trace !== null &&
    !/^00-(?!0{32}-)[a-f0-9]{32}-(?!0{16}-)[a-f0-9]{16}-[a-f0-9]{2}$/.test(
      trace,
    )
  ) {
    throw new RequestRefusal("invalid-request");
  }
  return headers;
}

export interface RequestTarget {
  readonly method: string;
  readonly authority: string;
  readonly path: string;
  readonly query: string;
}

/** Split the HTTP request line without URL decoding or path normalization. */
export function readTarget(
  request: IncomingMessage,
  headers: Headers,
): RequestTarget {
  const target = request.url;
  const method = request.method;
  const authority = headers.get("host");
  if (
    !target?.startsWith("/") ||
    !method ||
    !authority ||
    !/^(?:[A-Za-z0-9_.-]+|\[[0-9a-fA-F:.]+\])(?::[0-9]{1,5})?$/.test(
      authority,
    ) ||
    /[^\x21-\x7e]|[#\\]|%(?![0-9a-fA-F]{2})/.test(target)
  ) {
    throw new RequestRefusal("invalid-request");
  }
  const queryStart = target.indexOf("?");
  const path = queryStart === -1 ? target : target.slice(0, queryStart);
  if (
    path.includes("//") ||
    /%(?:2f|5c)/i.test(path) ||
    path.split("/").some((part) => /^(?:\.|%2e){1,2}$/i.test(part))
  ) {
    throw new RequestRefusal("invalid-request");
  }
  return {
    authority,
    method,
    path,
    query: queryStart === -1 ? "" : target.slice(queryStart),
  };
}

export function checkBodyLength(headers: Headers, limit: number): void {
  const length = headers.get("content-length");
  if (length === null) return;
  if (!/^\d+$/.test(length)) throw new RequestRefusal("invalid-request");
  if (Number(length) > limit) throw new RequestRefusal("payload-too-large");
}

/** A refused body can be answered on this socket without consuming the remaining bytes. */
export async function readBody(
  request: IncomingMessage,
  limit: number,
  signal: AbortSignal,
): Promise<Buffer> {
  signal.throwIfAborted();
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    function cleanUp() {
      request.off("data", data);
      request.off("end", end);
      request.off("close", close);
      request.off("error", close);
      signal.removeEventListener("abort", abort);
    }
    function data(chunk: Buffer) {
      length += chunk.byteLength;
      if (length > limit) {
        refuse(new RequestRefusal("payload-too-large"));
      } else {
        chunks.push(chunk);
      }
    }
    function end() {
      cleanUp();
      resolve(Buffer.concat(chunks, length));
    }
    // The sender went away before its whole body came.
    function close() {
      refuse(failedCheck("sender-left", "invalid-request"));
    }
    function abort() {
      refuse(signal.reason);
    }
    function refuse(error: unknown) {
      request.pause();
      cleanUp();
      reject(error);
    }
    signal.addEventListener("abort", abort, { once: true });
    request.on("data", data);
    request.once("end", end);
    request.once("close", close);
    request.once("error", close);
    if (request.destroyed) close();
  });
}

export function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function assertDepth(value: unknown, depth: number): void {
  if (value === null || typeof value !== "object") return;
  if (depth > 16) throw new RequestRefusal("invalid-request");
  for (const child of Object.values(value)) assertDepth(child, depth + 1);
}

export function decodeBody(body: Uint8Array): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(utf8.decode(body));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) {
      throw new RequestRefusal("invalid-request");
    }
    throw error;
  }
  const message = object(value);
  if (!message) throw new RequestRefusal("invalid-request");
  assertDepth(message, 1);
  return message;
}
