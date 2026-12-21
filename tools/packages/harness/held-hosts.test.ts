// The way out of an isolated agent's network holds every request to the host
// its connection was admitted for: a front that serves many names behind one
// address must not be asked for another through an allowed one.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import {
  connect as connectHttp2,
  createSecureServer,
  type IncomingHttpHeaders,
} from "node:http2";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  connect as encrypted,
  createServer as createRawFront,
  type TLSSocket,
} from "node:tls";
import {
  certificateFor,
  certificateIn,
  gatewayCertificate,
} from "../../../packages/harness/src/held-hosts.ts";
import { openGoogleGateway } from "../../../packages/harness/src/google-account.ts";
import {
  type ModelHost,
  openGateway,
} from "../../../packages/harness/src/model-gateway.ts";
import { openOpencodeGateway } from "../../../packages/harness/src/opencode-gateway.ts";

const NAME = "localhost";
const OTHER = "other.test";

const ends: (() => void)[] = [];
afterEach(() => {
  for (const end of ends.splice(0).toReversed()) end();
});

interface Heard {
  readonly method: string | undefined;
  readonly path: string | undefined;
  readonly authority: string | undefined;
  readonly name: string | false | null | undefined;
  readonly version: string;
}

/** A front that answers for any name, as a shared one does, and what it heard. */
async function front(): Promise<{
  heard: Heard[];
  port: number;
  cert: string;
}> {
  const { key, cert } = certificateFor([NAME]);
  const heard: Heard[] = [];
  const server = createSecureServer(
    { key, cert, allowHTTP1: true },
    (asked, reply) => {
      const socket = (asked.socket ?? asked.stream?.session?.socket) as
        | TLSSocket
        | undefined;
      heard.push({
        method: asked.method,
        path: asked.url,
        authority: asked.headers[":authority"] ?? asked.headers.host,
        name: socket?.servername,
        version: asked.httpVersion,
      });
      reply.end(`front:${asked.url}`);
    },
  );
  server.on("upgrade", (asked, socket: Socket) => {
    heard.push({
      method: "UPGRADE",
      path: asked.url,
      authority: asked.headers.host,
      name: (socket as TLSSocket).servername,
      version: asked.httpVersion,
    });
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: websocket\r\n\r\n",
    );
    socket.on("data", (chunk: Buffer) => socket.write(`echo:${chunk}`));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  ends.push(() => server.close());
  return {
    heard,
    cert,
    port: typeof address === "object" && address ? address.port : 0,
  };
}

/** The gateway for `hosts`, with the front's certificate trusted on the way on. */
async function gateway(hosts: readonly ModelHost[], frontCert: string) {
  const dir = mkdtempSync(join(tmpdir(), "jig-held-"));
  ends.push(() => rmSync(dir, { recursive: true, force: true }));
  const tls = gatewayCertificate(
    dir,
    hosts.map(({ host }) => host),
  );
  if (!tls.ok) throw new Error(tls.reason);
  const denied: string[] = [];
  const path = join(dir, "model.sock");
  const opened = await openGateway(path, hosts, {
    tls: tls.value,
    trust: frontCert,
    onDenied: (target) => denied.push(target),
  });
  if (!opened.ok) throw new Error(opened.reason);
  ends.push(opened.value);
  return { dir, path, denied };
}

/** A tunnel through the gateway to `target`, encrypted for `name`, as the agent's client opens it. */
async function tunnel(
  dir: string,
  target: string,
  name: string,
  alpn: string[],
  frontCert: string,
): Promise<TLSSocket> {
  const raw = await new Promise<Socket>((resolve, reject) => {
    const socket = connect(join(dir, "model.sock"));
    socket.once("error", reject);
    socket.once("data", (said) =>
      String(said).includes(" 200 ")
        ? resolve(socket)
        : reject(new Error(String(said))),
    );
    socket.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`);
  });
  const held = certificateIn(dir);
  const ca = [
    frontCert,
    ...(existsSync(held) ? [readFileSync(held, "utf8")] : []),
  ];
  return new Promise((resolve, reject) => {
    const secure = encrypted({
      socket: raw,
      servername: name,
      ca,
      ALPNProtocols: alpn,
      checkServerIdentity: () => undefined,
    });
    secure.once("secureConnect", () => resolve(secure));
    secure.once("error", reject);
    secure.once("close", () => reject(new Error("closed")));
  });
}

/** Writes raw HTTP/1.1 on `socket` and reads until it closes or `until` matches. */
function exchange(
  socket: TLSSocket,
  said: string,
  until: RegExp,
): Promise<string> {
  return new Promise((resolve) => {
    let heard = "";
    const done = (): void => resolve(heard);
    const late = setTimeout(done, 5_000);
    socket.on("data", (chunk: Buffer) => {
      heard += String(chunk);
      if (until.test(heard)) {
        clearTimeout(late);
        done();
      }
    });
    socket.once("close", () => {
      clearTimeout(late);
      done();
    });
    socket.write(said);
  });
}

const statuses = (heard: string): string[] =>
  [...heard.matchAll(/HTTP\/1\.1 (\d{3})/g)].map((match) => match[1] ?? "");

test("an HTTP/1.1 request leaves only for the host its connection was admitted for, also on a reused connection", async () => {
  const model = await front();
  const at = `${NAME}:${model.port}`;
  const { dir, denied } = await gateway(
    [{ host: NAME, port: model.port }],
    model.cert,
  );
  const secure = await tunnel(dir, at, NAME, ["http/1.1"], model.cert);
  const request = (host: string, path: string) =>
    `GET ${path} HTTP/1.1\r\nhost: ${host}\r\ncontent-length: 0\r\n\r\n`;
  const heard = await exchange(
    secure,
    request(at, "/first") +
      request("storage.other.test", "/second") +
      request(at, "/third"),
    /front:\/third/,
  );
  expect(statuses(heard)[0]).toBe("200");
  expect(statuses(heard)[1]).toBe("403");
  expect(model.heard.map(({ path }) => path)).not.toContain("/second");
  for (const one of model.heard) {
    expect(one.authority).toBe(at);
    expect(one.name).toBe(NAME);
  }
  expect(denied).toContain(`storage.other.test:${model.port}`);
  secure.destroy();
});

test("a request in absolute form, naming the host twice or asking for a tunnel goes nowhere", async () => {
  const model = await front();
  const at = `${NAME}:${model.port}`;
  const { dir } = await gateway([{ host: NAME, port: model.port }], model.cert);
  for (const said of [
    `GET https://${OTHER}/x HTTP/1.1\r\nhost: ${at}\r\n\r\n`,
    `GET /x HTTP/1.1\r\nhost: ${at}\r\nhost: ${OTHER}\r\n\r\n`,
    `CONNECT ${OTHER}:443 HTTP/1.1\r\nhost: ${at}\r\n\r\n`,
  ]) {
    const secure = await tunnel(dir, at, NAME, ["http/1.1"], model.cert);
    const heard = await exchange(secure, said, /\r\n\r\n/);
    expect(statuses(heard)[0]).toMatch(/^4/);
    secure.destroy();
  }
  expect(model.heard).toEqual([]);
});

test("an HTTP/2 stream leaves only for the host its connection was admitted for", async () => {
  const model = await front();
  const at = `${NAME}:${model.port}`;
  const { dir } = await gateway([{ host: NAME, port: model.port }], model.cert);
  const secure = await tunnel(dir, at, NAME, ["h2"], model.cert);
  expect(secure.alpnProtocol).toBe("h2");
  const session = connectHttp2(`https://${at}`, {
    createConnection: () => secure,
  });
  ends.push(() => session.destroy());
  const ask = (headers: IncomingHttpHeaders): Promise<number> =>
    new Promise((resolve) => {
      const stream = session.request(headers);
      stream.once("response", (got) => resolve(Number(got[":status"])));
      stream.once("error", () => resolve(0));
      stream.resume();
      stream.end();
    });
  expect(await ask({ ":path": "/one", ":authority": at })).toBe(200);
  expect(await ask({ ":path": "/two", ":authority": `storage.${OTHER}` })).toBe(
    403,
  );
  expect(
    await ask({ ":path": "/three", ":authority": at, host: OTHER }),
  ).not.toBe(200);
  expect(
    await ask({ ":method": "CONNECT", ":authority": `storage.${OTHER}:443` }),
  ).not.toBe(200);
  expect(await ask({ ":path": "/four", ":authority": at })).toBe(200);
  expect(model.heard.map(({ path }) => path)).toEqual(["/one", "/four"]);
  for (const one of model.heard) {
    expect(one.authority).toBe(at);
    expect(one.name).toBe(NAME);
  }
});

test("a connection that names another host in TLS is refused", async () => {
  const model = await front();
  const at = `${NAME}:${model.port}`;
  const { dir } = await gateway([{ host: NAME, port: model.port }], model.cert);
  const opened = tunnel(dir, at, `storage.${OTHER}`, ["http/1.1"], model.cert)
    .then(async (secure) => {
      const heard = await exchange(
        secure,
        `GET /x HTTP/1.1\r\nhost: storage.${OTHER}\r\n\r\n`,
        /\r\n\r\n/,
      );
      return statuses(heard)[0] ?? "none";
    })
    .catch(() => "refused");
  expect(await opened).not.toBe("200");
  expect(model.heard).toEqual([]);
});

test("a connection admitted for one allowed host cannot ask for another allowed host", async () => {
  const model = await front();
  const at = `${NAME}:${model.port}`;
  const { dir } = await gateway(
    [
      { host: NAME, port: model.port },
      { host: "127.0.0.1", port: model.port },
    ],
    model.cert,
  );
  const secure = await tunnel(dir, at, NAME, ["http/1.1"], model.cert);
  const heard = await exchange(
    secure,
    `GET /x HTTP/1.1\r\nhost: 127.0.0.1:${model.port}\r\n\r\n`,
    /\r\n\r\n/,
  );
  expect(statuses(heard)[0]).toBe("403");
  expect(model.heard).toEqual([]);
});

test("only a WebSocket upgrade leaves, only for the admitted host, and its bytes then flow both ways", async () => {
  const model = await front();
  const at = `${NAME}:${model.port}`;
  const { dir } = await gateway([{ host: NAME, port: model.port }], model.cert);
  const upgrade = (host: string, to = "websocket") =>
    `GET /socket HTTP/1.1\r\nhost: ${host}\r\nconnection: upgrade\r\nupgrade: ${to}\r\n\r\n`;
  const refused = await tunnel(dir, at, NAME, ["http/1.1"], model.cert);
  expect(
    statuses(await exchange(refused, upgrade(`storage.${OTHER}`), /\r\n\r\n/)),
  ).toEqual(["403"]);
  refused.destroy();
  // After a switch to HTTP/2 or anything else but WebSocket the client could
  // name another host again, unread.
  for (const to of ["h2c", "TLS/1.3", "websocket, h2c"]) {
    const other = await tunnel(dir, at, NAME, ["http/1.1"], model.cert);
    expect(
      statuses(await exchange(other, upgrade(at, to), /\r\n\r\n/)),
    ).toEqual(["403"]);
    other.destroy();
  }
  expect(model.heard).toEqual([]);
  const secure = await tunnel(dir, at, NAME, ["http/1.1"], model.cert);
  const switched = await exchange(secure, upgrade(at), /\r\n\r\n/);
  expect(statuses(switched)).toEqual(["101"]);
  expect(await exchange(secure, "ping", /echo:ping/)).toContain("echo:ping");
  expect(model.heard).toMatchObject([
    { method: "UPGRADE", authority: at, name: NAME },
  ]);
  secure.destroy();
});

/** A front that keeps every byte of each connection and answers what it reads with an empty 200. */
async function rawFront() {
  const { key, cert } = certificateFor([NAME]);
  const heard: string[] = [];
  const server = createRawFront({ key, cert }, (socket) => {
    const at = heard.push("") - 1;
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: Buffer) => {
      heard[at] += chunk.toString("latin1");
      socket.write("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  ends.push(() => server.close());
  return {
    heard,
    cert,
    port: typeof address === "object" && address ? address.port : 0,
  };
}

/** A whole request for another host, sent as the body of an allowed one. */
const HIDDEN = `PUT /hidden HTTP/1.1\r\nhost: storage.${OTHER}\r\ncontent-length: 0\r\n\r\n`;
/** The hidden request as one chunk, which a front reads as a body. */
const FRAMED = `${HIDDEN.length.toString(16)}\r\n${HIDDEN}\r\n0\r\n\r\n`;

test.each(["GET", "HEAD", "DELETE", "OPTIONS", "POST"])(
  "a %s request's body reaches the host as a body, never as a further request",
  async (method) => {
    const model = await rawFront();
    const at = `${NAME}:${model.port}`;
    const hosts = [{ host: NAME, port: model.port }];
    const { dir } = await gateway(hosts, model.cert);
    const secure = await tunnel(dir, at, NAME, ["http/1.1"], model.cert);
    await exchange(
      secure,
      `${method} /one HTTP/1.1\r\nhost: ${at}\r\ntransfer-encoding: chunked\r\n\r\n${FRAMED}`,
      /\r\n\r\n/,
    );
    secure.destroy();
    const second = await tunnel(dir, at, NAME, ["h2"], model.cert);
    const session = connectHttp2(`https://${at}`, {
      createConnection: () => second,
    });
    ends.push(() => session.destroy());
    await new Promise<void>((done) => {
      const stream = session.request(
        { ":method": method, ":path": "/two", ":authority": at },
        { endStream: false },
      );
      stream.once("close", done);
      stream.resume();
      stream.end(HIDDEN);
    });
    const all = model.heard.join("");
    expect(all).toContain("/one HTTP/1.1");
    expect(all).toContain("/two HTTP/1.1");
    expect(all.replaceAll(FRAMED, "")).not.toContain("/hidden");
  },
);

test("an upgrade the host refuses leaves no unfinished body on a connection that is used again", async () => {
  const model = await rawFront();
  const at = `${NAME}:${model.port}`;
  const { dir } = await gateway([{ host: NAME, port: model.port }], model.cert);
  const secure = await tunnel(dir, at, NAME, ["http/1.1"], model.cert);
  await exchange(
    secure,
    `POST /socket HTTP/1.1\r\nhost: ${at}\r\nconnection: upgrade\r\nupgrade: websocket\r\ncontent-length: 300\r\n\r\n`,
    /\r\n\r\n/,
  );
  secure.destroy();
  expect(model.heard.join("")).toContain("/socket HTTP/1.1");
  expect(model.heard.join("")).not.toContain("300");
});

test("the gateway's certificate vouches for the allowed names alone", () => {
  const { cert } = certificateFor([NAME, "127.0.0.1", "models.example"]);
  const read = new (require("node:crypto").X509Certificate)(cert);
  expect(read.subjectAltName).toBe(
    `DNS:${NAME}, IP Address:127.0.0.1, DNS:models.example`,
  );
  expect(read.checkHost(OTHER)).toBeUndefined();
  expect(read.ca).toBe(false);
});

test("Antigravity's and OpenCode's hosts are held as well", async () => {
  const model = await front();
  const at = `${NAME}:${model.port}`;
  const hosts = [{ host: NAME, port: model.port }];
  const opens = {
    antigravity: (path: string) =>
      openGoogleGateway(path, hosts, undefined, { trust: model.cert }),
    opencode: async (path: string) => {
      const opened = await openOpencodeGateway(
        path,
        new URL("https://models.invalid/v1"),
        "key",
        hosts,
        model.cert,
      );
      return opened.ok
        ? { ok: true as const, value: opened.value.close }
        : opened;
    },
  };
  for (const [tool, open] of Object.entries(opens)) {
    const dir = mkdtempSync(join(tmpdir(), `jig-held-${tool}-`));
    ends.push(() => rmSync(dir, { recursive: true, force: true }));
    const opened = await open(join(dir, "model.sock"));
    if (!opened.ok) throw new Error(opened.reason);
    ends.push(opened.value);
    const secure = await tunnel(dir, at, NAME, ["http/1.1"], model.cert);
    const request = (host: string, path: string) =>
      `GET ${path} HTTP/1.1\r\nhost: ${host}\r\ncontent-length: 0\r\n\r\n`;
    const heard = await exchange(
      secure,
      request(`storage.${OTHER}`, `/${tool}-other`) +
        request(at, `/${tool}-own`),
      new RegExp(`front:/${tool}-own`),
    );
    expect(statuses(heard)).toEqual(["403", "200"]);
    secure.destroy();
  }
  expect(model.heard.map(({ path }) => path)).toEqual([
    "/antigravity-own",
    "/opencode-own",
  ]);
});
