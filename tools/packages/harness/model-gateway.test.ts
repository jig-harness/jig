// The one way out of an isolated agent's network, spoken to directly: which
// address it takes as the model's, and which connections it refuses. What an
// admitted connection may ask is held-hosts.test.ts's.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANTIGRAVITY_HOSTS_ENV,
  antigravityHostsOf,
} from "../../../packages/harness/src/antigravity.ts";
import {
  askGateway,
  modelHostOf,
  openHeldGateway,
} from "../../../packages/harness/src/model-gateway.ts";

const MODEL = { host: "127.0.0.1", port: 0 };
const scratch = mkdtempSync(join(tmpdir(), "jig-gateway-"));
const path = join(scratch, "model.sock");
const reached: Socket[] = [];
let model: Server;
let close: (() => void) | undefined;
beforeAll(async () => {
  model = createServer((socket) => reached.push(socket));
  await new Promise<void>((done) => model.listen(0, MODEL.host, done));
  const address = model.address();
  MODEL.port = typeof address === "object" ? (address?.port ?? 0) : 0;
  const opened = await openHeldGateway(path, [MODEL]);
  if (!opened.ok) throw new Error(opened.reason);
  close = opened.value;
});
afterAll(() => {
  close?.();
  model.close();
  for (const socket of reached) socket.destroy();
  rmSync(scratch, { recursive: true, force: true });
});

test("only an https address is the model's", () => {
  const at = (url: string) => modelHostOf({ ANTHROPIC_BASE_URL: url });
  expect(modelHostOf({})).toEqual({
    ok: true,
    value: { host: "api.anthropic.com", port: 443 },
  });
  expect(at("https://models.example:8443/v1")).toEqual({
    ok: true,
    value: { host: "models.example", port: 8443 },
  });
  for (const url of ["http://models.example", "models.example", "file:///x"])
    expect(at(url)).toMatchObject({ code: "dependency-unavailable" });
});

test("a connection is admitted for the model's host and port alone, and within the head's size", async () => {
  const target = `${MODEL.host}:${MODEL.port}`;
  const asked = (what: string) => askGateway(path, what, 5_000);
  expect(await asked(target)).toBe("200");
  // The gateway holds it: the model is asked only for a request addressed to it.
  expect(reached).toHaveLength(0);
  const long = `${target} HTTP/1.1\r\nX: ${"x".repeat(9_000)}\r\nY:`;
  for (const other of [`${MODEL.host}:1`, `localhost:${MODEL.port}`, long])
    expect(await asked(other)).toBe("403");
  expect(reached).toHaveLength(0);
});

test("an answer that comes in pieces is read whole", async () => {
  const pieces = join(scratch, "pieces.sock");
  const server = createServer((socket) => {
    socket.write("HTTP/1.1 4");
    setTimeout(() => socket.end("03 Forbidden\r\n\r\n"), 50);
  });
  await new Promise<void>((done) => server.listen(pieces, done));
  expect(await askGateway(pieces, "forge.example:443", 5_000)).toBe("403");
  server.close();
});

test("a gateway for several hosts takes each of them and nothing else", async () => {
  const own = mkdtempSync(join(tmpdir(), "jig-gateway-several-"));
  const several = join(own, "several.sock");
  const opened = await openHeldGateway(several, [
    { host: "oauth.invalid", port: 443 },
    MODEL,
  ]);
  if (!opened.ok) throw new Error(opened.reason);
  for (const one of ["oauth.invalid:443", `${MODEL.host}:${MODEL.port}`])
    expect(await askGateway(several, one, 5_000)).toBe("200");
  for (const other of ["play.invalid:443", `${MODEL.host}:${MODEL.port + 1}`])
    expect(await askGateway(several, other, 5_000)).toBe("403");
  expect(reached).toHaveLength(0);
  opened.value();
  rmSync(own, { recursive: true, force: true });
});

test("Antigravity reaches Google's model hosts, or the ones it is given", () => {
  expect(antigravityHostsOf({})).toEqual({
    ok: true,
    value: [
      { host: "cloudcode-pa.googleapis.com", port: 443 },
      { host: "daily-cloudcode-pa.googleapis.com", port: 443 },
      { host: "oauth2.googleapis.com", port: 443 },
    ],
  });
  expect(
    antigravityHostsOf({ [ANTIGRAVITY_HOSTS_ENV]: "models.example:8443" }),
  ).toEqual({ ok: true, value: [{ host: "models.example", port: 8443 }] });
  for (const bad of ["models.example", "*.example:443", "a:99999", "a:443/x"])
    expect(antigravityHostsOf({ [ANTIGRAVITY_HOSTS_ENV]: bad })).toMatchObject({
      code: "dependency-unavailable",
    });
});
