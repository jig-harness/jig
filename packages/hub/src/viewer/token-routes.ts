import {
  cli,
  type Endpoint,
  readRequest,
  writeReply,
} from "@jig/protocol/bindings/cli";
import type { CliCalls } from "@jig/protocol/bindings/cli";
import { withoutTokenAgent } from "../server/reply.ts";
import { refuse, type ViewerResult } from "../core/viewer/ports.ts";
import type { TokenActor, ViewerTokens } from "../core/viewer/tokens.ts";
import { feedError, jsonResponse } from "./responses.ts";

export type TokenMessage = CliCalls[
  | "viewer.token.issue"
  | "viewer.token.refresh"
  | "viewer.token.list"
  | "viewer.token.revoke"]["request"];

/** Run one validated token request for whoever the listener authenticated. */
export function performTokenRequest(
  tokens: ViewerTokens,
  actor: TokenActor,
  request: TokenMessage,
  signal: AbortSignal,
): Promise<ViewerResult<object>> {
  if (request.kind === "viewer.token.list")
    return tokens.list(actor, request.payload, signal);
  if (request.kind === "viewer.token.revoke")
    return tokens.revoke(actor, request.payload, signal);
  if (!("session" in actor))
    return Promise.resolve(
      refuse(
        "outside-scope",
        "Token issue and refresh require a human browser session.",
      ),
    );
  return request.kind === "viewer.token.issue"
    ? tokens.issue(actor, request.payload, signal)
    : tokens.refresh(actor.session, request.payload, signal);
}

export async function serveTokenRequest(
  tokens: ViewerTokens,
  route: { name: string; endpoint: Endpoint },
  body: string,
  actor: TokenActor,
  signal: AbortSignal,
  showsAgent: boolean,
): Promise<Response> {
  const read = readRequest(cli, { ...route.endpoint, body }, { versions: [1] });
  if (!read.ok)
    return feedError(
      refuse(
        read.code === "version-incompatible" ? read.code : "invalid-request",
        "The request does not match the token operation schema.",
      ),
    );
  const request = read.message as TokenMessage;
  const result = await performTokenRequest(tokens, actor, request, signal);
  if (!result.ok) return feedError(result, request.id);
  const message = {
    kind: cli.routes[route.name]?.replies[0]?.kind,
    v: 1,
    id: crypto.randomUUID(),
    replyTo: request.id,
    payload: result.value,
  };
  const reply = writeReply(
    cli,
    route.name,
    showsAgent ? message : withoutTokenAgent({ status: 200, message }).message,
  );
  return reply.ok
    ? jsonResponse(reply.body)
    : feedError(
        refuse("internal-defect", "The Hub produced an invalid token result."),
        request.id,
      );
}
