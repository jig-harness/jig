/**
 * Webhook intake (`webhooks.ts`): verify before anything is parsed, bound
 * the body and the rate, admit once by delivery id and by body, and the
 * Linear queue filter with its departures.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { failed, ok } from "../../../shared/outcome.ts";
import { DIRECTORY_PARTITION } from "../partitions.ts";
import { TRIM_JOB, trimmingHandler } from "../trimming.ts";
import {
  DELIVERIES_PER_SECOND,
  WEBHOOK_BODY_LIMIT,
  WEBHOOK_BURST,
  WEBHOOK_RATE_WINDOW_SECONDS,
} from "../webhooks.ts";
import {
  githubHeaders,
  type IntakeHarness,
  intakeHarness,
} from "./webhook-harness.ts";

let harness: IntakeHarness;
afterEach(() => harness.close());

const push = (n: number) => ({
  ref: "refs/heads/main",
  after: `sha-${n}`,
  repository: { full_name: "acme/widgets" },
});

test("GitHub owner filtering acknowledges without admitting the body", async () => {
  harness = intakeHarness([], undefined, undefined, ["allowed"]);
  const payload = {
    ...push(1),
    installation: { id: 17, account: { login: "outside" } },
  };
  const dropped = await harness.github(payload, "outside");
  expect(dropped.status).toBe(200);
  expect(dropped.body.outcome).toBe("owner-not-served");
  expect(harness.rows("webhook_deliveries")).toEqual([]);
  expect(harness.rows("webhook_bodies")).toEqual([]);
  expect(harness.rows("world_targets")).toEqual([]);
  expect(harness.events.some(({ code }) => code === "owner-not-served")).toBe(
    true,
  );
});

test("without an owner setting, GitHub admits every installation", async () => {
  harness = intakeHarness();
  const result = await harness.github(
    { ...push(1), installation: { id: 17, account: { login: "outside" } } },
    "unrestricted",
  );
  expect(result.body.outcome).toBe("admitted");
});

describe("verify first", () => {
  test("a delivery whose signature does not verify is refused before it is parsed, and nothing is kept", async () => {
    harness = intakeHarness();
    const notJson = "this is { not json";
    const signed = await githubHeaders(
      new TextEncoder().encode(notJson),
      "d-1",
      "github-secret",
    );
    const forged = await githubHeaders(
      new TextEncoder().encode(notJson),
      "d-1",
      "another-secret",
    );
    // Not parsed: a body that is no JSON answers the signature's refusal…
    const refused = await harness.send("github", notJson, forged);
    expect(refused).toEqual({
      status: 401,
      body: { error: expect.objectContaining({ code: "bad-signature" }) },
    });
    const { "x-hub-signature-256": _, ...unsigned } = signed;
    expect((await harness.send("github", notJson, unsigned)).status).toBe(401);
    // …and only once it verifies does the parser see it.
    const parsed = await harness.send("github", notJson, signed);
    expect(parsed.status).toBe(400);
    expect(parsed.body.error?.code).toBe("malformed");
    const valid = JSON.stringify(push(1));
    const forgedValid = await githubHeaders(
      new TextEncoder().encode(valid),
      "d-2",
      "another-secret",
    );
    expect((await harness.send("github", valid, forgedValid)).status).toBe(401);
    expect(harness.rows("webhook_deliveries")).toEqual([]);
    expect(harness.rows("webhook_bodies")).toEqual([]);
    // A refused delivery takes no rate slot: only the one parsed did.
    expect(harness.rows("webhook_rates").map((row) => row.count)).toEqual([1]);
  });

  test("a source with no secret refuses every delivery", async () => {
    harness = intakeHarness();
    harness.secrets.github = [];
    const answered = await harness.github(push(1), "d-1", { secret: "x" });
    expect(answered.status).toBe(503);
    expect(answered.body.error?.code).toBe("not-configured");
  });

  test("a secrets provider that fails refuses with its own code, and records the failure", async () => {
    harness = intakeHarness(["ENG"], () =>
      failed("exposed", "the secrets file is readable by others"),
    );
    const answered = await harness.github(push(1), "d-1");
    expect(answered.status).toBe(503);
    expect(answered.body.error?.code).toBe("secrets-unavailable");
    expect(
      harness.events.find(
        (event) => event.name === "hub.webhook.secrets-unavailable",
      ),
    ).toMatchObject({
      code: "exposed",
      fields: {
        source: "github",
        reason: "the secrets file is readable by others",
      },
    });
  });

  test("a store that fails answers 503 and records the failure", async () => {
    harness = intakeHarness();
    Object.assign(harness.ports, {
      storage: {
        ...harness.ports.storage,
        run: async () => failed("unavailable", "the store is locked"),
      },
    });
    const answered = await harness.github(push(1), "d-1");
    expect(answered.status).toBe(503);
    expect(answered.body.error?.code).toBe("unavailable");
    expect(
      harness.events.find((event) => event.name === "hub.webhook.unavailable"),
    ).toMatchObject({
      code: "unavailable",
      fields: { source: "github", reason: "the store is locked" },
    });
  });
});

describe("admit once", () => {
  test("a duplicate delivery id is admitted once, and a body replayed under a fresh id changes nothing", async () => {
    harness = intakeHarness();
    const first = await harness.github(push(1), "d-1");
    expect(first).toEqual({
      status: 202,
      body: { acknowledged: true, outcome: "admitted", delivery: "d-1" },
    });
    const again = await harness.github(push(1), "d-1");
    expect(again.status).toBe(200);
    expect(again.body.outcome).toBe("duplicate-id");
    const replayed = await harness.github(push(1), "d-9");
    expect(replayed.status).toBe(200);
    expect(replayed.body.outcome).toBe("replayed-body");
    expect(harness.rows("webhook_deliveries")).toEqual([
      expect.objectContaining({
        partition: "repo:acme/widgets",
        source: "github",
        delivery_id: "d-1",
        event: "push",
      }),
    ]);
    expect(harness.rows("webhook_bodies")).toEqual([
      expect.objectContaining({
        delivery_id: "d-1",
        body: JSON.stringify(push(1)),
        applied_at: null,
      }),
    ]);
    expect(
      harness.rows("admitted_deliveries").map((row) => row.delivery_id),
    ).toEqual(["d-1"]);
    // The apply job is asked for once, after the one admission.
    expect(
      harness.ports.calls.filter((call) => call.call === "scheduling.runSoon"),
    ).toHaveLength(1);
  });

  test("a body that would take its partition past the budget is admitted by id, kept for a re-read and counted so", async () => {
    const size = JSON.stringify(push(1)).length;
    harness = intakeHarness(["ENG"], undefined, size + 10);
    expect((await harness.github(push(1), "d-1")).status).toBe(202);
    const over = await harness.github(push(2), "d-2");
    expect(over).toEqual({
      status: 202,
      body: { acknowledged: true, outcome: "admitted-reread", delivery: "d-2" },
    });
    expect(harness.events.map((event) => event.name)).toContain(
      "hub.webhook.admitted-reread",
    );
    expect(
      harness
        .rows("webhook_bodies")
        .map((row) => [row.delivery_id, row.body === null, row.reread]),
    ).toEqual([
      ["d-1", false, 0],
      ["d-2", true, 1],
    ]);
    expect(
      harness.rows("webhook_deliveries").map((row) => row.delivery_id),
    ).toEqual(["d-1", "d-2"]);
  });

  test("a delivery with no repository is kept in the directory; a ping is acknowledged and not admitted", async () => {
    harness = intakeHarness();
    const organization = await harness.github(
      { action: "created", organization: { login: "acme" } },
      "d-org",
      { event: "organization" },
    );
    expect(organization.status).toBe(202);
    const ping = await harness.github(
      { zen: "Keep it logically awesome." },
      "d-ping",
      {
        event: "ping",
      },
    );
    expect(ping).toEqual({
      status: 200,
      body: { acknowledged: true, outcome: "ping", delivery: "d-ping" },
    });
    expect(
      harness
        .rows("webhook_deliveries")
        .map((row) => [row.partition, row.delivery_id]),
    ).toEqual([["directory", "d-org"]]);
  });
});

describe("bounds", () => {
  test("a body over 25 MiB is refused", async () => {
    harness = intakeHarness();
    const body = new Uint8Array(WEBHOOK_BODY_LIMIT + 1);
    const answered = await harness.send(
      "github",
      body,
      await githubHeaders(body, "d-big", "github-secret"),
    );
    expect(answered.status).toBe(413);
    expect(harness.rows("webhook_deliveries")).toEqual([]);
  });

  test("a CI burst above the sustained rate in one second is admitted", async () => {
    harness = intakeHarness();
    const statuses: number[] = [];
    for (let n = 0; n < 3 * DELIVERIES_PER_SECOND; n++)
      statuses.push((await harness.github(push(n), `d-${n}`)).status);
    expect(statuses.every((s) => s === 202)).toBe(true);
    expect(harness.rows("webhook_deliveries")).toHaveLength(
      3 * DELIVERIES_PER_SECOND,
    );
  });

  test("deliveries beyond the burst in one second answer 429, counted as rate-limited, and are not counted against the window", async () => {
    harness = intakeHarness();
    const statuses: number[] = [];
    for (let n = 0; n < WEBHOOK_BURST + 3; n++)
      statuses.push((await harness.github(push(n), `d-${n}`)).status);
    expect(statuses.slice(0, WEBHOOK_BURST).every((s) => s === 202)).toBe(true);
    expect(statuses.slice(WEBHOOK_BURST)).toEqual([429, 429, 429]);
    expect(harness.rows("webhook_deliveries")).toHaveLength(WEBHOOK_BURST);
    expect(
      harness.events.filter(({ name }) => name === "hub.webhook.rate-limited"),
    ).toHaveLength(3);
    expect(harness.rows("webhook_rates")).toEqual([
      expect.objectContaining({ count: WEBHOOK_BURST }),
    ]);
    harness.ports.advance(1000);
    expect((await harness.github(push(9999), "d-next")).status).toBe(202);
  });

  test("a flood over several seconds stops being admitted once the window holds the sustained rate, and admission returns when the window has passed", async () => {
    harness = intakeHarness();
    const most = DELIVERIES_PER_SECOND * WEBHOOK_RATE_WINDOW_SECONDS;
    let n = 0;
    const send = async (count: number) => {
      const statuses: number[] = [];
      for (let i = 0; i < count; i++, n++)
        statuses.push((await harness.github(push(n), `d-${n}`)).status);
      return statuses;
    };
    expect((await send(WEBHOOK_BURST)).every((s) => s === 202)).toBe(true);
    harness.ports.advance(1000);
    expect((await send(most - WEBHOOK_BURST)).every((s) => s === 202)).toBe(
      true,
    );
    harness.ports.advance(1000);
    expect(await send(2)).toEqual([429, 429]);
    expect(
      harness.events.filter(({ name }) => name === "hub.webhook.rate-limited"),
    ).toHaveLength(2);
    // The first second leaves the window; its slots are free again.
    harness.ports.advance((WEBHOOK_RATE_WINDOW_SECONDS - 2) * 1000);
    expect((await send(1))[0]).toBe(202);
    // Past every counted second, a full burst is admitted again.
    harness.ports.advance(WEBHOOK_RATE_WINDOW_SECONDS * 1000);
    expect((await send(WEBHOOK_BURST)).every((s) => s === 202)).toBe(true);
  });

  test("a delivery that is no POST is refused", async () => {
    harness = intakeHarness();
    const body = new TextEncoder().encode("{}");
    const answered = await harness.send(
      "github",
      body,
      await githubHeaders(body, "d-get", "github-secret"),
      "GET",
    );
    expect(answered.status).toBe(405);
  });
});

describe("Linear", () => {
  const issue = (team: string, number = 7) => ({
    type: "Issue",
    action: "update",
    data: {
      id: "issue-uuid-1",
      identifier: `${team}-${number}`,
      title: "Make widgets",
      team: { key: team },
    },
  });

  test("a delivery whose timestamp is over a minute from the clock is refused", async () => {
    harness = intakeHarness();
    const stale = await harness.linear(
      { ...issue("ENG"), webhookTimestamp: harness.ports.clock.now() - 61_000 },
      "l-stale",
    );
    expect(stale.status).toBe(401);
    expect(stale.body.error?.code).toBe("stale-delivery");
    const fresh = await harness.linear(
      { ...issue("ENG"), webhookTimestamp: harness.ports.clock.now() - 59_000 },
      "l-fresh",
    );
    expect(fresh.status).toBe(202);
  });

  test("a delivery for an issue outside every served queue is dropped and counted as filtered", async () => {
    harness = intakeHarness(["ENG"]);
    const outside = await harness.linear(issue("OPS"), "l-1");
    expect(outside).toEqual({
      status: 200,
      body: { acknowledged: true, outcome: "filtered", delivery: "l-1" },
    });
    expect(harness.rows("webhook_deliveries")).toEqual([]);
    expect(harness.events.map((event) => event.name)).toContain(
      "hub.webhook.filtered",
    );
  });

  test("a held issue moving out is admitted as its departure, and its bodies are cleared", async () => {
    harness = intakeHarness(["ENG"]);
    expect((await harness.linear(issue("ENG"), "l-1")).status).toBe(202);
    const comment = {
      type: "Comment",
      action: "create",
      data: { id: "comment-1", body: "Looks good", issueId: "issue-uuid-1" },
    };
    expect((await harness.linear(comment, "l-2")).status).toBe(202);
    const moved = await harness.linear(issue("OPS", 3), "l-3");
    expect(moved).toEqual({
      status: 202,
      body: { acknowledged: true, outcome: "departure", delivery: "l-3" },
    });
    expect(
      harness.rows("webhook_bodies").map((row) => [row.delivery_id, row.body]),
    ).toEqual([
      ["l-1", null],
      ["l-2", null],
      ["l-3", null],
    ]);
    expect(
      harness
        .rows("webhook_deliveries")
        .filter((row) => row.departure === 1)
        .map((row) => row.delivery_id),
    ).toEqual(["l-3"]);
    // Once it has left, a further delivery from outside is filtered.
    expect((await harness.linear(issue("OPS", 4), "l-4")).body.outcome).toBe(
      "filtered",
    );
  });

  test("an issue stays held while its content is kept: past 7 days and a trim, its move out still purges", async () => {
    harness = intakeHarness(["ENG"]);
    expect((await harness.linear(issue("ENG"), "l-1")).status).toBe(202);
    harness.ports.advance(8 * 24 * 60 * 60 * 1000);
    const trim = trimmingHandler(harness.ports, {
      partitions: async () => ok([DIRECTORY_PARTITION]),
    });
    expect(
      await trim(
        {
          unit: "job:trim",
          signal: new AbortController().signal,
          deadlineAt: Number.MAX_SAFE_INTEGER,
        },
        { job: TRIM_JOB, dueAt: 0 },
      ),
    ).toEqual(ok(undefined));
    // Its body, never applied, stays, and the delivery's row with it.
    expect(
      harness.rows("webhook_deliveries").map((row) => row.delivery_id),
    ).toEqual(["l-1"]);
    const moved = await harness.linear(issue("OPS", 3), "l-2");
    expect(moved.body.outcome).toBe("departure");
    expect(
      harness.rows("webhook_bodies").map((row) => [row.delivery_id, row.body]),
    ).toEqual([
      ["l-1", null],
      ["l-2", null],
    ]);
    // The cleared body goes 7 days after its arrival; the departure, not
    // yet applied, stays.
    harness.ports.advance(8 * 24 * 60 * 60 * 1000);
    expect(
      await trim(
        {
          unit: "job:trim",
          signal: new AbortController().signal,
          deadlineAt: Number.MAX_SAFE_INTEGER,
        },
        { job: TRIM_JOB, dueAt: 0 },
      ),
    ).toEqual(ok(undefined));
    expect(
      harness.rows("webhook_bodies").map((row) => row.delivery_id),
    ).toEqual(["l-2"]);
  });

  test("a delivery about no issue is dropped and counted as filtered", async () => {
    harness = intakeHarness(["ENG"]);
    const project = await harness.linear(
      { type: "Project", action: "update", data: { id: "project-1" } },
      "l-p",
    );
    expect(project).toEqual({
      status: 200,
      body: { acknowledged: true, outcome: "filtered", delivery: "l-p" },
    });
    expect(harness.rows("webhook_deliveries")).toEqual([]);
    expect(harness.rows("webhook_bodies")).toEqual([]);
    expect(harness.events.map((event) => event.name)).toContain(
      "hub.webhook.filtered",
    );
  });
});
