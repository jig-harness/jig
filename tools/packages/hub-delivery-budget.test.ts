// Scope: which issues a delivery names are still read when background reads
// have used their share of the hour's requests.
import { expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { startDeadline } from "../../packages/hub/src/core/clock.ts";
import { governedCall } from "../../packages/hub/src/core/governed-call.ts";
import { createDispatch } from "../../packages/hub/src/program/dispatch.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import { governance, KEYS } from "../../packages/hub/src/program/sources.ts";
import type {
  HubRequest,
  WebhookSource,
} from "../../packages/hub/src/server/types.ts";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import {
  INSTANCE,
  LINEAR_PARTITION,
  makeIssue,
  openLinearHub,
  PICKUP_LABEL,
  REPO,
  REPO_ID,
  TEAM,
  WORKSPACE,
} from "./hub-linear-fixture.ts";
import { claim } from "./hub-offers-fixture.ts";
import { SECRETS } from "./hub-sources-fixture.ts";
import { LOCATION } from "./source-bindings/github-registry.ts";

/** An event as a verified delivery brings it to its handler. */
const event = (message: object) =>
  ({
    message,
    rawBody: new TextEncoder().encode(JSON.stringify(message)),
    signal: new AbortController().signal,
  }) as unknown as HubRequest;

async function signed(
  intake: Awaited<ReturnType<typeof openLinearHub>>["intake"],
  source: WebhookSource,
  message: object,
) {
  const request = event(message);
  const digest = createHmac("sha256", SECRETS[source][0])
    .update(request.rawBody)
    .digest("hex");
  const headers = new Headers(
    source === "linear"
      ? { "linear-signature": digest }
      : { "x-hub-signature-256": `sha256=${digest}` },
  );
  expect(
    await intake.webhook(
      { source, headers, body: request.rawBody, instanceId: INSTANCE },
      request.signal,
      Number.MAX_SAFE_INTEGER,
    ),
  ).toBe(true);
  const handle = intake.handlers[source];
  if (!handle) throw new Error(`Missing ${source} webhook handler`);
  return await handle(request);
}

const CALLS = 10;
const HOUR_MS = 3_600_000;

test("an issue that a delivery names is read while the first listing has used its share", async () => {
  await using env = await openLinearHub({
    callsPerHour: CALLS,
    pageSize: 50,
    linearWebhooks: true,
    linearPickupLabel: PICKUP_LABEL,
    overrideLinear(request) {
      if (request.operation !== "JigLinearIssueState") return undefined;
      return Response.json({
        data: {
          organization: { id: WORKSPACE },
          issue: {
            id: request.variables.issue,
            team: { id: TEAM },
            state: { type: "unstarted" },
            assignee: null,
          },
        },
      });
    },
  });
  const { linearServer, clock, intake, hub } = env;
  for (let index = 1; index <= 600; index += 1)
    linearServer.issues.set(
      `iss-${index}`,
      makeIssue(`iss-${index}`, { labels: [] }),
    );
  const windowOf = () => Math.floor(clock.wallMs() / HOUR_MS);
  const known = (id: string) =>
    hub.hub.sourceItem(LINEAR_PARTITION, issueTarget(TEAM, id));
  const deliver = (id: string) =>
    signed(intake, "linear", {
      type: "Issue",
      action: "update",
      organizationId: WORKSPACE,
      webhookTimestamp: clock.wallMs(),
      createdAt: new Date(clock.wallMs()).toISOString(),
      data: {
        id,
        teamId: TEAM,
        updatedAt: linearServer.issues.get(id)?.updatedAt,
      },
    });

  await using _running = intake.start();
  await env.pass(() => linearServer.requests.length >= CALLS * 0.8);
  const window = windowOf();
  const listed = linearServer.requests.length;
  // Another pass of the listing sends nothing: its share is spent.
  await env.pass(() => false, 301_000).catch(() => undefined);
  expect(windowOf()).toBe(window);
  expect(linearServer.requests).toHaveLength(listed);

  const waiting = [...linearServer.issues.keys()].filter((id) => !known(id));
  expect(waiting.length).toBeGreaterThan(CALLS - listed);
  const [named = "", noisy = ""] = waiting;
  linearServer.issues.set(named, makeIssue(named));
  expect((await deliver(named)).status).toBe(200);
  await env.pass(() => known(named) !== undefined, 15_000);
  expect(linearServer.requests).toHaveLength(listed + 1);

  // Repeated updates to one issue share the same limit as updates to others.
  for (let change = 1; change <= CALLS; change += 1) {
    linearServer.issues.set(
      noisy,
      makeIssue(noisy, {
        labels: [],
        updatedAt: new Date(clock.wallMs() + change).toISOString(),
      }),
    );
    expect((await deliver(noisy)).status).toBe(200);
  }
  await env.pass(() => false, 5_000).catch(() => undefined);
  expect(linearServer.requests).toHaveLength(listed + 1);
  for (const id of waiting.slice(1)) await deliver(id);
  await env.pass(() => false, 60_000).catch(() => undefined);
  expect(windowOf()).toBe(window);
  expect(
    await intake.issues?.linear?.startOf?.(
      TEAM,
      named,
      new AbortController().signal,
    ),
  ).toBe("ready");
  expect(linearServer.requests.at(-1)?.operation).toBe("JigLinearIssueState");
  expect(linearServer.requests.length).toBeLessThanOrEqual(CALLS);

  const source = intake.issues;
  if (!source) throw new Error("Missing issues source");
  await createPickups({
    storage: hub.hub,
    clock,
    random: randomBytes,
    source,
    inTurn: (run) => run(),
  }).evaluate(AbortSignal.timeout(5_000));
  const offered = await env.feed.poll(null);
  expect(offered.events).toMatchObject([
    {
      kind: "work.offered",
      payload: { workId: `issue:${WORKSPACE}:${TEAM}:${named}` },
    },
  ]);
  expect(await claim(env, offered)).toMatchObject({ ok: true });
}, 60_000);

test("due Linear issues can use spare listing capacity", async () => {
  await using env = await openLinearHub({
    callsPerHour: 10,
    linearWebhooks: true,
  });
  const { linearServer, clock, hub, intake } = env;
  for (const id of ["done-1", "done-2"]) {
    linearServer.issues.set(
      id,
      makeIssue(id, {
        state: { name: "Done", type: "completed" },
        completedAt: new Date(clock.wallMs()).toISOString(),
      }),
    );
    expect(
      (
        await signed(intake, "linear", {
          type: "Issue",
          action: "update",
          organizationId: WORKSPACE,
          webhookTimestamp: clock.wallMs(),
          createdAt: new Date(clock.wallMs()).toISOString(),
          data: {
            id,
            teamId: TEAM,
            updatedAt: new Date(clock.wallMs()).toISOString(),
          },
        })
      ).status,
    ).toBe(200);
  }
  await using _running = intake.start();
  await env.pass(
    () =>
      ["done-1", "done-2"].every(
        (id) =>
          hub.hub.sourceItem(LINEAR_PARTITION, issueTarget(TEAM, id))
            ?.workflow === "done",
      ),
    15_000,
  );
  expect(
    linearServer.requests.filter(
      ({ operation }) => operation === "JigLinearIssue",
    ),
  ).toHaveLength(2);
}, 60_000);

test("a GitHub issue that gets the pickup label is read after the repository's share is spent", async () => {
  await using env = await openLinearHub({
    githubCallsPerHour: 10,
    githubPickupLabel: PICKUP_LABEL,
  });
  const { apis, clock, intake } = env;
  const at = () => new Date(clock.wallMs()).toISOString();
  const deliver = (message: object) =>
    signed(intake, "github", {
      repository: {
        id: Number(REPO_ID),
        owner: { id: Number(LOCATION.ownerId) },
      },
      ...message,
    });
  const reads = (operation: string) =>
    apis.asked.filter((asked) => asked === operation);
  const pause = (ms: number) =>
    env.pass(() => false, ms).catch(() => undefined);

  await using _running = intake.start();
  // The listings already take most of the repository's share. The source
  // scheduler drains a delivery's work in the pass that reads it, so four
  // commits leave the first reads inside the share; a larger batch lets the
  // listings spend the rest while the pass drains it.
  for (let index = 1; index <= 4; index += 1)
    await deliver({
      action: "completed",
      check_run: {
        id: index,
        head_sha: String(index).padStart(40, "0"),
        completed_at: at(),
      },
    });
  await pause(30_000);
  const commits = reads("JigCommit").length;
  expect(commits).toBeGreaterThan(0);
  expect(commits).toBeLessThan(10);
  const issues = reads("JigIssue").length;

  const change = (number: number, label: string) =>
    deliver({
      action: "labeled",
      label: { name: label },
      issue: { number, updated_at: at() },
    });
  // Another label waits with the other background reads.
  await change(12, "bug");
  await pause(30_000);
  expect(reads("JigIssue")).toHaveLength(issues);
  expect((await change(12, PICKUP_LABEL))?.status).toBe(202);
  await env.pass(() => reads("JigIssue").length > issues, 15_000);
  expect(reads("JigCommit")).toHaveLength(commits);
  for (let index = 0; index < 12; index += 1) {
    await change(12, PICKUP_LABEL);
    await change(20 + index, PICKUP_LABEL);
    await pause(2_000);
  }
  // A label on a pull does not turn it into managed work.
  for (let number = 30; number < 34; number += 1) {
    expect(
      (
        await deliver({
          action: "labeled",
          label: { name: PICKUP_LABEL },
          pull_request: { number, updated_at: at() },
        })
      ).status,
    ).toBe(202);
  }
  await pause(30_000);
  const source = intake.issues;
  if (!source) throw new Error("Missing issues source");
  const dispatch = createDispatch({
    storage: env.hub.hub,
    clock,
    random: randomBytes,
    source,
    inTurn: (run) => run(),
  });
  expect(await dispatch({ repo: REPO, number: "12" })).toMatchObject({
    workId: `issue:github.com:${REPO_ID}:12`,
  });
}, 60_000);

test("two readers share a durable hourly cap across a restart and an hour change", async () => {
  await using env = await openLinearHub({
    callsPerHour: 10,
    linearWebhooks: true,
    linearPickupLabel: PICKUP_LABEL,
  });
  const { hub, clock, parsed } = env;
  const budget = () =>
    governance({ config: parsed, clock, kept: { storage: hub.hub } }).budget;
  const read = async (reader: ReturnType<typeof budget>, key: string) => {
    const reservation = await reader.reserve(
      {
        key,
        kind: "call",
        cost: 1,
        requestId: crypto.randomUUID(),
      },
      undefined,
    );
    if (!reservation.ok) return 0;
    await reader.settle(reservation.value.id, { sent: true }, undefined);
    return 1;
  };
  const n = async (
    reader: ReturnType<typeof budget>,
    key: string,
    count: number,
  ) => {
    const attempts = await Promise.all(
      Array.from({ length: count }, () => read(reader, key)),
    );
    return attempts.reduce<number>((a, b) => a + b, 0);
  };
  // Sequence 11 charged the parent directly.
  expect(await n(budget(), KEYS.linear, 2)).toBe(2);
  await hub.restart();
  const a = budget(),
    b = budget();
  // Even if the listing asks before the delivery, the legacy spend cannot
  // turn the remaining room into background capacity.
  expect(await n(a, KEYS.linearBackground, 12)).toBe(6);
  expect(await n(b, KEYS.linearDelivery, 12)).toBe(1);
  await hub.restart();
  expect(await n(budget(), KEYS.linear, 10)).toBe(1);
  await clock.advance(HOUR_MS);
  const c = budget(),
    d = budget();
  expect(
    await Promise.all([
      n(c, KEYS.linearBackground, 12),
      n(d, KEYS.linearDelivery, 12),
    ]),
  ).toEqual([6, 1]);
  expect(await n(budget(), KEYS.linearPolling, 12)).toBe(2);
  await hub.restart();
  // Returning to the parent-only path reads the combined grant count.
  expect(await n(budget(), KEYS.linear, 10)).toBe(1);
  expect(await n(budget(), KEYS.linearBackground, 10)).toBe(0);
}, 60_000);

test("the cap applies when a reader pauses after admission across the hour", async () => {
  await using env = await openLinearHub({
    callsPerHour: 10,
    linearWebhooks: true,
  });
  const { hub, clock, parsed } = env;
  const window = 3_600_000;
  await clock.advance(window - 5);
  const governed = governance({
    config: parsed,
    clock,
    kept: { storage: hub.hub },
  });
  const admitted = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let checks = 0;
  let sent = 0;
  const read = (deps: typeof governed, budgetKey: string) =>
    governedCall(deps, {
      key: KEYS.linear,
      budgetKey,
      cost: 1,
      requestId: crypto.randomUUID(),
      deadline: startDeadline(clock, { allowancesMs: [1000] }),
      async send() {
        sent += 1;
        return { kind: "success", value: undefined };
      },
    });
  const old = read(
    {
      ...governed,
      store: {
        ...governed.store,
        async read(...args) {
          if (++checks === 2) {
            admitted.resolve();
            await resume.promise;
          }
          return await governed.store.read(...args);
        },
      },
    },
    KEYS.linearDelivery,
  );
  await admitted.promise;
  await clock.advance(5);
  try {
    for (let i = 0; i < 7; i++)
      expect((await read(governed, KEYS.linearBackground)).ok).toBe(true);
    expect((await read(governed, KEYS.linearDelivery)).ok).toBe(true);
    for (let i = 0; i < 2; i++)
      expect((await read(governed, KEYS.linearPolling)).ok).toBe(true);
  } finally {
    resume.resolve();
  }
  await old;
  expect(sent).toBe(10);
});
