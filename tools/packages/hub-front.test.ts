// Scope: the trusted front before a whole Hub and as an installed program:
// who it takes a person's name from, what it keeps from the Hub, and that a
// write through it still needs the page's origin and token.
import { expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { connect } from "node:net";
import os from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { createFront } from "../../packages/front/src/front.ts";
import { waitForFront } from "../hub-install/hub.ts";
import { installEnv } from "./artifact-check.ts";
import { buildPackage } from "./build-package.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  openHub,
  ORIGIN,
  type Scratch,
} from "./hub-enrollment-fixture.ts";
import { within } from "./hub-server-inbox.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import { frame, issue, terms } from "./hub-viewer-requests.ts";

const root = join(import.meta.dirname, "../..");
/** Tailscale Serve calls a Unix socket `localhost`, and says in headers of its
 * own which address was opened and by whom. */
const SERVE = "http://localhost";
const opened = { "X-Forwarded-Host": new URL(ORIGIN).host };
const as = (person: string) => ({
  ...opened,
  "Tailscale-User-Login": person,
  "X-Forwarded-For": "192.0.2.7",
});
const asAlice = as("alice@example.com");
const helloFrame = frame("viewer.hello", {
  clientKind: "browser",
  protocolVersions: [1],
});

async function openFront(scratch: Scratch, hubUrl: string) {
  const unix = join(scratch.directory, "front.sock");
  const server = createFront({
    hubUrl,
    dashboardOrigin: ORIGIN,
    secret: FRONT_SECRET,
  });
  await new Promise<void>((resolve) => server.listen(unix, resolve));
  return {
    unix,
    get: (path: string, headers: Record<string, string> = asAlice) =>
      fetch(`${SERVE}${path}`, { unix, headers }),
    post: (
      path: string,
      message: object,
      headers: Record<string, string> = asAlice,
      signal?: AbortSignal,
    ) =>
      fetch(`${SERVE}${path}`, {
        unix,
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(message),
        ...(signal ? { signal } : {}),
      }),
    [Symbol.dispose]() {
      server.closeAllConnections();
      server.close();
    },
  };
}

interface Reply {
  readonly payload: {
    readonly code?: string;
    readonly principalId?: string;
    readonly csrfToken?: string;
  };
}

async function outcome(response: Response) {
  const { payload } = (await response.json()) as Reply;
  return [response.status, payload.code ?? "done"];
}

test("the Hub sees the person Tailscale names and nobody a browser names", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  await hub.admin.allowViewer({ ...terms, viewer: "front:bob@example.com" });
  using front = await openFront(scratch, hub.listeners.feed.origin);
  const forged = {
    "X-Jig-Front-Secret": "g".repeat(32),
    "X-Jig-Viewer": "alice@example.com",
    Authorization: "Bearer stolen",
    Cookie: "__Host-jig_session=stolen",
  };
  const bob = await front.post("/feed/hello", helloFrame, {
    ...forged,
    ...as("bob@example.com"),
  });
  expect(bob.headers.get("cache-control")).toBe("no-store");
  expect(((await bob.json()) as Reply).payload.principalId).toBe(
    "front:bob:40example.com",
  );
  // The Hub's own grants decide who may come in.
  expect(
    await outcome(
      await front.post("/feed/hello", helloFrame, as("eve@example.com")),
    ),
  ).toEqual([403, "outside-scope"]);
  // A tagged device or a Funnel visitor has no name.
  const nobody = { ...opened, ...forged };
  expect((await front.post("/feed/hello", helloFrame, nobody)).status).toBe(
    403,
  );
});

/** An IPv6 address with all its eight groups. */
function uncompressed(address: string): string {
  const [left = [], right] = address
    .split("::")
    .map((half) => (half ? half.split(":") : []));
  if (!right) return left.join(":");
  const zeros = Array<string>(8 - left.length - right.length).fill("0");
  return [...left, ...zeros, ...right].join(":");
}

/** The ways to write one address that all mean the same. */
function spellings(address: string): string[] {
  const six = (one: string) =>
    [one, uncompressed(one)].flatMap((way) => [
      way,
      way.toUpperCase(),
      `${way}%eth0`,
    ]);
  if (address.includes(":")) return six(address);
  const [a = 0, b = 0, c = 0, d = 0] = address.split(".").map(Number);
  const hex = [a * 256 + b, c * 256 + d].map((two) => two.toString(16));
  const mapped = `::ffff:${address}`;
  return [
    address,
    mapped,
    mapped.toUpperCase(),
    `${mapped}%eth0`,
    `0:0::0:ffff:${address}`,
    ...six(`::ffff:${hex.join(":")}`),
  ];
}

/** What a hello gets that Serve says came from this address, or from none. */
async function openFrom(scratch: Scratch, hubUrl: string) {
  const front = await openFront(scratch, hubUrl);
  const { "X-Forwarded-For": _, ...named } = asAlice;
  return {
    status: async (address?: string) =>
      (
        await front.post("/feed/hello", helloFrame, {
          ...named,
          ...(address === undefined ? {} : { "X-Forwarded-For": address }),
        })
      ).status,
    [Symbol.dispose]: () => front[Symbol.dispose](),
  };
}

test("a program on the front's own machine is nobody, whoever owns the machine", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  using from = await openFrom(scratch, hub.listeners.feed.origin);
  for (const address of ["192.0.2.7", "2001:db8::7"].flatMap(spellings))
    expect([address, await from.status(address)]).toEqual([address, 200]);
  const own = Object.values(os.networkInterfaces()).flatMap((all) => all ?? []);
  expect(own.length).toBeGreaterThan(0);
  for (const address of own.flatMap((one) => spellings(one.address)))
    expect([address, await from.status(address)]).toEqual([address, 403]);
});

test("a person without exactly one proper address is nobody", async () => {
  using scratch = enrollmentScratch();
  using hub = await scriptedHub((_, reply) => reply.end("page"));
  using from = await openFrom(scratch, hub.origin);
  expect(await from.status("192.0.2.7")).toBe(200);
  for (const address of [
    undefined,
    "",
    "192.0.2.7, 192.0.2.8",
    "192.0.2.7,127.0.0.1",
    "fe80::1%eth0, 192.0.2.7",
    "unknown",
    "192.0.2",
    "192.0.2.07",
    "0x7f.0.0.1",
    "192.0.2.7:443",
    "[2001:db8::7]",
  ])
    expect([address, await from.status(address)]).toEqual([address, 403]);
});

test("a front that can't read its machine's addresses refuses, and says why once", async () => {
  using scratch = enrollmentScratch();
  using hub = await scriptedHub((_, reply) => reply.end("page"));
  using from = await openFrom(scratch, hub.origin);
  using log = spyOn(console, "error").mockImplementation(() => undefined);
  {
    using _ = spyOn(os, "networkInterfaces").mockImplementation(() => {
      throw new Error("no netlink");
    });
    for (const _ of ["first", "second"])
      expect(await from.status("192.0.2.7")).toBe(403);
  }
  expect(log.mock.calls).toEqual([
    [expect.stringMatching(/addresses can't be read: .*no netlink.*NETLINK/)],
  ]);
  expect(await from.status("192.0.2.7")).toBe(200);
});

test("the installer's look at a running front gets through", async () => {
  using scratch = enrollmentScratch();
  using hub = await scriptedHub((_, reply) => reply.end("page"));
  using front = await openFront(scratch, hub.origin);
  await waitForFront(front.unix, ORIGIN, "alice@example.com", 0);
});

test("a write through the front needs the page's origin and token", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  using front = await openFront(scratch, hub.listeners.feed.origin);
  const hello = await front.post("/feed/hello", helloFrame);
  const { csrfToken = "" } = ((await hello.json()) as Reply).payload;
  const write = { Origin: ORIGIN, "X-Jig-Csrf": csrfToken };
  const send = async (headers: Record<string, string>) =>
    outcome(
      await front.post("/feed/tokens/issue", issue("one"), {
        ...asAlice,
        ...headers,
      }),
    );
  for (const headers of [
    {},
    { Origin: ORIGIN },
    { "X-Jig-Csrf": csrfToken },
    { ...write, Origin: "https://other.example.test" },
    { ...write, Origin: "null" },
    { ...write, "X-Jig-Csrf": "other" },
  ])
    expect(await send(headers)).toEqual([403, "csrf-failed"]);
  expect(hub.admin.viewers()).toMatchObject([{ tokens: [] }]);
  expect(await send(write)).toEqual([200, "done"]);
});

/** Stands in for the Hub's `feed` listener where a test must hold its reply. */
async function scriptedHub(
  handle: Parameters<typeof createServer>[1] & object,
) {
  const server = createServer(handle);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No port");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    [Symbol.dispose]() {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** The status of a POST to exactly this path: `fetch` would tidy it first. */
async function rawPost(unix: string, path: string): Promise<string> {
  const socket = connect(unix);
  socket.write(
    [
      `POST ${path} HTTP/1.1`,
      "Host: localhost",
      "X-Forwarded-Host: hub.example.test",
      "Tailscale-User-Login: alice@example.com",
      "X-Forwarded-For: 192.0.2.7",
      "Content-Length: 0",
      "Connection: close",
      "",
      "",
    ].join("\r\n"),
  );
  let text = "";
  for await (const chunk of socket) text += chunk;
  return text.split(" ")[1] ?? "";
}

test("only the page, the viewer calls and the listed headers reach the Hub", async () => {
  using scratch = enrollmentScratch();
  const seen: Pick<IncomingMessage, "url" | "headers">[] = [];
  using hub = await scriptedHub((request, reply) => {
    seen.push({ url: request.url, headers: request.headers });
    reply.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
    reply.end("page");
  });
  using front = await openFront(scratch, hub.origin);
  for (const path of ["/ready", "/health", "/mcp", "/v1/hello", "/main.js"])
    expect([path, (await front.get(path)).status]).toEqual([path, 404]);
  expect((await front.post("/mcp", {})).status).toBe(404);
  for (const path of ["/feed/../mcp", "/feed/%2e%2e/mcp", "//other/feed/hello"])
    expect([path, await rawPost(front.unix, path)]).toEqual([path, "404"]);
  const elsewhere = { ...asAlice, "X-Forwarded-Host": "other.example.test" };
  expect((await front.get("/", elsewhere)).status).toBe(421);
  expect(seen).toEqual([]);
  const page = await front.get("/?theme=dark", {
    ...asAlice,
    "X-Jig-Viewer": "bob",
    "X-Forwarded-For": "192.0.2.1",
    "Tailscale-User-Name": "Alice",
    "X-Jig-Account-Reasons": "1",
    "X-Jig-Account-Window-Duration": "1",
    "X-Jig-Host-Capacity-Reason": "1",
    "X-Jig-Token-Renewals": "1",
    "X-Jig-Webhook-Refusals": "1",
    "X-Jig-Source-Reads": "1",
    "X-Jig-Inbox-Replaced": "1",
    "X-Jig-Work-Rounds": "1",
    "X-Jig-Work-Parent-Ref": "1",
    "X-Jig-Work-Run-Facts": "1",
    "X-Jig-Work-Attempt-Contact": "1",
    "X-Jig-Attempt-Decline": "1",
    "X-Jig-Followup-Writes": "1",
    "X-Jig-Paused-Lane": "1",
    "X-Jig-Merge-Wait-Reason": "1",
    "X-Jig-Merge-Blockers": "1",
    "X-Jig-Shown-Occurrence": "1",
    "X-Jig-Active-Work": "1",
    "X-Jig-Operate-Repositories": "1",
    "X-Jig-Review-Logins": "1",
    "X-Jig-Round-Reads": "1",
    "X-Jig-Cycle-Median": "1",
    "X-Jig-Pull-Standing": "1",
    "X-Jig-Write-Text": "1",
    "X-Jig-Token-Agent": "1",
    "X-Jig-Question-Notices": "1",
    "X-Jig-Reported-Answers": "1",
    "X-Jig-Tasks": "1",
    "X-Jig-Newer-Entries": "1",
  });
  expect([page.status, await page.text()]).toEqual([200, "page"]);
  expect(page.headers.get("content-security-policy")).toBe(
    "frame-ancestors 'none'",
  );
  expect(seen).toHaveLength(1);
  const {
    accept: _accept,
    connection: _connection,
    ...headers
  } = seen[0]?.headers ?? {};
  expect(headers).toEqual({
    host: "hub.example.test",
    "x-jig-account-reasons": "1",
    "x-jig-account-window-duration": "1",
    "x-jig-front-secret": FRONT_SECRET,
    "x-jig-host-capacity-reason": "1",
    "x-jig-token-renewals": "1",
    "x-jig-webhook-refusals": "1",
    "x-jig-source-reads": "1",
    "x-jig-inbox-replaced": "1",
    "x-jig-work-rounds": "1",
    "x-jig-work-parent-ref": "1",
    "x-jig-work-run-facts": "1",
    "x-jig-work-attempt-contact": "1",
    "x-jig-attempt-decline": "1",
    "x-jig-followup-writes": "1",
    "x-jig-paused-lane": "1",
    "x-jig-merge-wait-reason": "1",
    "x-jig-merge-blockers": "1",
    "x-jig-shown-occurrence": "1",
    "x-jig-active-work": "1",
    "x-jig-operate-repositories": "1",
    "x-jig-review-logins": "1",
    "x-jig-round-reads": "1",
    "x-jig-cycle-median": "1",
    "x-jig-pull-standing": "1",
    "x-jig-write-text": "1",
    "x-jig-token-agent": "1",
    "x-jig-question-notices": "1",
    "x-jig-reported-answers": "1",
    "x-jig-tasks": "1",
    "x-jig-newer-entries": "1",
    "x-jig-viewer": "alice@example.com",
  });
});

test("merge calls forward device headers without forwarding browser credentials", async () => {
  using scratch = enrollmentScratch();
  let forwarded: IncomingMessage["headers"] | undefined;
  using hub = await scriptedHub((request, reply) => {
    forwarded = request.headers;
    reply.end("ok");
  });
  using front = await openFront(scratch, hub.origin);
  const response = await front.post(
    "/feed/merge/show",
    {},
    {
      ...asAlice,
      "User-Agent": "Mozilla/5.0 (Android) Mobile",
      "Sec-CH-UA-Mobile": "?1",
      Authorization: "Bearer ignored",
    },
  );
  expect(await response.text()).toBe("ok");
  expect(forwarded).toMatchObject({
    "user-agent": "Mozilla/5.0 (Android) Mobile",
    "sec-ch-ua-mobile": "?1",
    "x-jig-viewer": "alice@example.com",
  });
  expect(forwarded?.authorization).toBeUndefined();
});

test("two names or two addresses in one request reach nobody", async () => {
  using scratch = enrollmentScratch();
  let asked = 0;
  using hub = await scriptedHub((_, reply) => {
    asked += 1;
    reply.end();
  });
  using front = await openFront(scratch, hub.origin);
  for (const second of [
    "Tailscale-User-Login: bob@example.com",
    "X-Forwarded-For: 192.0.2.8",
  ]) {
    const socket = connect(front.unix);
    socket.write(
      [
        "GET / HTTP/1.1",
        "Host: localhost",
        "X-Forwarded-Host: hub.example.test",
        "Tailscale-User-Login: alice@example.com",
        "X-Forwarded-For: 192.0.2.7",
        second,
        "Connection: close",
        "",
        "",
      ].join("\r\n"),
    );
    let text = "";
    for await (const chunk of socket) text += chunk;
    expect([second, text.slice(0, 13)]).toEqual([second, "HTTP/1.1 400 "]);
  }
  expect(asked).toBe(0);
});

test("a reply streams through, and a closed page ends its call in the Hub", async () => {
  using scratch = enrollmentScratch();
  const ended = Promise.withResolvers<string>();
  using hub = await scriptedHub((_, reply) => {
    reply.on("close", () => ended.resolve("closed"));
    reply.write("first");
  });
  using front = await openFront(scratch, hub.origin);
  const page = new AbortController();
  const held = await front.post("/feed/changes", {}, asAlice, page.signal);
  const first = await held.body?.getReader().read();
  expect(new TextDecoder().decode(first?.value)).toBe("first");
  page.abort();
  expect(await within(ended.promise, 2_000)).toBe("closed");
});

test("the page and the lists come compressed, and a reply with a token never does", async () => {
  using scratch = enrollmentScratch();
  const text = JSON.stringify({ rows: Array(400).fill("a title of work") });
  using hub = await scriptedHub((_, reply) => {
    reply.setHeader("Content-Type", "application/json");
    reply.setHeader("Content-Length", Buffer.byteLength(text));
    reply.end(text);
  });
  using front = await openFront(scratch, hub.origin);
  const read = async (path: string, accept: string) => {
    const headers = { ...asAlice, "Accept-Encoding": accept };
    const answer = await fetch(`${SERVE}${path}`, {
      unix: front.unix,
      method: path.startsWith("/feed/") ? "POST" : "GET",
      headers,
      body: path.startsWith("/feed/") ? "{}" : undefined,
      decompress: false,
    });
    const body = Buffer.from(await answer.arrayBuffer());
    return [answer.headers.get("content-encoding"), body.length < text.length];
  };
  expect(await read("/relay.js", "gzip, deflate, br")).toEqual(["br", true]);
  expect(await read("/feed/snapshot", "gzip")).toEqual(["gzip", true]);
  expect(await read("/feed/changes", "br;q=0, gzip")).toEqual(["gzip", true]);
  expect(await read("/feed/snapshot", "identity")).toEqual([null, false]);
  // A session's token answers stay as the Hub wrote them.
  expect(await read("/feed/hello", "gzip, br")).toEqual([null, false]);
  expect(await read("/feed/viewer/token/issue", "gzip, br")).toEqual([
    null,
    false,
  ]);
  const plain = await fetch(`${SERVE}/feed/snapshot`, {
    unix: front.unix,
    method: "POST",
    headers: { ...asAlice, "Accept-Encoding": "br" },
    body: "{}",
  });
  expect(await plain.text()).toBe(text);
});

test("a Hub that is down gives a short answer", async () => {
  using scratch = enrollmentScratch();
  const hub = await scriptedHub(() => undefined);
  hub[Symbol.dispose]();
  using front = await openFront(scratch, hub.origin);
  const reply = await front.get("/");
  expect([reply.status, await reply.text()]).toEqual([
    502,
    "Can’t reach Jig. Try again in a moment.\n",
  ]);
});

test("the first dashboard visit retries a front failure and logs only its path", async () => {
  using scratch = enrollmentScratch();
  const hub = await scriptedHub(() => undefined);
  hub[Symbol.dispose]();
  using front = await openFront(scratch, hub.origin);
  using log = spyOn(console, "info").mockImplementation(() => undefined);
  const reply = await front.get("/relay.html?token=never-log-this", {
    ...asAlice,
    "Sec-Fetch-Mode": "navigate",
  });
  expect(reply.status).toBe(502);
  expect(reply.headers.get("refresh")).toBe("3");
  expect(await reply.text()).toContain("Can’t reach Jig.");
  expect(log.mock.calls).toEqual([
    [
      expect.stringMatching(
        /^\d{4}-\d\d-\d\dT\S+Z dashboard 502 \/relay\.html \d+ms$/,
      ),
    ],
  ]);
});

const FRONT_PAGE_TIMEOUT_MS = 5_000;

test(
  "a Hub that accepts the page request without answering times out",
  async () => {
    using scratch = enrollmentScratch();
    const closed = Promise.withResolvers<string>();
    using hub = await scriptedHub((_, reply) => {
      const slow = setTimeout(() => reply.end("Dashboard"), 7_000);
      reply.on("close", () => {
        clearTimeout(slow);
        closed.resolve("closed");
      });
    });
    using front = await openFront(scratch, hub.origin);
    using log = spyOn(console, "info").mockImplementation(() => undefined);
    const reply = await fetch(SERVE, {
      unix: front.unix,
      headers: asAlice,
      signal: AbortSignal.timeout(FRONT_PAGE_TIMEOUT_MS + 15_000),
    });
    expect([reply.status, await reply.text()]).toEqual([
      504,
      "Jig took too long to answer. Try again in a moment.\n",
    ]);
    expect(await within(closed.promise, 10_000)).toBe("closed");
    expect(log.mock.calls).toEqual([
      [expect.stringMatching(/^\d{4}-\d\d-\d\dT\S+Z dashboard 504 \/ \d+ms$/)],
    ]);
  },
  FRONT_PAGE_TIMEOUT_MS + 25_000,
);

test("the installed front opens a private socket and keeps its secret", async () => {
  await prepareProtocol();
  using scratch = enrollmentScratch();
  const cwd = scratch.directory;
  await buildPackage(root, "packages/front", join(cwd, "front"));
  const run = join(cwd, "run");
  const config = {
    hubUrl: "http://127.0.0.1:1",
    dashboardOrigin: ORIGIN,
    frontSecretFile: join(cwd, "secret"),
    socketPath: join(run, "front.sock"),
  };
  writeFileSync(config.frontSecretFile, `${FRONT_SECRET}\n`, { mode: 0o600 });
  const env = installEnv(cwd, join(cwd, "denied.log"));
  const spawn = (overrides: object = {}) => {
    writeFileSync(
      join(cwd, "front.json"),
      JSON.stringify({ ...config, ...overrides }),
    );
    return Bun.spawn(
      [
        process.execPath,
        "--no-install",
        "--no-env-file",
        "front/main.js",
        "start",
        "front.json",
      ],
      { cwd, env, stdout: "pipe", stderr: "pipe" },
    );
  };
  const refusal = async (overrides?: object) => {
    const child = spawn(overrides);
    const said = await child.stderr.text();
    expectSpawnExit(
      { exitCode: await child.exited, stdout: "", stderr: said },
      1,
      "a refused start",
    );
    expect(said).not.toContain(FRONT_SECRET);
    return said;
  };
  for (const _ of ["first start", "start after a kill"]) {
    const child = spawn();
    const line = await within(child.stdout.getReader().read(), 10_000);
    expect(new TextDecoder().decode(line?.value)).toContain(ORIGIN);
    expect(statSync(run).mode & 0o777).toBe(0o700);
    const reply = await fetch(SERVE, {
      unix: config.socketPath,
      headers: asAlice,
    });
    expect(reply.status).toBe(502);
    child.kill("SIGKILL");
    await child.exited;
  }
  const child = spawn();
  await within(child.stdout.getReader().read(), 10_000);
  child.kill("SIGTERM");
  const exitCode = (await within(child.exited, 5_000)) ?? null;
  expectSpawnExit({ exitCode, stdout: "", stderr: "" }, 0, "stop");

  expect(await refusal({ hubUrl: "http://hub.example.test" })).toContain(
    "loopback",
  );
  expect(await refusal({ dashboardOrigin: `${ORIGIN}/` })).toContain("origin");
  expect(await refusal({ extra: "field" })).toContain("exactly");
  chmodSync(run, 0o750);
  expect(await refusal()).toContain("mode 700");
  chmodSync(run, 0o700);
  symlinkSync(run, join(cwd, "link"));
  expect(
    await refusal({ socketPath: join(cwd, "link", "front.sock") }),
  ).toContain("mode 700");
  const shared = join(cwd, "shared");
  mkdirSync(join(shared, "run"), { recursive: true, mode: 0o700 });
  chmodSync(shared, 0o777);
  const inShared = { socketPath: join(shared, "run", "front.sock") };
  expect(await refusal(inShared)).toContain("another account");
  symlinkSync(cwd, join(cwd, "way"));
  expect(
    await refusal({ socketPath: join(cwd, "way", "run", "front.sock") }),
  ).toContain("through a link");
  mkdirSync(join(run, "taken"));
  expect(await refusal({ socketPath: join(run, "taken") })).toContain(
    "not a socket",
  );
  chmodSync(config.frontSecretFile, 0o640);
  expect(await refusal()).toContain("mode 600");
});
