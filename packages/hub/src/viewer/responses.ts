import { viewerError, viewerStatus } from "@jig/protocol/bindings/cli";
import type { ErrorEnvelope } from "@jig/protocol/contract";
import type { ViewerFailure } from "../core/viewer/ports.ts";

export function viewerFailure(
  failure: ViewerFailure,
  replyTo?: string,
): ErrorEnvelope {
  const frame = viewerError(failure.code, failure.reason, replyTo);
  if (failure.retryMs !== undefined) frame.payload.retryMs = failure.retryMs;
  if (failure.code === "internal-defect")
    frame.payload.traceId = failure.traceId ?? crypto.randomUUID();
  return frame;
}

export type HeaderFields = Record<string, string>;

export function jsonResponse(
  body: string | null,
  status = 200,
  extra?: HeaderFields,
): Response {
  const headers = new Headers(extra);
  headers.set("cache-control", "no-store");
  if (body !== null)
    headers.set("content-type", "application/json; charset=utf-8");
  if (status === 401) headers.set("www-authenticate", 'Bearer realm="Jig Hub"');
  return new Response(body, { status, headers });
}

export function feedError(
  failure: ViewerFailure,
  replyTo?: string,
  headers?: HeaderFields,
): Response {
  return jsonResponse(
    JSON.stringify(viewerFailure(failure, replyTo)),
    viewerStatus(failure.code),
    headers,
  );
}
