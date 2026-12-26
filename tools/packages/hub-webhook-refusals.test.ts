// Scope: what the webhook listener reports as refused. A connection that ends
// without a request is no refusal; a refusal names its sender, the kind its
// event header names and the check it failed, never its contents.
import { expect, spyOn, test } from "bun:test";
import { ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import {
  createWebhookLedger,
  withWebhookRefusals,
} from "../../packages/hub/src/program/webhook-ledger.ts";
import type { SourceHealth } from "../../packages/hub/src/program/source-health.ts";
import type { WebhookRefusal } from "../../packages/hub/src/server/types.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import {
  githubDelivery,
  openIntake,
  pullEvent,
  replied,
  repository,
  written,
} from "./hub-intake-fixture.ts";
import { sendRequest } from "./hub-server-wire.ts";

async function opened(target: URL): Promise<Socket> {
  const socket = connect(Number(target.port), target.hostname);
  // A reset the test makes itself surfaces here; it is what is under test.
  socket.on("error", () => undefined);
  await new Promise((resolve) => socket.once("connect", resolve));
  return socket;
}

/** One delivery on a kept-alive connection, and its reply's head. */
async function deliverKeptAlive(target: URL, body: string, headers: string[]) {
  const socket = await opened(target);
  const head = new Promise<string>((resolve) => {
    let text = "";
    socket.on("data", (chunk) => {
      text += chunk.toString("utf8");
      if (text.includes("\r\n\r\n")) resolve(text);
    });
  });
  socket.write(
    [
      "POST /webhooks/github HTTP/1.1",
      `Host: ${target.host}`,
      "Content-Type: application/json",
      "Connection: keep-alive",
      `Content-Length: ${Buffer.byteLength(body)}`,
      ...headers,
      "",
      body,
    ].join("\r\n"),
  );
  return { socket, head: await head };
}

const unsigned = (event = "pull_request") =>
  githubDelivery("{}", { secret: "not-the-secret", event });

test("a connection reset without a request in flight is no refused delivery", async () => {
  await using hub = await openIntake();
  const delivery = githubDelivery(pullEvent());
  const { socket, head } = await deliverKeptAlive(
    hub.webhooks,
    delivery.body,
    delivery.headers.map(([name, value]) => `${name}: ${value}`),
  );
  expect(head).toStartWith("HTTP/1.1 202");
  socket.resetAndDestroy();
  const idle = await opened(hub.webhooks);
  idle.resetAndDestroy();
  // A refusal that must come proves the listener handled both resets first.
  expect(replied(await hub.send("github", unsigned()))).toMatchObject({
    status: 401,
  });
  await eventually("the unsigned delivery's refusal", () => hub.refusals[0]);
  expect(hub.refusals).toEqual([
    {
      code: "unauthorized",
      status: 401,
      source: "github",
      event: "pull_request",
      check: "signature",
    },
  ]);
});

function deliveryBytes(
  target: URL,
  delivery: ReturnType<typeof githubDelivery>,
) {
  return [
    "POST /webhooks/github HTTP/1.1",
    `Host: ${target.host}`,
    `Content-Length: ${Buffer.byteLength(delivery.body)}`,
    ...delivery.headers.map(([name, value]) => `${name}: ${value}`),
    "",
    delivery.body,
  ].join("\r\n");
}

test("a sender that leaves before the answer is reported as gone, not as a bad request", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await using hub = await openIntake({
    storage: (storage) => ({
      ...storage,
      async recordWebhookDelivery(delivery) {
        entered.resolve();
        await release.promise;
        return storage.recordWebhookDelivery(delivery);
      },
    }),
  });
  const delivery = githubDelivery(pullEvent(), { event: "check_suite" });
  const socket = await opened(hub.webhooks);
  socket.write(deliveryBytes(hub.webhooks, delivery));
  await entered.promise;
  socket.destroy();
  try {
    const refusal = await eventually(
      "the sender-left report",
      () => hub.refusals[0],
    );
    expect(refusal).toMatchObject({
      source: "github",
      event: "check_suite",
      check: "sender-left",
    });
  } finally {
    release.resolve();
  }
});

test("complete deliveries that wait for a slow disk are kept although their senders left", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const recorded: unknown[] = [];
  await using hub = await openIntake({
    isWriting: true,
    storage: (storage) => ({
      ...storage,
      async recordWebhookDelivery(delivery) {
        entered.resolve();
        await release.promise;
        const outcome = await storage.recordWebhookDelivery(delivery);
        recorded.push(outcome.ok);
        return outcome;
      },
    }),
  });
  // Four have a place in the lane, the others stand in line for one.
  const sockets = await Promise.all(
    Array.from({ length: 10 }, async (_, index) => {
      const socket = await opened(hub.webhooks);
      socket.write(
        deliveryBytes(
          hub.webhooks,
          githubDelivery(pullEvent(), { deliveryId: `left-${index}` }),
        ),
      );
      return socket;
    }),
  );
  await entered.promise;
  // Time for the listener to read ten small deliveries from loopback. No
  // flush comes before them: `release` stands for the disk here, so a slow
  // one can't shorten this.
  await Bun.sleep(200);
  for (const socket of sockets) socket.destroy();
  await eventually("ten reports", () => hub.refusals.length === 10);
  release.resolve();
  await eventually("ten recorded deliveries", () => recorded.length === 10);
  expect(recorded).toEqual(Array(10).fill(true));
});

test("a stored delivery whose answer was lost is applied once on retry", async () => {
  const stored = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await using hub = await openIntake({
    storage: (storage) => ({
      ...storage,
      async recordWebhookDelivery(delivery) {
        const result = await storage.recordWebhookDelivery(delivery);
        if (result.ok && result.changed) {
          stored.resolve();
          await release.promise;
        }
        return result;
      },
    }),
  });
  const delivery = githubDelivery(pullEvent());
  const socket = await opened(hub.webhooks);
  socket.write(deliveryBytes(hub.webhooks, delivery));
  try {
    await stored.promise;
    socket.resetAndDestroy();
    await eventually("the refusal after the write", () => hub.refusals[0]);
    expect(hub.refusals).toMatchObject([{ check: "sender-left" }]);
  } finally {
    release.resolve();
  }
  expect(replied(await hub.send("github", delivery))).toEqual({
    status: 200,
    result: "duplicate",
  });
  expect(written(hub.db).obligations).toMatchObject([
    { watermark: 1, applied: 0 },
  ]);
  await hub.drain();
  const { deliveries, obligations, work } = written(hub.db);
  expect(deliveries).toHaveLength(1);
  expect(obligations).toMatchObject([{ watermark: 1, applied: 1 }]);
  expect(work).toMatchObject([{ applied: 1 }]);
});

test("a connection that closes as the hub writes the acknowledgement is reported", async () => {
  await using hub = await openIntake();
  const deliveryId = "disconnect-on-acknowledgement";
  const delivery = githubDelivery(pullEvent(), { deliveryId });
  const end = ServerResponse.prototype.end;
  const disconnect = spyOn(ServerResponse.prototype, "end").mockImplementation(
    function (this: ServerResponse, ...args: unknown[]) {
      if (
        this.statusCode === 202 &&
        this.req.headers["x-github-delivery"] === deliveryId
      )
        return this.destroy();
      return Reflect.apply(end, this, args);
    },
  );
  try {
    await expect(hub.send("github", delivery)).rejects.toThrow();
  } finally {
    disconnect.mockRestore();
  }
  await eventually("the failed acknowledgement", () => hub.refusals[0], 500);
  expect(hub.refusals).toMatchObject([
    { source: "github", check: "sender-left" },
  ]);
  expect(written(hub.db).deliveries).toHaveLength(1);
});

test("each refusal names its sender, event kind and failed check, and a malformed body stays 400", async () => {
  await using hub = await openIntake();
  const cases: [ReturnType<typeof githubDelivery>, number, string][] = [
    [githubDelivery("not json", { event: "issues" }), 400, "body"],
    [githubDelivery("[1]", { event: "issues" }), 400, "body"],
    [githubDelivery(pullEvent({ pull_request: { number: -1 } })), 400, "shape"],
    [unsigned("pull_request_review"), 401, "signature"],
    [githubDelivery(pullEvent({ repository: repository(1002) })), 401, "scope"],
  ];
  for (const [delivery, status] of cases)
    expect(replied(await hub.send("github", delivery)).status).toBe(status);
  await eventually("every refusal", () => hub.refusals.length === 5);
  expect(
    hub.refusals.map(({ status, event, check, source }) => [
      status,
      source,
      event,
      check,
    ]),
  ).toEqual([
    [400, "github", "issues", "body"],
    [400, "github", "issues", "body"],
    [400, "github", "pull_request", "shape"],
    [401, "github", "pull_request_review", "signature"],
    [401, "github", "pull_request", "scope"],
  ]);
});

test("an event header is reported only as a known kind, never as what a caller wrote", async () => {
  await using hub = await openIntake();
  await hub.send(
    "github",
    unsigned("ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
  );
  await hub.send("github", unsigned("pull request; secret=1"));
  await hub.send("github", {
    body: "{}",
    headers: [["X-Hub-Signature-256", `sha256=${"0".repeat(64)}`]],
  });
  // Another sender's header is not read.
  await hub.send("github", {
    body: "{}",
    headers: [
      ["X-Hub-Signature-256", `sha256=${"0".repeat(64)}`],
      ["Linear-Event", "Issue"],
    ],
  });
  await eventually("four refusals", () => hub.refusals.length === 4);
  expect(hub.refusals.map(({ event }) => event)).toEqual([
    "other",
    "other",
    "unknown",
    "unknown",
  ]);
});

test("a sender that leaves before its whole body came is reported as gone", async () => {
  await using hub = await openIntake();
  const delivery = githubDelivery(pullEvent(), { event: "issues" });
  const socket = await opened(hub.webhooks);
  socket.end(deliveryBytes(hub.webhooks, delivery).slice(0, -1));
  const refusal = await eventually(
    "the sender-left report",
    () => hub.refusals[0],
  );
  // Before the request is whole, which sender and kind it was is not known.
  expect(refusal).toMatchObject({ check: "sender-left", status: 400 });
  expect(written(hub.db).deliveries).toEqual([]);
});

test("an unknown sender and an oversized request have named refusals", async () => {
  await using hub = await openIntake();
  const delivery = githubDelivery(pullEvent());
  const unknown = await sendRequest(hub.webhooks, {
    ...delivery,
    path: "/webhooks/unknown",
  });
  const oversized = await sendRequest(hub.webhooks, {
    path: "/webhooks/github",
    headers: [
      ...delivery.headers,
      ["Content-Length", String(25 * 1024 * 1024 + 1)],
    ],
  });
  expect([unknown.status, oversized.status]).toEqual([404, 413]);
  expect(hub.refusals).toMatchObject([
    { source: "unknown", event: "unknown", check: "route" },
    { source: "github", event: "pull_request", check: "size" },
  ]);
  expect(hub.handled).toEqual([]);
});

test("a request the HTTP parser refuses stays a reported 400", async () => {
  await using hub = await openIntake();
  const socket = await opened(hub.webhooks);
  const head = new Promise<string>((resolve) =>
    socket.once("data", (chunk) => resolve(chunk.toString("utf8"))),
  );
  socket.write("NOT HTTP AT ALL\r\n\r\n");
  expect(await head).toStartWith("HTTP/1.1 400");
  socket.destroy();
  const refusal = await eventually("the refusal", () => hub.refusals[0]);
  expect(refusal).toMatchObject({ status: 400, check: "http" });
});

test("a signed delivery of a kind the hub does not use is answered 2xx and counted", async () => {
  await using hub = await openIntake();
  const reply = await hub.send(
    "github",
    githubDelivery(
      { ref: "refs/heads/main", repository: repository() },
      { event: "push" },
    ),
  );
  expect(replied(reply)).toEqual({ status: 200, result: "ignored" });
  expect(hub.ignored).toEqual(["github/push"]);
  expect(hub.refusals).toEqual([]);
});

const refusal = (overrides: Partial<WebhookRefusal> = {}): WebhookRefusal => ({
  code: "invalid-request",
  status: 400,
  source: "github",
  event: "check_suite",
  check: "sender-left",
  ...overrides,
});

test("the ledger logs each refusal and counts the last hour exactly for Health", () => {
  let nowMs = 1_000_000;
  const logged: unknown[] = [];
  const ledger = createWebhookLedger({
    nowMs: () => nowMs,
    log: (input) => logged.push(input),
  });
  const signature = refusal({
    code: "unauthorized",
    status: 401,
    check: "signature",
  });
  ledger.refused(refusal());
  nowMs += 60_000;
  ledger.refused(refusal());
  ledger.refused(signature);
  ledger.ignored("github", "push");
  expect(logged).toEqual([
    {
      level: "warn",
      event: "hub.webhook.refused",
      fields: { ...refusal(), count: 1 },
    },
    {
      level: "warn",
      event: "hub.webhook.refused",
      fields: { ...refusal(), count: 2 },
    },
    {
      level: "warn",
      event: "hub.webhook.refused",
      fields: { ...signature, count: 3 },
    },
    {
      level: "info",
      event: "hub.webhook.ignored",
      fields: { source: "github", event: "push", count: 1 },
    },
  ]);
  expect(ledger.lastHour()).toEqual({
    total: 3,
    groups: [
      { ...refusal(), count: 2, lastAtMs: 1_060_000 },
      { ...signature, count: 1, lastAtMs: 1_060_000 },
    ],
  });
  // The hour is counted to the second, neither early nor late.
  nowMs = 1_000_000 + 3_599_000;
  expect(ledger.lastHour()?.total).toBe(3);
  nowMs = 1_000_000 + 3_600_000;
  expect(ledger.lastHour()?.total).toBe(2);
  nowMs = 1_060_000 + 3_599_000;
  expect(ledger.lastHour()?.total).toBe(2);
  nowMs = 1_060_000 + 3_600_000;
  expect(ledger.lastHour()).toBeUndefined();
});

test("Health shows the largest groups and the exact total of a flood", () => {
  const ledger = createWebhookLedger({
    nowMs: () => 5_000_000,
    log: () => undefined,
  });
  for (let n = 0; n < 40; n += 1) ledger.refused(refusal({ status: 400 + n }));
  for (let n = 0; n < 20_000; n += 1) ledger.refused(refusal());
  const hour = ledger.lastHour();
  expect(hour?.total).toBe(20_040);
  expect(hour?.groups).toHaveLength(32);
  expect(hour?.groups[0]).toMatchObject({ status: 400, count: 20_001 });
});

test("repeated refusals cannot crowd the log, and each counts in Health", () => {
  let nowMs = 5_000_000;
  const logged: unknown[] = [];
  const ledger = createWebhookLedger({
    nowMs: () => nowMs,
    log: (input) => logged.push(input),
  });
  const invalid = refusal({
    code: "unauthorized",
    status: 401,
    check: "signature",
  });
  for (let n = 0; n < 100; n += 1) ledger.refused(invalid);
  ledger.refused(refusal());
  nowMs += 60_000;
  ledger.refused(invalid);
  expect(logged).toMatchObject([
    { fields: { check: "signature", count: 1 } },
    { fields: { check: "sender-left", count: 101 } },
    { fields: { check: "signature", count: 102 } },
  ]);
  expect(ledger.lastHour()?.total).toBe(102);
});

test("Health shows the refusals only to a viewer who sees every repository", () => {
  const hour = { total: 1, groups: [{ ...refusal(), count: 1, lastAtMs: 5 }] };
  const base: SourceHealth = {
    hubCircuitBreakers: { complete: true, holds: [] },
    degradedSources: [],
  };
  // Health asks with stable repository IDs, never the grant slugs.
  const repositories = [
    { repositoryId: "101", repoId: "owner/one" },
    { repositoryId: "102", repoId: "owner/two" },
  ];
  const health = withWebhookRefusals(() => base, repositories, {
    lastHour: () => hour,
  });
  expect(health(["101", "102"])).toEqual({ ...base, webhookRefusals: hour });
  expect(health(["101"])).toEqual(base);
  expect(health(["owner/one", "owner/two"])).toEqual(base);
  expect(
    withWebhookRefusals(() => base, repositories, {
      lastHour: () => undefined,
    })(["101", "102"]),
  ).toEqual(base);
});

test("Health shows the refusals without source health when the Hub reads no sources", () => {
  const hour = { total: 1, groups: [{ ...refusal(), count: 1, lastAtMs: 5 }] };
  const repositories = [
    { repositoryId: "101", repoId: "owner/one" },
    { repositoryId: "102", repoId: "owner/two" },
  ];
  const health = withWebhookRefusals(undefined, repositories, {
    lastHour: () => hour,
  });
  expect(health(["101", "102"])).toEqual({ webhookRefusals: hour });
  expect(health(["101"])).toEqual({});
  expect(health(["owner/one", "owner/two"])).toEqual({});
  expect(
    withWebhookRefusals(undefined, repositories, {
      lastHour: () => undefined,
    })(["101", "102"]),
  ).toEqual({});
});
