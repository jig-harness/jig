import type {
  ErrorCode,
  ErrorEnvelope,
} from "../../generated/contract/types.ts";
import { Check } from "../../generated/contract/validators/common/errorEnvelope.js";

// Viewer protocol failures map to an HTTP status and the corresponding CLI exit.
const errorPolicy: Partial<
  Record<ErrorCode, readonly [http: number, cli: number]>
> = {
  "invalid-request": [400, 2],
  "invalid-cursor": [400, 2],
  "cursor-invalid": [400, 2],
  unauthorized: [401, 3],
  "token-revoked": [401, 3],
  "csrf-failed": [403, 3],
  "instance-mismatch": [403, 3],
  "outside-scope": [403, 3],
  "grant-stale": [403, 3],
  "grant-changed": [403, 3],
  "not-found": [404, 5],
  "unknown-target": [404, 5],
  "method-not-allowed": [405, 2],
  "stale-revision": [409, 5],
  "key-reused": [409, 5],
  "lease-lost": [409, 5],
  "work-stopped": [409, 5],
  "budget-exhausted": [409, 5],
  "cursor-expired": [410, 5],
  "payload-too-large": [413, 2],
  "version-incompatible": [426, 4],
  "rate-limited": [429, 6],
  "quarantine-active": [503, 6],
  "recovery-paused": [503, 6],
  "hub-busy": [503, 6],
  "dependency-unavailable": [503, 6],
  "deadline-passed": [504, 6],
};

export const viewerStatus = (code: ErrorCode): number =>
  errorPolicy[code]?.[0] ?? 500;
export const viewerExit = (code: ErrorCode): number =>
  errorPolicy[code]?.[1] ?? 6;

export const isViewerError = (value: unknown): value is ErrorEnvelope =>
  Check(value);

export function viewerError(
  code: ErrorCode,
  reason: string,
  replyTo?: string,
): ErrorEnvelope {
  return {
    kind: "error",
    v: 1,
    id: crypto.randomUUID(),
    ...(replyTo === undefined ? {} : { replyTo }),
    payload: { code, reason },
  };
}

export const isJsonObject = (
  value: unknown,
): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const VIEWER_BODY_BYTES = 16 * 1024;
export const TEAM_BODY_BYTES = 64 * 1024;
const MIB = 1024 * 1024;

export class ViewerBodyEncodingError extends Error {}

function decodeUtf8(decoder: TextDecoder, bytes?: Uint8Array): string {
  try {
    return decoder.decode(bytes, { stream: bytes !== undefined });
  } catch (cause) {
    throw new ViewerBodyEncodingError(
      "The viewer body contains invalid UTF-8.",
      { cause },
    );
  }
}

/** The most a request of this call may carry. A whole team names up to 200
 * machines, which do not fit what every other call has. */
export function viewerBodyLimit(route: string): number {
  switch (route) {
    case "teams.create":
    case "teams.replace":
      return TEAM_BODY_BYTES;
    case "decision.ask":
      return 64 * 1024;
    case "topic.write":
      return 32 * 1024;
    default:
      return VIEWER_BODY_BYTES;
  }
}

/** Transport limits apply to the decoded body, including a chunked response. */
export function viewerReplyLimit(route: string): number {
  switch (route) {
    case "viewer.snapshot":
    case "viewer.changes":
      return 4 * MIB;
    case "receipt.get":
      return MIB / 2;
    case "request.show":
      return 32 * 1024;
    default:
      return MIB;
  }
}

export function viewerDeadlineMs(route: string): number {
  switch (route) {
    case "viewer.changes":
    case "topic.wait":
      return 40_000;
    case "export.page":
      return 15_000;
    case "viewer.hello":
    case "viewer.snapshot":
    case "work.list":
    case "work.show":
    case "thread.get":
    case "export.start":
    case "work.hold":
    case "work.release":
    case "work.retry":
    case "work.stop":
    case "topic.read":
    case "topic.write":
    case "decision.ask":
      return 5_000;
    // Whoever a write narrows has it in every partition before the answer.
    case "teams.create":
    case "teams.replace":
    case "teams.remove":
      return 30_000;
    default:
      return 2_000;
  }
}

/** Returns null when the transmitted body exceeds the allowed size. */
export async function readViewerBody(
  message: Request | Response,
  maximum: number,
  signal?: AbortSignal,
): Promise<string | null> {
  if (Number(message.headers.get("content-length")) > maximum) return null;
  if (message.body === null) return "";
  const reader = message.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  let bytes = 0;
  const stop = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", stop, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return chunks.join("") + decodeUtf8(decoder);
      bytes += value.byteLength;
      if (bytes > maximum) {
        await reader.cancel();
        return null;
      }
      chunks.push(decodeUtf8(decoder, value));
    }
  } finally {
    signal?.removeEventListener("abort", stop);
    reader.releaseLock();
  }
}
