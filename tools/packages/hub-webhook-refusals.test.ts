// Scope: what the webhook listener reports as refused. A connection that ends
// without a request is no refusal; a refusal names its sender, the kind its
// event header names and the check it failed, never its contents.
import { expect, test } from "bun:test";
import { connect, type Socket } from "node:net";
import type { WebhookStorage } from "../../packages/hub/src/intake/index.ts";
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
} from "./hub-intake-fixture.ts";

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

test("a sender that leaves before the answer is reported as gone, not as a bad request", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await using hub = await openIntake({
    storage: (storage): WebhookStorage => ({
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
  socket.write(
    [
      "POST /webhooks/github HTTP/1.1",
      `Host: ${hub.webhooks.host}`,
      `Content-Length: ${Buffer.byteLength(delivery.body)}`,
      ...delivery.headers.map(([name, value]) => `${name}: ${value}`),
      "",
      delivery.body,
    ].join("\r\n"),
  );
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

test("an event header that is not a short identifier is named unknown", async () => {
  await using hub = await openIntake();
  await hub.send("github", unsigned("pull request; secret=1"));
  const refusal = await eventually("the refusal", () => hub.refusals[0]);
  expect(refusal.event).toBe("unknown");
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

test("the ledger logs each refusal and keeps one hour of them for Health", () => {
  let nowMs = 1_000_000;
  const logged: unknown[] = [];
  const ledger = createWebhookLedger({
    nowMs: () => nowMs,
    log: (input) => logged.push(input),
  });
  ledger.refused(refusal());
  nowMs += 60_000;
  ledger.refused(refusal());
  ledger.refused(
    refusal({ code: "unauthorized", status: 401, check: "signature" }),
  );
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
      fields: {
        ...refusal({ code: "unauthorized", status: 401, check: "signature" }),
        count: 3,
      },
    },
    {
      level: "info",
      event: "hub.webhook.ignored",
      fields: { source: "github", event: "push", count: 1 },
    },
  ]);
  expect(ledger.lastHour()).toEqual([
    { ...refusal(), count: 2, lastAtMs: 1_060_000 },
    {
      ...refusal({ code: "unauthorized", status: 401, check: "signature" }),
      count: 1,
      lastAtMs: 1_060_000,
    },
  ]);
  nowMs = 1_000_000 + 3_600_000;
  expect(ledger.lastHour().map(({ count }) => count)).toEqual([1, 1]);
  nowMs = 1_060_000 + 3_600_000;
  expect(ledger.lastHour()).toEqual([]);
});

test("Health shows the refusals only to a viewer who sees every repository", () => {
  const ledger = { lastHour: () => [{ ...refusal(), count: 1, lastAtMs: 5 }] };
  const base: SourceHealth = {
    hubCircuitBreakers: { complete: true, holds: [] },
    degradedSources: [],
  };
  const health = withWebhookRefusals(
    () => base,
    [{ repoId: "1" }, { repoId: "2" }],
    ledger,
  );
  expect(health?.(["1", "2"])).toEqual({
    ...base,
    webhookRefusals: [{ ...refusal(), count: 1, lastAtMs: 5 }],
  });
  expect(health?.(["1"])).toEqual(base);
  expect(
    withWebhookRefusals(() => base, [{ repoId: "1" }], {
      lastHour: () => [],
    })?.(["1"]),
  ).toEqual(base);
});
