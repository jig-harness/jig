// The one way out of an isolated agent's network, spoken to directly: which
// address it takes as the model's, and which requests it refuses.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  askGateway,
  modelHostOf,
  openGateway,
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
  const opened = await openGateway(path, MODEL);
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

test("a request goes to the model's host and port alone, and within the head's size", async () => {
  const target = `${MODEL.host}:${MODEL.port}`;
  const asked = (what: string) => askGateway(path, what, 5_000);
  expect(await asked(target)).toBe("200");
  expect(reached).toHaveLength(1);
  const long = `${target} HTTP/1.1\r\nX: ${"x".repeat(9_000)}\r\nY:`;
  for (const other of [`${MODEL.host}:1`, `localhost:${MODEL.port}`, long])
    expect(await asked(other)).toBe("403");
  expect(reached).toHaveLength(1);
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
