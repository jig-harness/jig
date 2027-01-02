// Scope: signing in with the company's provider through the trusted front:
// which requests reach the Hub's `auth` listener, that none ever carries the
// front's identity and a session together, and that the front's own viewers
// are served as before.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import {
  createServer,
  type IncomingHttpHeaders,
  request as send,
} from "node:http";
import { join } from "node:path";
import { readConfig } from "../../packages/front/src/config.ts";
import { createFront } from "../../packages/front/src/front.ts";
import { browser as binding } from "../../packages/app/src/__tests__/binding.ts";
import { LiveViewer } from "../../packages/app/src/live-viewer.ts";
import { ViewerProtocol } from "../../packages/app/src/protocol.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  openHub,
  ORIGIN,
  type Scratch,
} from "./hub-enrollment-fixture.ts";
import {
  newBrowser,
  type Reach,
  signInProvider,
} from "./hub-oidc-sign-in-fixture.ts";
import { frame, HOUR, terms } from "./hub-viewer-requests.ts";
import { keepPull, openWork, SECRETS, WIDGETS } from "./hub-work-fixture.ts";

const SESSION = "__Host-jig_session";
const helloFrame = frame("viewer.hello", {
  clientKind: "browser",
  protocolVersions: [1],
});
const FORGED = {
  "X-Jig-Front-Secret": "g".repeat(32),
  "X-Jig-Viewer": "alice@example.com",
  "Tailscale-User-Name": "Alice",
  "X-Forwarded-For": "192.0.2.1",
  Authorization: "Bearer stolen",
};

interface Settings {
  readonly hubUrl?: string;
  readonly hubSocketPath?: string;
  readonly hubAuthSocketPath?: string;
  readonly signInNow?: () => number;
}

/** A front, and what someone's browser reaches through it. */
async function openFront(scratch: Scratch, settings: Settings) {
  const unix = join(scratch.directory, "front.sock");
  const server = createFront({
    hubUrl: "http://127.0.0.1:8082",
    dashboardOrigin: ORIGIN,
    secret: FRONT_SECRET,
    ...settings,
  });
  await new Promise<void>((resolve) => server.listen(unix, resolve));
  return {
    as:
      (person?: string): Reach =>
      (path, init) =>
        fetch(`http://localhost${path}`, {
          ...init,
          unix,
          headers: {
            ...(init.headers as Record<string, string>),
            "X-Forwarded-Host": new URL(ORIGIN).host,
            "X-Forwarded-For": "192.0.2.7",
            ...(person ? { "Tailscale-User-Login": person } : {}),
          },
        }),
    [Symbol.dispose]() {
      server.closeAllConnections();
      server.close();
    },
  };
}

interface Reached {
  readonly listener: "feed" | "auth";
  readonly url: string | undefined;
  readonly headers: IncomingHttpHeaders;
}

/** Stands in for the Hub's two listeners and notes what each was sent. */
async function twoListeners(scratch: Scratch, status = 200) {
  const seen: Reached[] = [];
  const paths = { feed: "feed.sock", auth: "auth.sock" } as const;
  const servers = await Promise.all(
    (["feed", "auth"] as const).map(async (listener) => {
      const server = createServer((request, reply) => {
        const { url, headers } = request;
        seen.push({ listener, url, headers });
        reply.statusCode = status;
        if (url?.startsWith("/auth/callback"))
          reply.setHeader("Set-Cookie", [`${SESSION}=new`, "other=1"]);
        reply.end(listener);
      });
      const path = join(scratch.directory, paths[listener]);
      await new Promise<void>((resolve) => server.listen(path, resolve));
      Bun.spawnSync(["chmod", "600", path]);
      return server;
    }),
  );
  return {
    seen,
    sockets: {
      hubSocketPath: join(scratch.directory, paths.feed),
      hubAuthSocketPath: join(scratch.directory, paths.auth),
    },
    [Symbol.dispose]() {
      for (const server of servers) {
        server.closeAllConnections();
        server.close();
      }
    },
  };
}

test("a person signs in, reads and signs out through the front", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  const authSocket = join(scratch.directory, "auth.sock");
  await using hub = await openHub(scratch, "hub", {
    oidc: provider.oidc,
    authSocket,
  });
  await hub.admin.allowViewer(terms);
  using front = await openFront(scratch, {
    hubUrl: hub.listeners.feed.origin,
    hubAuthSocketPath: authSocket,
  });
  // The person of the private network and of the company need not be the same.
  for (const [device, tailnet] of [
    ["phone", "ada@example.com"],
    ["laptop", "alice@example.com"],
  ] as const) {
    const browser = newBrowser(hub, front.as(tailnet));
    const back = await browser.signIn(provider, `/#${device}`);
    expect(back).toMatchObject({
      status: 303,
      location: `${ORIGIN}/#${device}`,
    });
    expect([...browser.jar.keys()]).toEqual([SESSION]);
    const me = await browser.get("/auth/me", FORGED);
    const { principalId, csrfToken } = JSON.parse(me.body);
    expect(principalId).toBe(provider.name());
    const signed = { Origin: ORIGIN, "X-Jig-Csrf": csrfToken };
    const hello = await browser.post("/feed/hello", helloFrame, signed);
    expect(JSON.parse(hello.body).payload.principalId).toBe(provider.name());
    expect((await browser.post("/auth/logout")).status).toBe(403);
    const out = await browser.post("/auth/logout", undefined, signed);
    expect([out.status, browser.session()]).toEqual([200, undefined]);
  }
  // Signed out, the owner's browser is the front's viewer again.
  const owner = newBrowser(hub, front.as("alice@example.com"));
  const { body } = await owner.post("/feed/hello", helloFrame);
  expect(JSON.parse(body).payload.principalId).toBe(
    "front:alice:40example.com",
  );
  const stranger = newBrowser(hub, front.as());
  expect((await stranger.get("/auth/login")).status).toBe(403);
});

test("the page follows the Hub as whoever the browser is, and signs its reads", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  const authSocket = join(scratch.directory, "auth.sock");
  const relay = new Map([["/relay.html", new Uint8Array(Buffer.from("page"))]]);
  await using hub = await openWork(scratch, {
    oidc: provider.oidc,
    authSocket,
    relay,
  });
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read"],
    repositories: [SECRETS.repoId],
    lifetimeMs: HOUR,
  });
  const at = scratch.clock.now() - 1;
  await keepPull(hub, at, undefined, { repository: SECRETS });
  using front = await openFront(scratch, {
    hubUrl: hub.listeners.feed.origin,
    hubAuthSocketPath: authSocket,
  });
  const browser = newBrowser(hub, front.as("alice@example.com"));
  const seen: [string, number][] = [];
  const protocol = new ViewerProtocol(
    binding,
    async ({ path, body }, headers) => {
      const sent = { Origin: ORIGIN, ...Object.fromEntries(headers) };
      const answer = await browser.post(path, JSON.parse(body), sent);
      seen.push([path, answer.status]);
      return new Response(answer.body, answer);
    },
    async () => JSON.parse((await browser.get("/auth/me")).body).csrfToken,
  );
  /** Open the page, and say who it shows with which repositories' work. */
  async function shown() {
    seen.length = 0;
    const page = await browser.get("/");
    expect(page).toMatchObject({ status: 200, body: "page" });
    const viewer = new LiveViewer(protocol);
    viewer.setActive(true);
    try {
      const end = performance.now() + 4_000;
      while (viewer.state.phase !== "live") {
        if (performance.now() > end)
          throw new Error(JSON.stringify([viewer.state, seen]));
        await Bun.sleep(5);
      }
      const { view, authority } = viewer.state;
      const rows = [...(view?.rows.values() ?? [])];
      return {
        who: authority?.principalId,
        repositories: [...new Set(rows.map(({ repoId }) => repoId))],
      };
    } finally {
      viewer.dispose();
    }
  }
  // The owner's page and calls go as before, whatever the mode.
  const owner = {
    who: "front:alice:40example.com",
    repositories: [SECRETS.repoId],
  };
  expect(await shown()).toEqual(owner);
  expect(seen.map(([, status]) => status)).not.toContain(403);
  // The same browser signs in, twice, and each session has a token of its own.
  for (const _ of ["first", "second"]) {
    expect((await browser.signIn(provider)).status).toBe(303);
    expect(await shown()).toEqual({
      who: provider.name(),
      repositories: [WIDGETS.repoId],
    });
    expect(seen.slice(0, 3)).toEqual([
      ["/feed/hello", 403],
      ["/feed/hello", 200],
      ["/feed/snapshot", 200],
    ]);
  }
  browser.jar.clear();
  expect(await shown()).toEqual(owner);
});

test("a session reaches only the auth listener, and without the front's identity", async () => {
  using scratch = enrollmentScratch();
  using hub = await twoListeners(scratch);
  using front = await openFront(scratch, hub.sockets);
  const ask = front.as("alice@example.com");
  const cookies = `theme=dark; ${SESSION}=mine; __Host-jig_flow=flow; id=7`;
  for (const [method, path] of [
    ["GET", "/"],
    ["GET", "/relay.js"],
    ["GET", "/auth/me"],
    ["POST", "/feed/hello"],
    ["POST", "/auth/logout"],
    ["POST", "/auth/logout-all"],
  ] as const) {
    const headers = { ...FORGED, Cookie: cookies, "X-Jig-Csrf": "token" };
    await ask(path, { method, headers });
    const { listener, url, headers: sent } = hub.seen.at(-1) ?? {};
    expect([path, listener, url]).toEqual([path, "auth", path]);
    expect(sent).toMatchObject({
      cookie: `${SESSION}=mine`,
      host: new URL(ORIGIN).host,
      "x-jig-csrf": "token",
    });
    for (const name of [
      "x-jig-front-secret",
      "x-jig-viewer",
      "authorization",
      "x-forwarded-for",
      "tailscale-user-login",
      "tailscale-user-name",
    ])
      expect([name, sent?.[name]]).toEqual([name, undefined]);
  }
  expect(hub.seen.map(({ listener }) => listener)).not.toContain("feed");
});

test("a request with no session goes as the front's viewer, without cookies", async () => {
  using scratch = enrollmentScratch();
  using hub = await twoListeners(scratch);
  using front = await openFront(scratch, hub.sockets);
  const ask = front.as("alice@example.com");
  for (const Cookie of [
    "theme=dark",
    "__Host-jig_flow=flow",
    "x=__Host-jig_session",
  ])
    for (const path of ["/", "/feed/hello"]) {
      const method = path === "/" ? "GET" : "POST";
      await ask(path, { method, headers: { ...FORGED, Cookie } });
      expect(hub.seen.at(-1)).toMatchObject({
        listener: "feed",
        headers: {
          "x-jig-front-secret": FRONT_SECRET,
          "x-jig-viewer": "alice@example.com",
        },
      });
      expect(hub.seen.at(-1)?.headers.cookie).toBeUndefined();
      expect(hub.seen.at(-1)?.headers.authorization).toBeUndefined();
    }
  // However a session is written, it never becomes the front's viewer.
  for (const Cookie of [
    `${SESSION}=`,
    `${SESSION}=a; ${SESSION}=b`,
    `${SESSION} =a`,
  ]) {
    await ask("/feed/hello", { method: "POST", headers: { Cookie } });
    expect(hub.seen.at(-1)).toMatchObject({ listener: "auth" });
    expect(hub.seen.at(-1)?.headers["x-jig-viewer"]).toBeUndefined();
  }
  // Nor when a second cookie header hides it: that is refused.
  const asked = hub.seen.length;
  const status = await new Promise((resolve, reject) => {
    const twice = send({
      socketPath: join(scratch.directory, "front.sock"),
      path: "/",
      headers: [
        ...["Host", "localhost"],
        ...["X-Forwarded-Host", new URL(ORIGIN).host],
        ...["Tailscale-User-Login", "alice@example.com"],
        ...["X-Forwarded-For", "192.0.2.7"],
        ...["Cookie", `${SESSION}=a`, "Cookie", "theme=dark"],
      ],
    });
    twice.on("response", (reply) => resolve(reply.resume().statusCode));
    twice.on("error", reject);
    twice.end();
  });
  expect([status, hub.seen.length]).toEqual([400, asked]);
});

test("a session goes to no socket that others can open", async () => {
  using scratch = enrollmentScratch();
  using hub = await twoListeners(scratch);
  using front = await openFront(scratch, hub.sockets);
  chmodSync(hub.sockets.hubAuthSocketPath, 0o666);
  const headers = { Cookie: `${SESSION}=mine` };
  const reply = await front.as("alice@example.com")("/", { headers });
  expect([reply.status, hub.seen]).toEqual([502, []]);
});

test("the sign-in routes pass their query and cookies, and the reply's", async () => {
  using scratch = enrollmentScratch();
  using hub = await twoListeners(scratch);
  using front = await openFront(scratch, hub.sockets);
  const ask = front.as("alice@example.com");
  const Cookie = `a=1; __Host-jig_flow=flow; ${SESSION}=old`;
  const url = "/auth/callback?code=c%2Fd&state=s";
  const reply = await ask(url, { headers: { ...FORGED, Cookie } });
  expect(reply.headers.getSetCookie()).toEqual([`${SESSION}=new`, "other=1"]);
  expect(hub.seen).toMatchObject([
    {
      listener: "auth",
      url,
      headers: { cookie: `__Host-jig_flow=flow; ${SESSION}=old` },
    },
  ]);
  expect(hub.seen[0]?.headers["x-jig-viewer"]).toBeUndefined();
  await ask("/auth/login?return=%2F%23work", {});
  expect(hub.seen.at(-1)).toMatchObject({
    listener: "auth",
    url: "/auth/login?return=%2F%23work",
  });
  // A query on any other path stays behind, as it always did.
  await ask("/auth/me?x=1", {});
  expect(hub.seen.at(-1)?.url).toBe("/auth/me");
  const asked = hub.seen.length;
  for (const [method, path] of [
    ["POST", "/auth/login"],
    ["GET", "/auth/logout"],
    ["GET", "/auth/enroll"],
    ["GET", "/auth/../ready"],
    ["GET", "/auth/login/"],
  ] as const)
    expect([path, (await ask(path, { method })).status]).toEqual([path, 404]);
  expect(hub.seen).toHaveLength(asked);
});

test("one person's many sign-ins are slowed, and nobody else's", async () => {
  using scratch = enrollmentScratch();
  using hub = await twoListeners(scratch);
  let now = 0;
  using front = await openFront(scratch, {
    ...hub.sockets,
    signInNow: () => now,
  });
  const alice = front.as("alice@example.com");
  const statuses = async (ask: Reach, path: string, times: number) => {
    const answers: number[] = [];
    for (let i = 0; i < times; i += 1)
      answers.push((await ask(path, {})).status);
    return answers;
  };
  const ten = Array.from({ length: 10 }, () => 200);
  expect(await statuses(alice, "/auth/login", 10)).toEqual(ten);
  now = 60_000;
  const refused = await alice("/auth/login", {});
  expect(refused.status).toBe(429);
  expect(refused.headers.get("retry-after")).toBe("540");
  expect(await refused.text()).toContain("9 minutes");
  // The same person, as another device writes the name.
  expect(
    await statuses(front.as("Alice@Example.com"), "/auth/login", 1),
  ).toEqual([429]);
  // A sign-in that is under way can still end, within a limit of its own.
  expect(await statuses(alice, "/auth/callback?code=c", 10)).toEqual(ten);
  expect(await statuses(alice, "/auth/callback?code=c", 1)).toEqual([429]);
  expect(
    await statuses(front.as("bob@example.com"), "/auth/login", 10),
  ).toEqual(ten);
  // Refused requests do not make the wait longer, however many there are.
  const refusals = Array.from({ length: 10 }, () => 429);
  expect(await statuses(alice, "/auth/login", 10)).toEqual(refusals);
  // Everything else goes on.
  expect(await statuses(alice, "/auth/me", 20)).toEqual([...ten, ...ten]);
  now = 600_000;
  expect(await statuses(alice, "/auth/login", 1)).toEqual([200]);
  expect(hub.seen.filter(({ url }) => url === "/auth/login")).toHaveLength(21);
  // Nothing of it counts long afterwards.
  now = 2_000_000;
  expect(await statuses(alice, "/auth/login", 10)).toEqual(ten);
});

test("a session the Hub no longer knows can be left behind", async () => {
  using scratch = enrollmentScratch();
  using hub = await twoListeners(scratch, 401);
  using front = await openFront(scratch, hub.sockets);
  const ask = front.as("alice@example.com");
  const leave = (path: string, Origin: string) =>
    ask(path, {
      method: "POST",
      headers: { Origin, Cookie: `${SESSION}=old` },
    });
  const left = await leave("/auth/logout", ORIGIN);
  expect(left.status).toBe(401);
  expect(left.headers.getSetCookie()).toEqual([
    `${SESSION}=; Max-Age=0; HttpOnly; Secure; SameSite=Lax; Path=/`,
  ]);
  // Another site's page takes nobody's session, and no other call ends one.
  for (const [path, origin] of [
    ["/auth/logout", "https://other.example.test"],
    ["/auth/logout-all", ORIGIN],
    ["/feed/hello", ORIGIN],
  ] as const)
    expect((await leave(path, origin)).headers.getSetCookie()).toEqual([]);
});

test("a session the Hub could not end now keeps its cookie", async () => {
  using scratch = enrollmentScratch();
  using hub = await twoListeners(scratch, 503);
  using front = await openFront(scratch, hub.sockets);
  const reply = await front.as("alice@example.com")("/auth/logout", {
    method: "POST",
    headers: { Origin: ORIGIN, Cookie: `${SESSION}=mine` },
  });
  expect([reply.status, reply.headers.getSetCookie()]).toEqual([503, []]);
});

test("the page learns whether to offer it, and a front without it changes nothing", async () => {
  using scratch = enrollmentScratch();
  using hub = await twoListeners(scratch);
  const offer = async (ask: Reach, Cookie = "") =>
    await (await ask("/company/sign-in", { headers: { Cookie } })).json();
  {
    using front = await openFront(scratch, hub.sockets);
    const ask = front.as("alice@example.com");
    expect(await offer(ask)).toEqual({ signIn: true, session: false });
    expect(await offer(ask, `${SESSION}=x`)).toEqual({
      signIn: true,
      session: true,
    });
    expect((await front.as()("/company/sign-in", {})).status).toBe(403);
  }
  using front = await openFront(scratch, {
    hubSocketPath: hub.sockets.hubSocketPath,
  });
  const ask = front.as("alice@example.com");
  expect(await offer(ask, `${SESSION}=x`)).toEqual({
    signIn: false,
    session: false,
  });
  for (const path of ["/auth/login", "/auth/callback", "/auth/me"])
    expect((await ask(path, {})).status).toBe(404);
  await ask("/", { headers: { Cookie: `${SESSION}=x` } });
  expect(hub.seen).toMatchObject([{ listener: "feed", url: "/" }]);
  expect(hub.seen[0]?.headers.cookie).toBeUndefined();
});

test("front.json names a private socket of its own for the auth listener", () => {
  using scratch = enrollmentScratch();
  const at = (name: string) => join(scratch.directory, name);
  writeFileSync(at("secret"), FRONT_SECRET, { mode: 0o600 });
  mkdirSync(at("shared"));
  Bun.spawnSync(["chmod", "777", at("shared")]);
  const read = (more: object) => {
    const fields = {
      hubUrl: "http://127.0.0.1:8082",
      dashboardOrigin: ORIGIN,
      frontSecretFile: at("secret"),
      socketPath: at("front.sock"),
      ...more,
    };
    writeFileSync(at("front.json"), JSON.stringify(fields));
    return readConfig(at("front.json"));
  };
  expect(read({}).hubAuthSocketPath).toBeUndefined();
  const hubAuthSocketPath = at("auth.sock");
  expect(read({ hubAuthSocketPath })).toMatchObject({ hubAuthSocketPath });
  for (const [more, said] of [
    [{ hubAuthSocketPath: "auth.sock" }, "must be absolute"],
    [{ hubAuthSocketPath: 7 }, "must be an absolute path"],
    [{ hubAuthSocketPath: at("shared/auth.sock") }, "another account"],
    [
      { hubAuthSocketPath, hubSocketPath: hubAuthSocketPath },
      "must be another socket",
    ],
    [
      { hubAuthSocketPath, dashboardOrigin: "http://hub.example.test" },
      "must start with https://",
    ],
  ] as const)
    expect(() => read(more)).toThrow(said);
});
