import { expect } from "bun:test";
import { createHash, type KeyObject, sign, verify } from "node:crypto";
import { createServer, request } from "node:http";
import {
  CLOCK_MS,
  HubFixtureError,
  INCARNATION,
  INSTANCE_ID,
  RECOVERY_EPOCH,
} from "./hub-server-data.ts";

type Header = readonly [name: string, value: string];
export interface WireRequest {
  path: string;
  method?: "GET" | "POST" | "PUT" | "HEAD";
  headers?: readonly Header[];
  body?: string | Uint8Array;
  deadlineMs?: number;
  signal?: AbortSignal;
}

export interface WireReply {
  status: number;
  headers: string[];
  bytes: Buffer;
}

/** Array-form headers preserve every field line and the path reaches HTTP as supplied. */
export function sendRequest(
  target: URL,
  message: WireRequest,
): Promise<WireReply> {
  const { outgoing, reply } = openRequest(target, message);
  outgoing.end(message.body);
  return reply;
}

export function holdRequestBody(target: URL, message: WireRequest) {
  const { outgoing, reply } = openRequest(target, message);
  outgoing.flushHeaders();
  return { reply, close: () => outgoing.destroy() };
}

function openRequest(target: URL, message: WireRequest) {
  const headers: Header[] = [...(message.headers ?? [])];
  if (!headers.some(([name]) => name.toLowerCase() === "host"))
    headers.push(["Host", target.host]);
  if (
    message.body !== undefined &&
    !headers.some(([name]) =>
      ["content-length", "transfer-encoding"].includes(name.toLowerCase()),
    )
  )
    headers.push(["Content-Length", String(Buffer.byteLength(message.body))]);
  const {
    promise: reply,
    resolve,
    reject,
  } = Promise.withResolvers<WireReply>();
  const timeout = AbortSignal.timeout(message.deadlineMs ?? 5_000);
  const outgoing = request(
    {
      hostname: target.hostname,
      port: target.port,
      method: message.method ?? "POST",
      path: message.path,
      headers: headers.flat(),
      agent: false,
      signal: message.signal
        ? AbortSignal.any([message.signal, timeout])
        : timeout,
    },
    (incoming) => {
      const chunks: Buffer[] = [];
      incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
      incoming.on("error", reject);
      incoming.on("end", () =>
        resolve({
          status: incoming.statusCode ?? 0,
          headers: incoming.rawHeaders,
          bytes: Buffer.concat(chunks),
        }),
      );
    },
  );
  outgoing.on("error", reject);
  return { outgoing, reply };
}

export async function reverseProxy(
  target: URL,
  rewrite: (path: string) => string = (path) => path,
) {
  const server = createServer((incoming, downstream) => {
    const upstream = request(
      {
        hostname: target.hostname,
        port: target.port,
        method: incoming.method,
        path: rewrite(incoming.url ?? "/"),
        headers: incoming.rawHeaders,
        agent: false,
      },
      (response) => {
        downstream.writeHead(response.statusCode ?? 502, response.rawHeaders);
        response.on("error", (error) => downstream.destroy(error));
        response.pipe(downstream);
      },
    );
    upstream.on("error", (error) => downstream.destroy(error));
    incoming.on("error", (error) => upstream.destroy(error));
    incoming.pipe(upstream);
  });
  const listening = Promise.withResolvers<void>();
  const onError = (error: Error) => listening.reject(error);
  server.once("error", onError);
  server.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  server.off("error", onError);
  const address = server.address();
  if (!address || typeof address === "string")
    throw new HubFixtureError("the loopback reverse proxy has no address");
  return {
    url: new URL(`http://127.0.0.1:${address.port}`),
    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}

const coveredComponents = [
  "@method",
  "@authority",
  "@path",
  "@query",
  "content-digest",
  "x-jig-instance-id",
  "x-jig-credential-id",
  "x-jig-incarnation",
  "x-jig-authority-generation",
  "x-jig-recovery-epoch",
] as const;

const authority = "hub.example.test";
const nowSec = CLOCK_MS / 1_000;
let nextNonce = 0;

type SignatureContext = {
  credentialId?: string;
  instanceId?: string;
  recoveryEpoch?: number;
  incarnation?: string;
  created?: number;
  expires?: number;
};

function digest(bytes: string | Uint8Array): string {
  return `sha-256=:${createHash("sha256").update(bytes).digest("base64")}:`;
}

/** A client-side RFC 9421 fixture that uses the protocol's covered field list. */
export function signedRequest(
  privateKey: KeyObject,
  path: string,
  body: string | Uint8Array,
  context: SignatureContext = {},
) {
  const nonceBytes = Buffer.alloc(16);
  nonceBytes.writeUInt32BE(++nextNonce, 12);
  const nonce = nonceBytes.toString("base64url");
  const created = context.created ?? nowSec;
  const expires = context.expires ?? created + 20;
  const credentialId = context.credentialId ?? "active-host";
  const components: Record<(typeof coveredComponents)[number], string> = {
    "@method": "POST",
    "@authority": authority,
    "@path": path.split("?", 1)[0] ?? path,
    "@query": path.includes("?") ? path.slice(path.indexOf("?")) : "?",
    "content-digest": digest(body),
    "x-jig-instance-id": context.instanceId ?? INSTANCE_ID,
    "x-jig-credential-id": credentialId,
    "x-jig-incarnation": context.incarnation ?? INCARNATION,
    "x-jig-authority-generation": "1",
    "x-jig-recovery-epoch": String(context.recoveryEpoch ?? RECOVERY_EPOCH),
  };
  const list = coveredComponents.map((name) => JSON.stringify(name)).join(" ");
  const parameters =
    `(${list});created=${created};expires=${expires};nonce="${nonce}";` +
    `keyid="${credentialId}";alg="ed25519"`;
  const signedLines = coveredComponents.map(
    (name) => `"${name}": ${components[name]}`,
  );
  signedLines.push(`"@signature-params": ${parameters}`);
  const signature = sign(null, Buffer.from(signedLines.join("\n")), privateKey);
  const message: WireRequest = {
    path,
    body,
    headers: [
      ["Host", authority],
      ["Content-Type", "application/json"],
      ["Signature-Input", `jig=${parameters}`],
      ["Signature", `jig=:${signature.toString("base64")}:`],
      ...coveredComponents
        .slice(4)
        .map<Header>((name) => [name, components[name]]),
    ],
  };
  return { message, nonce, retainUntilAtMs: (expires + 30) * 1_000 };
}

export function header(reply: WireReply, name: string): string {
  const found: string[] = [];
  for (let i = 0; i < reply.headers.length; i += 2) {
    if (reply.headers[i]?.toLowerCase() === name.toLowerCase())
      found.push(reply.headers[i + 1] ?? "");
  }
  expect(found, name).toHaveLength(1);
  return found[0] ?? "";
}

export function verifyHubReply(
  reply: WireReply,
  hubKey: KeyObject,
  expectedNonce?: string,
  expectedKind = "error",
  identity: { instanceId: string; recoveryEpoch: number } = {
    instanceId: INSTANCE_ID,
    recoveryEpoch: RECOVERY_EPOCH,
  },
): void {
  const instance = header(reply, "X-Jig-Instance-Id");
  const epoch = header(reply, "X-Jig-Recovery-Epoch");
  const nonce = header(reply, "X-Jig-Nonce");
  const kind = header(reply, "X-Jig-Op");
  const version = header(reply, "X-Jig-Version");
  const publicKey = header(reply, "X-Jig-Public-Key");
  const signature = header(reply, "X-Jig-Signature");
  expect(instance).toBe(identity.instanceId);
  expect(epoch).toBe(String(identity.recoveryEpoch));
  if (expectedNonce !== undefined) expect(nonce).toBe(expectedNonce);
  expect(kind).toBe(expectedKind);
  expect(version).toBe("1");
  expect(publicKey).toBe(
    hubKey
      .export({ format: "der", type: "spki" })
      .subarray(-32)
      .toString("base64url"),
  );
  expect(header(reply, "Content-Digest")).toBe(digest(reply.bytes));
  const base = [
    "jig-hub-reply-v1",
    instance,
    epoch,
    nonce,
    kind,
    version,
    String(reply.status),
    createHash("sha256").update(reply.bytes).digest("hex"),
  ];
  expect(
    verify(
      null,
      Buffer.from(base.join("\n")),
      hubKey,
      Buffer.from(signature, "base64url"),
    ),
    `signature on the exact ${reply.status} response bytes`,
  ).toBe(true);
}
