// Scope: the way of an isolated Antigravity out to Google. Its model and the
// renewal of its sign-in are hosts of their own and are reached directly. The
// client also asks Google whose account it is signed in with, at an address
// where Google takes uploads to Cloud Storage and Drive as well. That address
// is therefore never connected through: the harness answers there itself, with
// the gateway's certificate that only this run's client trusts (held-hosts.ts),
// and passes on nothing but the question.
import { dirname, join } from "node:path";
import {
  type HttpRequest,
  type HttpResponse,
  openUnixHttpServer,
  sendUpstreamHttp,
} from "./codex-gateway.ts";
import { gatewayCertificate } from "./held-hosts.ts";
import { type ModelHost, openGateway } from "./model-gateway.ts";
import { ok, type Outcome } from "./refusal.ts";

/** Where agy 1.6 asks whose account it is signed in with; it ends without an answer. */
const ACCOUNT = new URL("https://www.googleapis.com/oauth2/v2/userinfo");
/** What a sign-in looks like. Any other value is not passed on. */
const BEARER = /^Bearer [A-Za-z0-9._~+/=-]{1,4096}$/;
const HEADER_BYTES = 8 * 1024;
/** How long one connection for the question may last, from its first byte to its last. */
const QUESTION_MS = 30_000;

/**
 * Opens the way out at the socket file `path`: straight to `hosts`, and at
 * the account's address to the harness, which passes on the one question. The
 * account's address stays so when `hosts` names it, too. The certificate the
 * client is to trust, for the account's address and every one of `hosts`, is
 * put beside `path`.
 */
export async function openGoogleGateway(
  path: string,
  hosts: readonly ModelHost[],
  onDenied?: (target: string) => void,
  {
    account = ACCOUNT,
    mostMs = QUESTION_MS,
    onAnswer,
    trust,
  }: {
    readonly account?: URL;
    readonly mostMs?: number | undefined;
    /** Told when Google itself answered the question, whatever it said. */
    readonly onAnswer?: () => void;
    /** The certificates trusted on the way on to `hosts`, for the suites. */
    readonly trust?: string | undefined;
  } = {},
): Promise<Outcome<() => void>> {
  const scratch = dirname(path);
  const tls = gatewayCertificate(scratch, [
    ACCOUNT.hostname,
    ...hosts.map(({ host }) => host),
  ]);
  if (!tls.ok) return tls;
  const answer = (client: HttpRequest, reply: HttpResponse): void => {
    const { authorization = "" } = client.headers;
    if (
      client.method !== "GET" ||
      client.url !== ACCOUNT.pathname ||
      !BEARER.test(authorization)
    ) {
      onDenied?.(`${ACCOUNT.hostname}:443`);
      reply
        .writeHead(403)
        .end("jig passes on only the question whose account this is");
      return;
    }
    const headers = { accept: "application/json", authorization };
    sendUpstreamHttp(account, "GET", headers, undefined, reply, (got) => {
      if ((got.statusCode ?? 500) < 500) onAnswer?.();
    });
  };
  const socket = join(scratch, "info.sock");
  const end = await openUnixHttpServer(
    socket,
    answer,
    (_request, inner) => inner.destroy(),
    { maxHeaderSize: HEADER_BYTES, tls: tls.value },
  );
  if (!end.ok) return end;
  const own = { host: ACCOUNT.hostname, port: 443, socket, mostMs };
  const close = await openGateway(path, [own, ...hosts], {
    tls: tls.value,
    onDenied,
    trust,
  });
  if (!close.ok) {
    end.value();
    return close;
  }
  return ok(() => {
    close.value();
    end.value();
  });
}
