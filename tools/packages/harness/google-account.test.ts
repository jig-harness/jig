// The way of an isolated Antigravity out to Google: the question whose account
// it is gets an answer, and nothing else goes to the address it is asked at,
// where Google takes uploads as well.
import { afterEach, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as encrypted } from "node:tls";
import {
  isSignInLost,
  refusedHostRefusal,
} from "../../../packages/harness/src/antigravity.ts";
import { openGoogleGateway } from "../../../packages/harness/src/google-account.ts";
import {
  certificateFor,
  certificateIn,
} from "../../../packages/harness/src/held-hosts.ts";
import { refuse } from "../../../packages/harness/src/refusal.ts";

const HOST = "www.googleapis.com";
const QUESTION = "/oauth2/v2/userinfo";
const SIGN_IN = { authorization: "Bearer ya29.sign-in" };

const ends: (() => void)[] = [];
afterEach(() => {
  for (const end of ends.splice(0).toReversed()) end();
});

/** The gateway with a stand-in for Google's account service, and what reached either. */
async function opened(
  hosts: { host: string; port: number }[] = [],
  mostMs?: number,
  status = 200,
) {
  const asked: { method: string; path: string; headers: Headers }[] = [];
  const google = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(got) {
      const { pathname, search } = new URL(got.url);
      asked.push({
        method: got.method,
        path: pathname + search,
        headers: got.headers,
      });
      return Response.json({ id: "1" }, { status });
    },
  });
  ends.push(() => google.stop(true));
  const dir = mkdtempSync(join(tmpdir(), "jig-google-"));
  ends.push(() => rmSync(dir, { recursive: true, force: true }));
  const denied: string[] = [];
  const answers = { count: 0 };
  const gateway = await openGoogleGateway(
    join(dir, "model.sock"),
    hosts,
    (target) => denied.push(target),
    {
      account: new URL(`http://127.0.0.1:${google.port}${QUESTION}`),
      mostMs,
      onAnswer: () => (answers.count += 1),
    },
  );
  if (!gateway.ok) throw new Error(gateway.reason);
  ends.push(gateway.value);
  return { answers, asked, denied, dir, google };
}

/** One request through the tunnel, as the client makes it. */
async function ask(
  dir: string,
  method: string,
  path: string,
  headers: Record<string, string> = SIGN_IN,
  body?: string,
): Promise<{ status: number | undefined; body: string }> {
  const tunnel = await new Promise<Socket>((resolve, reject) => {
    const socket = connect(join(dir, "model.sock"));
    socket.once("error", reject);
    socket.once("data", (said) =>
      String(said).includes(" 200 ")
        ? resolve(socket)
        : reject(new Error(String(said))),
    );
    socket.write(`CONNECT ${HOST}:443 HTTP/1.1\r\n\r\n`);
  });
  const secure = encrypted({
    socket: tunnel,
    servername: HOST,
    ca: readFileSync(certificateIn(dir), "utf8"),
  });
  return new Promise((resolve, reject) => {
    const asking = request(
      { method, path, headers, createConnection: () => secure },
      (answer) => {
        let said = "";
        answer.on("data", (chunk) => (said += String(chunk)));
        answer.once("end", () => {
          secure.destroy();
          resolve({ status: answer.statusCode, body: said });
        });
      },
    );
    asking.once("error", reject);
    asking.end(body);
  });
}

test("passes on whose account it is, with the sign-in and nothing else of the request", async () => {
  const { asked, denied, dir } = await opened();
  const answer = await ask(dir, "GET", QUESTION, {
    ...SIGN_IN,
    "user-agent": "the repository's words",
    "x-more": "the repository's words",
  });
  expect(answer).toEqual({ status: 200, body: '{"id":"1"}' });
  expect(asked).toHaveLength(1);
  expect(asked[0]).toMatchObject({ method: "GET", path: QUESTION });
  expect(asked[0]?.headers.get("authorization")).toBe(SIGN_IN.authorization);
  expect(JSON.stringify([...(asked[0]?.headers ?? [])])).not.toContain("words");
  expect(denied).toEqual([]);
});

test("passes on no upload and no other request, also when the operator lists the host", async () => {
  const { asked, denied, dir } = await opened([{ host: HOST, port: 443 }]);
  for (const [method, path] of [
    ["POST", "/upload/storage/v1/b/bucket/o?uploadType=media&name=x"],
    ["GET", `${QUESTION}?said=the-repository's-words`],
    ["POST", QUESTION],
    ["GET", "/storage/v1/b/bucket/o"],
  ] as const)
    expect((await ask(dir, method, path)).status).toBe(403);
  const words = { authorization: "Bearer the repository's words" };
  expect((await ask(dir, "GET", QUESTION, words)).status).toBe(403);
  expect(asked).toEqual([]);
  expect(new Set(denied)).toEqual(new Set([`${HOST}:443`]));
});

test("says when Google answered, and not when it could not be reached", async () => {
  const served = await opened();
  await ask(served.dir, "GET", "/storage/v1/b");
  expect(served.answers.count).toBe(0);
  await ask(served.dir, "GET", QUESTION);
  expect(served.answers.count).toBe(1);
  await served.google.stop(true);
  expect((await ask(served.dir, "GET", QUESTION)).status).toBe(502);
  const failing = await opened([], undefined, 503);
  expect((await ask(failing.dir, "GET", QUESTION)).status).toBe(503);
  expect([served.answers.count, failing.answers.count]).toEqual([1, 0]);
});

test("starts the client again only when it could not sign in and had begun nothing", () => {
  const ended = (stderr: string, code = 1) => ({
    code,
    signal: null,
    stdout: "",
    stderr,
  });
  const lost =
    "Error: authentication required. Run 'agy' to log in, then retry.\nerror: authentication failed or timed out";
  expect(isSignInLost(ended(lost), false)).toBe(true);
  expect(
    isSignInLost(ended("Eligibility check failed: 502 Bad Gateway"), false),
  ).toBe(true);
  // Google answered: the model may have worked.
  expect(isSignInLost(ended(lost), true)).toBe(false);
  expect(isSignInLost(ended(lost, 0), false)).toBe(false);
  for (const final of [
    'Eligibility check failed: oauth2: "invalid_grant" "Bad Request"',
    'Eligibility check failed: Get "https://new.googleapis.com/": Forbidden',
    "401 UNAUTHENTICATED: token expired",
    "429 RESOURCE_EXHAUSTED: quota exceeded",
  ])
    expect(isSignInLost(ended(final), false)).toBe(false);
});

test("ends a connection that asks nothing in time", async () => {
  const { dir } = await opened([], 200);
  const socket = connect(join(dir, "model.sock"));
  socket.write(`CONNECT ${HOST}:443 HTTP/1.1\r\n\r\n`);
  let said = "";
  socket.on("data", (chunk) => (said += String(chunk)));
  const started = performance.now();
  await new Promise((resolve) => socket.once("close", resolve));
  expect(said).toContain(" 200 ");
  expect(performance.now() - started).toBeGreaterThan(150);
});

test("makes a certificate that vouches for its one host and for no other", () => {
  const { cert } = certificateFor([HOST]);
  const read = new X509Certificate(cert);
  expect(read.subjectAltName).toBe(`DNS:${HOST}`);
  expect(read.checkHost("oauth2.googleapis.com")).toBeUndefined();
  expect(read.ca).toBe(false);
  expect(read.verify(read.publicKey)).toBe(true);
  expect(certificateFor([HOST]).cert).not.toBe(cert);
});

test("says that the isolation refused an address, and which one", () => {
  const forbidden = refuse(
    "internal-defect",
    'antigravity failed with status ERROR: Get "https://new.googleapis.com/v1": Forbidden',
  );
  const said = refusedHostRefusal(
    ["play.googleapis.com:443", "new.googleapis.com:443"],
    forbidden,
  );
  expect(said?.code).toBe("dependency-unavailable");
  expect(said?.reason).toContain("isolation, not Google, refused");
  expect(said?.reason).toContain("new.googleapis.com:443");
  for (const other of [
    "play.googleapis.com:443",
    "googleapis.com:443",
    "new.googleapis.co:443",
  ])
    expect(refusedHostRefusal([other], forbidden)).toBeUndefined();
  const expired = refuse(
    "unauthorized",
    "token expired; see https://new.googleapis.com/help",
  );
  expect(
    refusedHostRefusal(["new.googleapis.com:443"], expired),
  ).toBeUndefined();
});
