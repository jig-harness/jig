import { randomUUID } from "node:crypto";
import {
  isEffectAdmittedReply,
  isWorkGrantedReply,
} from "@jig/protocol/contract";
import { reportDefect } from "./defect.ts";
import {
  type RequestFailure,
  requestFailure,
  RequestRefusal,
} from "./refusal.ts";
import type { ListenerRoute } from "./routes.ts";
import type { createHubReplySigner } from "./signatures.ts";
import type { HubListener, HubOptions, HubReply } from "./types.ts";
import { object } from "./wire.ts";

type ReplySigner = ReturnType<typeof createHubReplySigner>;

export interface ReplyContext {
  readonly instanceId: string;
  readonly recoveryEpoch: number;
  readonly expectedManifestDigest: string;
  readonly signer: ReplySigner;
  readonly authority: HubOptions["authority"];
  readonly now: () => number;
  readonly onDefect: HubOptions["onDefect"];
}

export interface ReplyCorrelation {
  nonce?: string;
  replyTo?: string;
  traceId?: string;
  method?: string;
  deadlineAtMs?: number;
}

export interface ReplyFrame {
  readonly status: number;
  readonly headers: Headers;
  readonly bytes: Buffer;
}

export function replyTraceId(correlation: ReplyCorrelation): string {
  correlation.traceId ??= randomUUID().replaceAll("-", "");
  return correlation.traceId;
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
  permitSigning = true,
): ReplyFrame {
  const bytes =
    correlation.method === "HEAD"
      ? Buffer.alloc(0)
      : Buffer.from(JSON.stringify(reply.message), "utf8");
  const frame = {
    status: reply.status,
    headers: new Headers({
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(bytes.length),
    }),
    bytes,
  };
  return listener === "host" && permitSigning
    ? signFrame(context, correlation, frame, replyKind(reply.message))
    : frame;
}

function replyKind(value: unknown) {
  const message = object(value);
  return {
    kind: typeof message?.kind === "string" ? message.kind : "error",
    version: typeof message?.v === "number" ? message.v : 1,
  };
}

function signFrame(
  context: ReplyContext,
  correlation: ReplyCorrelation,
  frame: ReplyFrame,
  operation: ReturnType<typeof replyKind>,
) {
  context.signer(frame.headers, {
    instanceId: context.instanceId,
    recoveryEpoch: context.recoveryEpoch,
    nonce: correlation.nonce ?? "",
    ...operation,
    status: frame.status,
    body: frame.bytes,
  });
  return frame;
}

export function frameRefusal(
  context: ReplyContext,
  listener: HubListener,
  correlation: ReplyCorrelation,
  refused: RequestFailure,
  permitSigning = true,
): ReplyFrame {
  const traceId = replyTraceId(correlation);
  if (refused.cause !== undefined) {
    reportDefect(context.onDefect, {
      phase: "request",
      listener,
      traceId,
      cause: refused.cause,
    });
  }
  let serverTimeMs: number;
  try {
    serverTimeMs = context.now();
  } catch (cause) {
    reportDefect(context.onDefect, {
      phase: "clock",
      listener,
      traceId,
      cause,
    });
    serverTimeMs = Temporal.Now.instant().epochMilliseconds;
  }
  return frameReply(
    context,
    listener,
    correlation,
    {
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
              : refused.reason,
          ...(refused.code === "internal-defect" ? { traceId } : {}),
        },
        meta: {
          serverTimeMs,
          traceId,
          ...(refused.retryMs === undefined
            ? {}
            : { retryMs: refused.retryMs }),
        },
      },
    },
    permitSigning,
  );
}

async function signingRefusal(
  context: ReplyContext,
  authority: NonNullable<ReplyContext["authority"]>,
  correlation: ReplyCorrelation,
  code: string,
) {
  // The replacement frame also needs the live coordinator's authority.
  if (code === "grant-stale" || code === "duplicate-operation") {
    const refused = requestFailure(
      code === "grant-stale" ? "grant-stale" : "already-consumed",
    );
    const safeRefusal = await authority.sign(() =>
      frameRefusal(context, "host", correlation, refused),
    );
    if (safeRefusal.ok) return safeRefusal.value;
  }
  return frameRefusal(
    context,
    "host",
    correlation,
    requestFailure("recovery-paused"),
    false,
  );
}

export async function guardHostFrame(
  context: ReplyContext,
  listener: HubListener,
  correlation: ReplyCorrelation,
  frame: (sign: boolean) => ReplyFrame,
  reply?: HubReply,
): Promise<ReplyFrame> {
  const authority = context.authority;
  if (listener !== "host") return frame(true);
  const message = reply?.message;
  const admission = isEffectAdmittedReply(message) ? message : undefined;
  const claim = isWorkGrantedReply(message) ? message : undefined;
  if (!authority) {
    return admission || claim
      ? frameRefusal(
          context,
          listener,
          correlation,
          requestFailure("recovery-paused"),
          false,
        )
      : frame(true);
  }
  // Capture the same payload the authority checks before awaiting the anchor.
  const prepared = reply ? frame(false) : undefined;
  const operation = replyKind(message);
  const receipt = admission?.payload;
  const grant = claim
    ? {
        hostId: claim.payload.hostId,
        boot: claim.payload.incarnation,
        grantRevision: claim.payload.grantRevision,
      }
    : undefined;
  const late = () =>
    reply &&
    correlation.deadlineAtMs !== undefined &&
    context.now() >= correlation.deadlineAtMs;
  function render() {
    if (late())
      return frameRefusal(
        context,
        listener,
        correlation,
        requestFailure("deadline-passed"),
      );
    return prepared
      ? signFrame(context, correlation, prepared, operation)
      : frame(true);
  }
  const signed = receipt
    ? await authority.signAdmission(receipt, render)
    : await authority.sign(render, grant);
  if (!signed.ok)
    return signingRefusal(context, authority, correlation, signed.code);
  return late()
    ? frameRefusal(
        context,
        listener,
        correlation,
        requestFailure("deadline-passed"),
        false,
      )
    : signed.value;
}
