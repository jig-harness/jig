import { treaty } from "@elysia/eden";
import type { viewer as viewerRoutes } from "./types/viewer";
import assert from "node:assert/strict";
import { createHash, verify } from "node:crypto";
import { chromium, type Request } from "playwright-core";
// These assignments fail compilation if the viewer accepts either shape.
const client = treaty<typeof viewerRoutes>("http://127.0.0.1");
type Poll = Parameters<typeof client.feed.changes.post>[0];
const hostExposed: "v1" extends keyof typeof client ? true : false = false;
const numericCursor: { cursor: number } extends Poll ? true : false = false;
assert(!hostExposed && !numericCursor);

const dir = process.argv[2];
assert.ok(dir?.startsWith("/"));
const { host, signRequest, publicKey }: typeof import("./host") = await import(
  `${dir}/host.js`
);
const { viewer }: typeof import("./viewer") = await import(`${dir}/viewer.js`);

const build = await Bun.build({
  entrypoints: ["client.tsx"],
  target: "browser",
  minify: true,
  metafile: true,
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
});
assert.ok(build.metafile);
const inputs = Object.keys(build.metafile.inputs);
assert.ok(inputs.some((file) => file.endsWith("contract.ts")));
assert.ok(
  !inputs.some((file) =>
    /(host|viewer)\.ts$|node_modules\/elysia\//.test(file),
  ),
  inputs.filter((file) => file.includes("elysia")).join("\n"),
);
const [js] = build.outputs;
assert.ok(js);
assert.doesNotMatch(await js.text(), /private-probe|jig-hub-reply-v1/);
const listen = { hostname: "127.0.0.1", port: 0 };
const privateServer = Bun.serve({ ...listen, fetch: host.fetch });
const app = Bun.serve({
  ...listen,
  fetch(request) {
    switch (new URL(request.url).pathname) {
      case "/":
        return new Response(
          '<!doctype html><link rel="stylesheet" href="/style.css"><script type="module" src="/client.js"></script><body></body>',
          { headers: { "content-type": "text/html" } },
        );
      case "/client.js":
        return new Response(js);
      case "/style.css":
        return new Response(Bun.file("style.css"));
      default:
        return viewer.fetch(request);
    }
  },
});
const post = (
  url: URL,
  route: string,
  body: string | Buffer<ArrayBuffer>,
  signature = "",
) =>
  fetch(new URL(route, url), {
    method: "POST",
    body,
    headers: { "content-type": "application/json", signature },
    signal: AbortSignal.timeout(3000),
  });
const errors: unknown[] = [];
const cleanup: Array<() => Promise<unknown>> = [
  async () => privateServer.stop(true),
  async () => app.stop(true),
];
let chromeVersion = "";
try {
  const valid = '{ "cursor": "a" }';
  assert.equal((await post(app.url, "/v1/private-probe", valid)).status, 404);
  assert.equal(
    (await post(privateServer.url, "/feed/changes", valid)).status,
    404,
  );
  for (const invalid of [
    { cursor: "a", extra: true },
    { cursor: "a", partIndex: "2" },
  ]) {
    assert.equal(
      (await post(app.url, "/feed/changes", JSON.stringify(invalid))).status,
      400,
    );
  }
  const malformed = Buffer.concat([
    Buffer.from('{"cursor":"'),
    Buffer.from([0xff]),
    Buffer.from('"}'),
  ]);
  for (const [text, signed, status] of [
    [valid, valid, 200],
    [valid.replaceAll(" ", ""), valid, 401],
    ["{", valid, 401],
    ["{", "{", 400],
    [malformed, malformed, 400],
    ['{"cursor":"a","admin":true}', '{"cursor":"a","admin":true}', 400],
  ] as const) {
    const res = await post(
      privateServer.url,
      "/v1/private-probe",
      text,
      signRequest(signed),
    );
    assert.equal(res.status, status);
    const raw = await res.bytes();
    const digest = createHash("sha256").update(raw).digest("hex");
    const kind = status === 200 ? "ok" : "error";
    const frame = `jig-hub-reply-v1\ntrial\n1\nnonce\n${kind}\n1\n${status}\n${digest}`;
    const signature = Buffer.from(
      res.headers.get("x-jig-signature") ?? "",
      "base64",
    );
    assert.ok(verify(null, Buffer.from(frame), publicKey, signature));
    assert.equal(
      verify(null, Buffer.from(`${frame}!`), publicKey, signature),
      false,
    );
  }
  const browser = await chromium.launch({ channel: "chrome" });
  chromeVersion = browser.version();
  cleanup.push(async () => browser.close());
  {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    page.on("pageerror", (error) => errors.push(error));
    const states = new Set<string>();
    const requests: string[] = [];
    let injected: Request | undefined;
    const failures: Request[] = [];
    page.on("requestfailed", (request) => failures.push(request));
    page.on("console", (msg) => {
      if (msg.text().startsWith("{")) states.add(msg.text());
      if (msg.type() === "error") console.error(msg.text());
    });
    await page.route("**/feed/changes", (route) => {
      requests.push(route.request().postData() ?? "");
      if (requests.length !== 2) return route.continue();
      injected = route.request();
      return route.abort("connectionreset");
    });
    await page.goto(app.url.href);
    const button = page.getByRole("button", { name: "Reconnect" });
    await page.getByText("a/old/ok").waitFor();
    assert.equal(
      await page.locator("main").evaluate((el) => getComputedStyle(el).padding),
      "16px",
    );
    const disconnected = page.waitForEvent(
      "console",
      (msg) => msg.text() === "disconnected",
    );
    await button.click();
    await disconnected;
    assert.ok(injected);
    assert.equal(failures[0], injected);
    assert.equal(injected.failure()?.errorText, "net::ERR_CONNECTION_RESET");
    assert.equal(await page.locator("output").textContent(), "a/old/ok");
    await button.click();
    await page.getByText("b/new/message/ready").waitFor();
    const pair = [
      { cursor: "a" },
      { cursor: "a", batchId: "split", partIndex: 2 },
    ];
    assert.deepEqual(
      requests.map((text) => JSON.parse(text)),
      [...pair, ...pair],
    );
    assert.deepEqual(
      [...states].map((text) => JSON.parse(text)),
      [
        { cursor: "a", rows: ["old"], inbox: [], health: "ok" },
        { cursor: "b", rows: ["new"], inbox: ["message"], health: "ready" },
      ],
    );
    assert.equal(failures.length, 1);
  }
} catch (error) {
  errors.unshift(error);
} finally {
  for (const result of await Promise.allSettled(cleanup.map((close) => close()))) {
    if (result.status === "rejected") errors.push(result.reason);
  }
}
if (errors.length) throw new AggregateError(errors, "Application trial failed");
console.log(chromeVersion, js.size, "bytes. Signed bytes, isolation and reconnect passed.");
