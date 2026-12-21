// Scope: the way of an isolated Antigravity out to Google. Its model and the
// renewal of its sign-in are hosts of their own and are reached directly. The
// client also asks Google whose account it is signed in with, at an address
// where Google takes uploads to Cloud Storage and Drive as well. That address
// is therefore never connected through: the harness answers there itself, with
// a certificate for that one name that only this run's client trusts, and
// passes on nothing but the question.
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type HttpRequest,
  type HttpResponse,
  openUnixHttpServer,
  sendUpstreamHttp,
} from "./codex-gateway.ts";
import { type ModelHost, openGateway } from "./model-gateway.ts";
import { errorName, ok, type Outcome, refuse } from "./refusal.ts";
import { now } from "./time.ts";

/** Where agy 1.6 asks whose account it is signed in with; it ends without an answer. */
const ACCOUNT = new URL("https://www.googleapis.com/oauth2/v2/userinfo");
/** The certificate's place in the attempt's scratch directory. */
const CERTIFICATE_FILE = "account.pem";
/** What a sign-in looks like. Any other value is not passed on. */
const BEARER = /^Bearer [A-Za-z0-9._~+/=-]{1,4096}$/;
const HEADER_BYTES = 8 * 1024;
/** How long one connection for the question may last, from its first byte to its last. */
const QUESTION_MS = 30_000;
const DAY_MS = 86_400_000;

/** One DER element: its tag, its length and what it holds. */
function der(tag: number, ...parts: readonly Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  // The shortest form of a length is the only one a strict reader takes.
  const length =
    body.length < 0x80
      ? [body.length]
      : body.length < 0x100
        ? [0x81, body.length]
        : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}
const SEQUENCE = 0x30;
const hex = (text: string): Buffer => Buffer.from(text, "hex");
const ECDSA_WITH_SHA256 = der(SEQUENCE, hex("06082a8648ce3d040302"));
const COMMON_NAME = hex("0603550403");
const SUBJECT_ALT_NAME = hex("0603551d11");

/** `atMs` as a certificate writes it, `YYMMDDHHMMSSZ`. */
const utcTime = (atMs: number): Buffer =>
  der(
    0x17,
    Buffer.from(
      `${new Date(atMs).toISOString().slice(2, 19).replace(/\D/g, "")}Z`,
    ),
  );

/**
 * A key and a certificate for `host` alone. It signs itself and vouches for no
 * other name, so a client that trusts it is told nothing about any other host.
 */
export function certificateFor(host: string): {
  readonly key: string;
  readonly cert: string;
} {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const name = der(
    SEQUENCE,
    der(
      0x31,
      der(SEQUENCE, COMMON_NAME, der(0x0c, Buffer.from("jig isolation"))),
    ),
  );
  const names = der(SEQUENCE, der(0x82, Buffer.from(host)));
  const signed = der(
    SEQUENCE,
    der(0xa0, hex("020102")),
    der(0x02, Buffer.from([1]), randomBytes(15)),
    ECDSA_WITH_SHA256,
    name,
    der(SEQUENCE, utcTime(now() - DAY_MS), utcTime(now() + 7 * DAY_MS)),
    name,
    pair.publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, der(SEQUENCE, der(SEQUENCE, SUBJECT_ALT_NAME, der(0x04, names)))),
  );
  const signature = sign("sha256", signed, pair.privateKey);
  const whole = der(
    SEQUENCE,
    signed,
    ECDSA_WITH_SHA256,
    der(0x03, Buffer.from([0]), signature),
  );
  const lines = whole.toString("base64").replace(/.{64}(?=.)/g, "$&\n");
  return {
    key: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`,
  };
}

/**
 * Opens the way out at the socket file `path`: straight to `hosts`, and at
 * the account's address to the harness, which passes on the one question. The
 * account's address stays so when `hosts` names it, too. The certificate the
 * client is to trust is put beside `path`.
 */
export async function openGoogleGateway(
  path: string,
  hosts: readonly ModelHost[],
  onDenied?: (target: string) => void,
  {
    account = ACCOUNT,
    mostMs = QUESTION_MS,
    onAnswer,
  }: {
    readonly account?: URL;
    readonly mostMs?: number | undefined;
    /** Told when Google itself answered the question, whatever it said. */
    readonly onAnswer?: () => void;
  } = {},
): Promise<Outcome<() => void>> {
  const { key, cert } = certificateFor(ACCOUNT.hostname);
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
  const scratch = dirname(path);
  try {
    writeFileSync(certificateIn(scratch), cert, { flag: "wx" });
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `the way to the Google account could not be opened (${errorName(error)})`,
    );
  }
  const socket = join(scratch, "info.sock");
  const end = await openUnixHttpServer(
    socket,
    answer,
    (_request, inner) => inner.destroy(),
    { maxHeaderSize: HEADER_BYTES, tls: { key, cert } },
  );
  if (!end.ok) return end;
  const own = { host: ACCOUNT.hostname, port: 443, socket, mostMs };
  const close = await openGateway(path, [own, ...hosts], onDenied);
  if (!close.ok) {
    end.value();
    return close;
  }
  return ok(() => {
    close.value();
    end.value();
  });
}

/** Where the certificate is in `scratch`. */
export const certificateIn = (scratch: string): string =>
  join(scratch, CERTIFICATE_FILE);
