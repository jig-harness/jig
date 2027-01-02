// Scope: the front's part in the dashboard's sign-in through the Hub's GitHub
// App: which requests it passes to GitHub, with which fields, and what of
// GitHub's answer reaches the page. The Hub is never asked.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFront } from "../../packages/front/src/front.ts";

const ORIGIN = "https://hub.example.test";
const CLIENT_ID = "Iv23exampleclient";
const SERVE = "http://localhost";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

const asked: { path: string; form: Record<string, string> }[] = [];
let hubAsked = 0;
let github: ReturnType<typeof Bun.serve>;
let hub: ReturnType<typeof Bun.serve>;
const directory = mkdtempSync(join(tmpdir(), "jig-front-sign-in-"));

beforeAll(() => {
  github = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const form = Object.fromEntries(
        new URLSearchParams(await request.text()),
      );
      asked.push({ path, form });
      return path === "/login/device/code"
        ? Response.json({
            device_code: "abc123",
            user_code: "WDJB-MJHT",
            verification_uri: "https://github.com/login/device",
            expires_in: 900,
            interval: 5,
            secret_detail: "kept back",
          })
        : Response.json({
            access_token: `ghu_${"a".repeat(36)}`,
            expires_in: 28_800,
            refresh_token: `ghr_${"b".repeat(76)}`,
            refresh_token_expires_in: 15_811_200,
            token_type: "bearer",
            scope: "",
          });
    },
  });
  hub = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      hubAsked += 1;
      return new Response("hub");
    },
  });
});
afterAll(async () => {
  await github.stop(true);
  await hub.stop(true);
  rmSync(directory, { recursive: true, force: true });
});

async function front(clientId: string | undefined = CLIENT_ID) {
  const unix = join(directory, `${crypto.randomUUID()}.sock`);
  const server = createFront({
    hubUrl: hub.url.origin,
    dashboardOrigin: ORIGIN,
    secret: "f".repeat(32),
    githubOrigin: github.url.origin,
    signInBodyMs: 200,
    ...(clientId ? { githubAppClientId: clientId } : {}),
  });
  await new Promise<void>((resolve) => server.listen(unix, resolve));
  return {
    unix,
    offer: () =>
      fetch(`${SERVE}/github/app`, {
        unix,
        headers: {
          "X-Forwarded-Host": new URL(ORIGIN).host,
          "Tailscale-User-Login": "alice@example.com",
          "X-Forwarded-For": "192.0.2.7",
        },
      }),
    post: (path: string, body: object, headers: Record<string, string> = {}) =>
      fetch(`${SERVE}${path}`, {
        unix,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-Host": new URL(ORIGIN).host,
          "Tailscale-User-Login": "alice@example.com",
          "X-Forwarded-For": "192.0.2.7",
          Origin: ORIGIN,
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    [Symbol.dispose]() {
      server.closeAllConnections();
      server.close();
    },
  };
}

test("a person's page gets a device code for the Hub's App and nothing else of the answer", async () => {
  using page = await front();
  asked.length = 0;
  // The page cannot name another App.
  const response = await page.post("/github/device/code", {});
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({
    device_code: "abc123",
    user_code: "WDJB-MJHT",
    verification_uri: "https://github.com/login/device",
    expires_in: 900,
    interval: 5,
  });
  expect(asked).toEqual([
    { path: "/login/device/code", form: { client_id: CLIENT_ID } },
  ]);
  expect(hubAsked).toBe(0);
});

test("a token step passes only the flow's fields, and the tokens go to the page", async () => {
  using page = await front();
  asked.length = 0;
  const refresh = `ghr_${"c".repeat(76)}`;
  const response = await page.post("/github/access-token", {
    refresh_token: refresh,
    grant_type: "refresh_token",
  });
  expect(await response.json()).toMatchObject({
    access_token: expect.stringMatching(/^ghu_/),
    refresh_token: expect.stringMatching(/^ghr_/),
    expires_in: 28_800,
  });
  expect(asked).toEqual([
    {
      path: "/login/oauth/access_token",
      form: {
        client_id: CLIENT_ID,
        refresh_token: refresh,
        grant_type: "refresh_token",
      },
    },
  ]);
});

test("the tokens of a step reach only the page: the Hub is not asked, and nothing is logged or cached", async () => {
  using page = await front();
  const outputs = [
    ...(["log", "info", "warn", "error"] as const).map((name) =>
      spyOn(console, name),
    ),
    spyOn(process.stdout, "write"),
    spyOn(process.stderr, "write"),
  ];
  try {
    const response = await page.post("/github/access-token", {
      grant_type: DEVICE_GRANT,
      device_code: "abc123",
    });
    expect(await response.text()).toContain("ghu_");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(hubAsked).toBe(0);
    for (const output of outputs) expect(output).not.toHaveBeenCalled();
  } finally {
    for (const output of outputs) output.mockRestore();
  }
});

test("another site, an unknown field, a stranger or a front without an App asks GitHub nothing", async () => {
  asked.length = 0;
  {
    using page = await front();
    const refused = [
      await page.post(
        "/github/device/code",
        {},
        { Origin: "https://evil.test" },
      ),
      await page.post("/github/device/code", { client_id: "another-app" }),
      await page.post("/github/access-token", { client_secret: "x" }),
      await page.post("/github/access-token", { grant_type: "password" }),
      // Each step has exactly its own fields.
      await page.post("/github/access-token", {}),
      await page.post("/github/access-token", { grant_type: "refresh_token" }),
      await page.post("/github/access-token", {
        grant_type: "refresh_token",
        device_code: "abc123",
      }),
      await page.post("/github/access-token", {
        grant_type: DEVICE_GRANT,
        refresh_token: `ghr_${"c".repeat(76)}`,
      }),
      await page.post("/github/access-token", {
        grant_type: DEVICE_GRANT,
        device_code: "abc123",
        refresh_token: `ghr_${"c".repeat(76)}`,
      }),
      await page.post(
        "/github/device/code",
        {},
        { "Tailscale-User-Login": "" },
      ),
    ];
    expect(refused.map(({ status }) => status)).toEqual([
      403, 400, 400, 400, 400, 400, 400, 400, 400, 403,
    ]);
  }
  {
    using page = await front("");
    expect((await page.post("/github/device/code", {})).status).toBe(404);
  }
  expect(asked).toEqual([]);
  expect(hubAsked).toBe(0);
});

test("a field named like a built-in property is refused, and the front keeps serving", async () => {
  asked.length = 0;
  using page = await front();
  for (const name of ["constructor", "toString", "__proto__"]) {
    const response = await page.post(
      "/github/access-token",
      // A computed name makes even `__proto__` a field of its own.
      { grant_type: "refresh_token", [name]: "x" },
    );
    expect(response.status).toBe(400);
  }
  expect((await page.offer()).status).toBe(200);
  expect(asked).toEqual([]);
});

test("the page learns whether the front knows the App", async () => {
  for (const [clientId, signIn] of [
    [CLIENT_ID, true],
    ["", false],
  ] as const) {
    using page = await front(clientId);
    const response = await page.offer();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ signIn });
  }
});

test("a page that stops sending a step loses its connection, and GitHub is not asked", async () => {
  asked.length = 0;
  using page = await front();
  const closed = Promise.withResolvers<void>();
  const socket = connect(page.unix, () => {
    socket.write(
      [
        "POST /github/access-token HTTP/1.1",
        "Host: localhost",
        `X-Forwarded-Host: ${new URL(ORIGIN).host}`,
        "Tailscale-User-Login: alice@example.com",
        "X-Forwarded-For: 192.0.2.7",
        `Origin: ${ORIGIN}`,
        "Content-Type: application/json",
        "Content-Length: 100",
        "",
        '{"grant_type":',
      ].join("\r\n"),
    );
  });
  socket.on("close", () => closed.resolve());
  socket.on("error", () => closed.resolve());
  socket.resume();
  await closed.promise;
  expect(asked).toEqual([]);
}, 5_000);
