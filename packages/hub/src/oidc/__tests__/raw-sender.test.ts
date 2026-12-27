// Scope: the bytes on the wire to an identity provider: TLS to the pinned
// address, checked against the URL's host, no redirect followed, and no more of
// an answer read than the Hub's bound.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRawOidcSender } from "../transport.ts";

const HOST = "idp.local.test";
const requests: { path: string; method: string; body: string }[] = [];
let dir: string;
let cert: Buffer;
let server: Server;
let port: number;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "jig-oidc-"));
  const keyPath = join(dir, "server.key");
  const certPath = join(dir, "server.crt");
  const made = Bun.spawnSync([
    ...["openssl", "req", "-x509", "-nodes", "-days", "1", "-newkey", "ec"],
    ...["-pkeyopt", "ec_paramgen_curve:prime256v1", "-subj", `/CN=${HOST}`],
    ...["-addext", `subjectAltName=DNS:${HOST}`],
    ...["-keyout", keyPath, "-out", certPath],
  ]);
  if (made.exitCode !== 0)
    throw new Error(`openssl failed: ${made.stderr.toString()}`);
  cert = readFileSync(certPath);
  server = createServer(
    { key: readFileSync(keyPath), cert },
    (request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const { url: path = "", method = "" } = request;
        const body = Buffer.concat(chunks).toString("utf8");
        requests.push({ path, method, body });
        if (path === "/redirect") {
          response.writeHead(302, { Location: "/target" });
          response.end();
        } else response.end(path === "/long" ? "x".repeat(300_000) : "{}");
      });
    },
  );
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = server.address();
  port = typeof address === "object" && address ? address.port : 0;
});

afterAll(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

function send(
  path: string,
  hostname = HOST,
  form?: { body: string; authorization: string },
) {
  const url = new URL(`https://${hostname}:${port}${path}`);
  return createRawOidcSender(cert)({
    url: url.href,
    pinned: {
      ok: true,
      url,
      origin: url.origin,
      hostname,
      port,
      address: "127.0.0.1",
      family: 4,
    },
    signal: AbortSignal.timeout(5_000),
    ...(form ? { form } : {}),
  });
}

test("posts the form to the pinned address and reads the answer", async () => {
  const answer = await send("/token", HOST, {
    body: "code=1",
    authorization: "Basic x",
  });
  expect(answer).toEqual({ status: 200, retryAfterHeader: null, body: "{}" });
  expect(requests.at(-1)).toEqual({
    path: "/token",
    method: "POST",
    body: "code=1",
  });
});

test("follows no redirect", async () => {
  expect((await send("/redirect")).status).toBe(302);
  expect(requests.map(({ path }) => path)).not.toContain("/target");
});

test("stops reading an answer that is too long", async () => {
  expect((await send("/long")).body).toBeNull();
});

test("refuses a certificate for another host", async () => {
  const before = requests.length;
  await expect(send("/token", "other.local.test")).rejects.toThrow();
  expect(requests).toHaveLength(before);
});
