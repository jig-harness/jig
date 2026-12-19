import { randomUUID } from "node:crypto";
import { RequestRefusal } from "./refusal.ts";
import type { ListenerRoute } from "./routes.ts";
import type { createHubReplySigner } from "./signatures.ts";
import type { HubListener, HubReply } from "./types.ts";
import { object } from "./wire.ts";

type ReplySigner = ReturnType<typeof createHubReplySigner>;

export interface ReplyContext {
  readonly instanceId: string;
  readonly recoveryEpoch: number;
  readonly expectedManifestDigest: string;
  readonly signer: ReplySigner;
  readonly now: () => number;
}

export interface ReplyCorrelation {
  nonce?: string;
  replyTo?: string;
  traceId?: string;
  method?: string;
}

export interface ReplyFrame {
  readonly status: number;
  readonly headers: Headers;
  readonly bytes: Buffer;
}

export function checkReply(
  reply: HubReply,
  route: ListenerRoute,
  replyTo: string | undefined,
): void {
  if (
    !Number.isInteger(reply.status) ||
    reply.status < 200 ||
    reply.status >= 600 ||
    reply.status === 204 ||
    reply.status === 205 ||
    reply.status === 304
  ) {
    throw new RequestRefusal("internal-defect");
  }
  const message = object(reply.message);
  if (!message) throw new RequestRefusal("internal-defect");
  if (
    route.audience !== "native" &&
    ((replyTo !== undefined && message.replyTo !== replyTo) ||
      !route.contract.replies.some(
        (candidate) =>
          candidate.kind === message.kind && candidate.check(message),
      ))
  ) {
    throw new RequestRefusal("internal-defect");
  }
}

export function frameReply(
  context: ReplyContext,
  listener: HubListener,
  correlation: ReplyCorrelation,
  reply: HubReply,
): ReplyFrame {
  const message = object(reply.message);
  const bytes =
    correlation.method === "HEAD"
      ? Buffer.alloc(0)
      : Buffer.from(JSON.stringify(reply.message), "utf8");
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(bytes.length),
  });
  if (listener === "host") {
    context.signer(headers, {
      instanceId: context.instanceId,
      recoveryEpoch: context.recoveryEpoch,
      nonce: correlation.nonce ?? "",
      kind: typeof message?.kind === "string" ? message.kind : "error",
      version: typeof message?.v === "number" ? message.v : 1,
      status: reply.status,
      body: bytes,
    });
  }
  return { status: reply.status, headers, bytes };
}

export function frameRefusal(
  context: ReplyContext,
  listener: HubListener,
  correlation: ReplyCorrelation,
  error: unknown,
): ReplyFrame {
  const refused =
    error instanceof RequestRefusal
      ? error
      : new RequestRefusal("internal-defect");
  const traceId = correlation.traceId ?? randomUUID().replaceAll("-", "");
  let serverTimeMs: number;
  try {
    serverTimeMs = context.now();
  } catch {
    serverTimeMs = Temporal.Now.instant().epochMilliseconds;
  }
  return frameReply(context, listener, correlation, {
    status: refused.status,
    message: {
      kind: "error",
      v: 1,
      id: randomUUID(),
      ...(correlation.replyTo === undefined
        ? {}
        : { replyTo: correlation.replyTo }),
      payload: {
        code: refused.code,
        reason:
          refused.code === "version-incompatible"
            ? `Reinstall the tested release with manifest digest sha256:${context.expectedManifestDigest}.`
            : refused.message,
        ...(refused.code === "internal-defect" ? { traceId } : {}),
      },
      meta: {
        serverTimeMs,
        traceId,
        ...(refused.retryMs === undefined ? {} : { retryMs: refused.retryMs }),
      },
    },
  });
}
