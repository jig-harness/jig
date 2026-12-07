/**
 * The redrive job (`redrive.ts`): a delivery refused with 429 is admitted
 * later, when the job asks GitHub to send it again; a delivery that
 * succeeded or that the hub admitted is never asked for; the log is read
 * page by page within the sweep interval, and on a later run back to the mark; a
 * refusal of one delivery is passed, while a retryable failure or a
 * refused credential resumes without asking again; a page that cannot be
 * read by waiting ends the run with the mark where it was; a delivery at
 * the cap is recorded as given up; with no App the job does nothing; and
 * a database lock met outside a storage call fails the run `busy`, retried
 * by the next run, never a defect.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok } from "../../../shared/outcome.ts";
import {
  type FailureClass,
  outboundFailure,
} from "../../../shared/outbound/failure.ts";
import { isoFromMs } from "../../../shared/time.ts";
import { runJob } from "../jobs.ts";
import type { MetricSample } from "../observability.ts";
import { DIRECTORY_PARTITION } from "../partitions.ts";
import type { OutboundAnswer, OutboundRequest } from "../outbound.ts";
import type { OutboundOutcome } from "../outbound.ts";
import {
  FIRST_PAGE,
  MARK_MARGIN_MS,
  REDRIVE_JOB,
  redriveHandler,
} from "../redrive.ts";
import type { UnitContext } from "../unit.ts";
import { SWEEP_MS } from "../world-sweep.ts";
import { DELIVERIES_PER_SECOND } from "../webhooks.ts";
import {
  githubHeaders,
  type IntakeHarness,
  intakeHarness,
} from "./webhook-harness.ts";

let harness: IntakeHarness;
afterEach(() => harness.close());

function context(): UnitContext {
  return {
    unit: "job:redrive",
    signal: new AbortController().signal,
    deadlineAt: Number.MAX_SAFE_INTEGER,
  };
}

/** A delivery log entry, as GitHub lists one. */
function entry(
  id: number,
  guid: string,
  status: string,
  at: number,
  redelivery = false,
) {
  return {
    id,
    guid,
    delivered_at: isoFromMs(at),
    redelivery,
    status,
    status_code: status === "OK" ? 202 : 429,
    event: "push",
  };
}

/** The App's delivery log as pages (or the class a page fails as), and what each redelivery request does: nothing, or fail as a class. */
function fakeGithub(
  pages: Record<
    string,
    { entries: unknown; next: string | null } | { fails: FailureClass }
  >,
  onRedeliver: (id: string) => Promise<FailureClass | undefined> = async () =>
    undefined,
) {
  const asked: OutboundRequest[] = [];
  return {
    asked,
    posts: () =>
      asked
        .filter((request) => request.method === "POST")
        .map((request) => request.path),
    call: async (
      _context: UnitContext,
      request: OutboundRequest,
    ): Promise<OutboundOutcome<OutboundAnswer>> => {
      asked.push(request);
      if (request.method === "POST") {
        const id = /deliveries\/(\d+)\/attempts/.exec(request.path)?.[1] ?? "";
        const failure = await onRedeliver(id);
        if (failure !== undefined)
          return {
            ok: false,
            failure: outboundFailure(failure, `GitHub refused ${id}`),
          };
        return ok({ status: 202, body: {}, notModified: false });
      }
      const page = pages[request.path] ?? { entries: [], next: null };
      if ("fails" in page)
        return {
          ok: false,
          failure: outboundFailure(page.fails, `GitHub failed ${request.path}`),
        };
      return ok({
        status: 200,
        body: page.entries,
        notModified: false,
        next: page.next,
      });
    },
  };
}

test("redrive asks only for deliveries of served installations", async () => {
  harness = intakeHarness();
  const at = harness.ports.clock.now();
  const forge = fakeGithub({
    [FIRST_PAGE]: {
      entries: [
        { ...entry(3, "missing", "Failed", at), installation_id: null },
        { ...entry(2, "outside", "Failed", at), installation_id: 22 },
        { ...entry(1, "allowed", "Failed", at), installation_id: 11 },
      ],
      next: null,
    },
  });
  const ports = {
    ...harness.ports,
    outbound: {
      call: (unit: UnitContext, request: OutboundRequest) => {
        if (request.path.startsWith("/app/installations/"))
          return Promise.resolve(
            ok({
              status: 200,
              body: {
                account: {
                  login: request.path.endsWith("/11") ? "Allowed" : "outside",
                },
              },
              notModified: false,
            }),
          );
        return forge.call(unit, request);
      },
    },
  };
  const run = redriveHandler(ports, {
    configured: true,
    githubOwners: ["allowed"],
  });
  expect(await run(context(), { job: REDRIVE_JOB, dueAt: at })).toEqual(
    ok(undefined),
  );
  expect(forge.posts()).toEqual(["/app/hook/deliveries/1/attempts"]);
});

test("enabling owner filtering rereads legacy pending deliveries with installation metadata", async () => {
  harness = intakeHarness();
  const ports = harness.ports;
  const at = ports.clock.now();
  const seeded = await runJob(
    ports,
    {
      job: REDRIVE_JOB,
      partition: DIRECTORY_PARTITION,
      timeoutMs: 1_000,
      leaseMs: 1_000,
    },
    async () =>
      ok({
        progress: {
          next: null,
          since: 0,
          reached: at,
          seen: {},
          holdFrom: null,
          pending: [[1, "allowed", at]],
        },
        done: false,
        yield: true,
      }),
  );
  expect(seeded.ok).toBe(true);
  const forge = fakeGithub({
    [FIRST_PAGE]: {
      entries: [{ ...entry(1, "allowed", "Failed", at), installation_id: 11 }],
      next: null,
    },
    "/app/installations/11": {
      entries: { account: { login: "allowed" } },
      next: null,
    },
  });
  const run = redriveHandler(
    { ...ports, outbound: forge },
    {
      configured: true,
      githubOwners: ["allowed"],
    },
  );
  expect(await run(context(), { job: REDRIVE_JOB, dueAt: at })).toEqual(
    ok(undefined),
  );
  expect(forge.posts()).toEqual(["/app/hook/deliveries/1/attempts"]);
});

test("the next redrive admits the deliveries refused in a same-second burst across two pages", async () => {
  harness = intakeHarness();
  const payload = (guid: string) => ({
    after: `sha-${guid}`,
    repository: { full_name: "acme/widgets" },
  });
  const burst = DELIVERIES_PER_SECOND + 4;
  const at = harness.ports.clock.now();
  const deliveries = [];
  const refused = new Map<string, string>();
  for (let n = 0; n < burst; n++) {
    const guid = `g-${n}`;
    const id = (3_800_000_000_000_000_001n + BigInt(n)).toString();
    const response = await harness.github(payload(guid), guid);
    const limited = n >= DELIVERIES_PER_SECOND;
    expect(response.status).toBe(limited ? 429 : 202);
    if (limited) refused.set(id, guid);
    // The hub admitted g-1 even though GitHub saw the attempt fail.
    const status = limited
      ? "Invalid HTTP Response: 429"
      : n === 1
        ? "Timed out"
        : "OK";
    deliveries.unshift({ ...entry(n, guid, status, at), id });
  }
  for (const guid of refused.values())
    expect(
      harness
        .rows("admitted_deliveries")
        .some((row) => row.delivery_id === guid),
    ).toBe(false);

  harness.ports.advance(10 * 60 * 1000);
  const second = "/app/hook/deliveries?per_page=100&cursor=2";
  const redelivered: string[] = [];
  const github = fakeGithub(
    {
      [FIRST_PAGE]: {
        entries: deliveries.slice(0, 100),
        next: second,
      },
      [second]: { entries: deliveries.slice(100), next: null },
    },
    async (id) => {
      const guid = refused.get(id);
      if (guid === undefined) return "not-found";
      expect((await harness.github(payload(guid), guid)).status).toBe(202);
      redelivered.push(guid);
      return undefined;
    },
  );
  const expected = [...refused].reverse();
  expect(await runRedrive(github)).toEqual(ok(undefined));
  expect(
    github.asked
      .filter((request) => request.method === "GET")
      .map((request) => request.path),
  ).toEqual([FIRST_PAGE, second]);
  expect(github.posts()).toEqual(
    expected.map(([id]) => `/app/hook/deliveries/${id}/attempts`),
  );
  expect(redelivered).toEqual(expected.map(([, guid]) => guid));
  expect(harness.rows("webhook_deliveries")).toHaveLength(burst);
  expect(harness.rows("admitted_deliveries")).toHaveLength(burst);
});

test("the log is read page by page, once a run per GUID, within the sweep interval", async () => {
  harness = intakeHarness();
  const now = harness.ports.clock.now();
  const old = now - 24 * 60 * 60_000;
  const github = fakeGithub({
    [FIRST_PAGE]: {
      entries: [
        entry(12, "g-a", "Timed out", now - 1000),
        entry(11, "g-a", "Timed out", now - 2000),
      ],
      next: "/app/hook/deliveries?per_page=100&cursor=2",
    },
    "/app/hook/deliveries?per_page=100&cursor=2": {
      entries: [
        entry(10, "g-b", "Timed out", now - 3000),
        entry(9, "g-c", "Timed out", old),
      ],
      next: "/app/hook/deliveries?per_page=100&cursor=3",
    },
  });
  const handler = redriveHandler(
    { ...harness.ports, outbound: github },
    { configured: true },
  );
  expect(await handler(context(), { job: REDRIVE_JOB, dueAt: 0 })).toEqual(
    ok(undefined),
  );
  expect(
    github.asked.map((request) => `${request.method} ${request.path}`),
  ).toEqual([
    `GET ${FIRST_PAGE}`,
    "GET /app/hook/deliveries?per_page=100&cursor=2",
    "POST /app/hook/deliveries/12/attempts",
    "POST /app/hook/deliveries/10/attempts",
  ]);
  expect(github.asked.every((request) => request.system === "github")).toBe(
    true,
  );
});

test("with no App configured, a run reports that and calls nothing", async () => {
  harness = intakeHarness();
  const github = fakeGithub({});
  const handler = redriveHandler(
    { ...harness.ports, outbound: github },
    { configured: false },
  );
  expect(await handler(context(), { job: REDRIVE_JOB, dueAt: 0 })).toEqual(
    ok(undefined),
  );
  expect(github.asked).toEqual([]);
  expect(harness.events.map((event) => event.name)).toContain(
    "hub.webhook.redrive-not-configured",
  );
});

/** Runs the redrive job once over `github`, as run `holder`. */
function runRedrive(github: ReturnType<typeof fakeGithub>, holder?: string) {
  return redriveHandler(
    { ...harness.ports, outbound: github },
    { configured: true, ...(holder === undefined ? {} : { holder }) },
  )(context(), { job: REDRIVE_JOB, dueAt: 0 });
}

test("the first scan skips day-old failures and counts the ones on its boundary page", async () => {
  harness = intakeHarness();
  const now = harness.ports.clock.now();
  const github = fakeGithub({
    [FIRST_PAGE]: {
      entries: [
        entry(100, "fresh", "Invalid HTTP Response: 429", now - 60_000),
        ...Array.from({ length: 99 }, (_, i) =>
          entry(99 - i, `old-${i}`, "Timed out", now - 24 * 60 * 60_000),
        ),
      ],
      next: "/app/hook/deliveries?per_page=100&cursor=older",
    },
  });
  expect(await runRedrive(github)).toEqual(ok(undefined));
  expect(github.posts()).toEqual(["/app/hook/deliveries/100/attempts"]);
  expect(harness.events).toContainEqual(
    expect.objectContaining({
      name: "hub.webhook.redrive-expired",
      fields: { count: 99 },
    }),
  );
});

test("a run caps requests newest first and a fresh refusal leads the next run", async () => {
  harness = intakeHarness();
  const now = harness.ports.clock.now();
  const samples: MetricSample[] = [];
  harness.ports.observability.metric = (_context, sample) => {
    samples.push(sample);
    return ok(undefined);
  };
  const backlog = Array.from({ length: 81 }, (_, i) =>
    entry(81 - i, `failed-${i}`, "Timed out", now - 1000 - i),
  );
  const retry = entry(82, "failed-80", "Timed out", now - 100, true);
  const first = fakeGithub({
    [FIRST_PAGE]: {
      entries: [retry, ...backlog],
      next: null,
    },
  });
  expect(await runRedrive(first)).toEqual(ok(undefined));
  expect(first.posts()).toEqual(
    backlog.slice(0, 80).map(({ id }) => `/app/hook/deliveries/${id}/attempts`),
  );
  expect(samples.at(-1)).toMatchObject({
    name: "hub_webhook_redrive_pending",
    value: 1,
    labels: { source: "github" },
  });
  harness.ports.advance(10 * 60_000);
  const next = fakeGithub({
    [FIRST_PAGE]: {
      entries: [
        entry(83, "fresh", "Invalid HTTP Response: 429", now + 9 * 60_000),
        retry,
        ...backlog,
      ],
      next: null,
    },
  });
  expect(await runRedrive(next)).toEqual(ok(undefined));
  expect(next.posts()).toEqual([
    "/app/hook/deliveries/83/attempts",
    "/app/hook/deliveries/82/attempts",
  ]);
  expect(samples.at(-1)?.value).toBe(0);
});

test("an aged original stays expired even when its retry is recent", async () => {
  harness = intakeHarness();
  const now = harness.ports.clock.now();
  const ticks = (BigInt(now - 24 * 60 * 60_000) * 10_000n + 122192928000000000n)
    .toString(16)
    .padStart(15, "0");
  const guid = `${ticks.slice(7)}-${ticks.slice(3, 7)}-1${ticks.slice(0, 3)}-8000-000000000000`;
  const github = fakeGithub({
    [FIRST_PAGE]: {
      entries: [entry(1, guid, "Timed out", now - 60_000, true)],
      next: null,
    },
  });
  expect(await runRedrive(github)).toEqual(ok(undefined));
  expect(github.posts()).toEqual([]);
  expect(harness.events).toContainEqual(
    expect.objectContaining({
      name: "hub.webhook.redrive-expired",
      fields: { count: 1 },
    }),
  );
});

test("a run that redrove its oldest allowed delivery stops at the next sweep boundary", async () => {
  harness = intakeHarness();
  const now = harness.ports.clock.now();
  const oldest = entry(1, "oldest-allowed", "Timed out", now - SWEEP_MS);
  const first = fakeGithub({
    [FIRST_PAGE]: { entries: [oldest], next: null },
  });
  expect(await runRedrive(first)).toEqual(ok(undefined));
  expect(first.posts()).toEqual(["/app/hook/deliveries/1/attempts"]);
  harness.ports.advance(10 * 60_000);
  const next = fakeGithub({
    [FIRST_PAGE]: {
      entries: [oldest],
      next: "/app/hook/deliveries?per_page=100&cursor=older",
    },
  });
  expect(await runRedrive(next)).toEqual(ok(undefined));
  expect(next.asked.map((request) => request.path)).toEqual([FIRST_PAGE]);
});

test("a delivery GitHub refuses is recorded and passed; a rate limit fails the step, and the next run does not ask again", async () => {
  harness = intakeHarness();
  const now = harness.ports.clock.now();
  const failures: Record<string, FailureClass> = { 3: "not-found" };
  const github = fakeGithub(
    {
      [FIRST_PAGE]: {
        entries: [
          entry(3, "g-a", "Timed out", now - 1000),
          entry(2, "g-b", "Timed out", now - 2000),
          entry(1, "g-c", "Timed out", now - 3000),
        ],
        next: null,
      },
    },
    async (id) => failures[id],
  );
  failures[2] = "rate-limited";
  const first = await runRedrive(github, "run-1");
  expect(first.ok ? null : first.failure.code).toBe("rate-limited");
  expect(github.posts()).toEqual([
    "/app/hook/deliveries/3/attempts",
    "/app/hook/deliveries/2/attempts",
  ]);
  expect(
    harness.events.find(
      (event) => event.name === "hub.webhook.redelivery-refused",
    ),
  ).toMatchObject({ code: "not-found", fields: { delivery: "g-a" } });
  // The new scan reprioritizes fresh failures and skips settled attempts.
  delete failures[2];
  harness.ports.advance(10 * 60 * 1000);
  expect(await runRedrive(github, "run-2")).toEqual(ok(undefined));
  expect(github.posts()).toEqual([
    "/app/hook/deliveries/3/attempts",
    "/app/hook/deliveries/2/attempts",
    "/app/hook/deliveries/2/attempts",
    "/app/hook/deliveries/1/attempts",
  ]);
});

test("a later run reads back only to the mark less the margin, and a delivery redelivered 3 times is not asked for again", async () => {
  harness = intakeHarness();
  const now = harness.ports.clock.now();
  const second = "/app/hook/deliveries?per_page=100&cursor=2";
  const github = fakeGithub({
    [FIRST_PAGE]: {
      entries: [entry(5, "g-new", "OK", now - 1000)],
      next: second,
    },
    [second]: {
      entries: [entry(4, "g-old", "Timed out", now - 40 * 60_000)],
      next: null,
    },
  });
  expect(await runRedrive(github)).toEqual(ok(undefined));
  expect(github.posts()).toEqual(["/app/hook/deliveries/4/attempts"]);
  // GitHub now shows three fresh retry attempts, all failed.
  harness.ports.advance(10 * 60 * 1000);
  const later = harness.ports.clock.now();
  const capped = fakeGithub({
    [FIRST_PAGE]: {
      entries: [
        entry(9, "g-old", "Timed out", later - 1000, true),
        entry(8, "g-old", "Timed out", later - 2000, true),
        entry(7, "g-old", "Timed out", later - 3000, true),
      ],
      next: second,
    },
    [second]: {
      entries: [entry(4, "g-old", "Timed out", now - 40 * 60_000)],
      next: null,
    },
  });
  expect(await runRedrive(capped)).toEqual(ok(undefined));
  expect(capped.posts()).toEqual([]);
  expect(
    harness.events.filter(
      (event) => event.name === "hub.webhook.redrive-given-up",
    ),
  ).toEqual([
    expect.objectContaining({
      fields: { delivery: "g-old", redeliveries: 3 },
    }),
  ]);
  expect(capped.asked.map((request) => request.path)).toEqual([
    FIRST_PAGE,
    second,
  ]);
  // The old delivery has aged out, and the mark bounds the quiet scan.
  harness.ports.advance(SWEEP_MS);
  const quiet = fakeGithub({
    [FIRST_PAGE]: {
      entries: [entry(10, "g-x", "OK", later - MARK_MARGIN_MS - 5000)],
      next: second,
    },
  });
  expect(await runRedrive(quiet)).toEqual(ok(undefined));
  expect(quiet.asked.map((request) => request.path)).toEqual([FIRST_PAGE]);
});

test("a page that is not a list or has unreadable entries is recorded and ends the run", async () => {
  harness = intakeHarness();
  const now = harness.ports.clock.now();
  const broken = fakeGithub({
    [FIRST_PAGE]: { entries: { message: "not a list" }, next: null },
  });
  expect(await runRedrive(broken)).toEqual(ok(undefined));
  expect(
    harness.events.find(
      (event) => event.name === "hub.webhook.redrive-page-unreadable",
    ),
  ).toMatchObject({ code: "invalid" });
  harness.ports.advance(10 * 60 * 1000);
  const partly = fakeGithub({
    [FIRST_PAGE]: {
      entries: [
        { id: "x" },
        { ...entry(2, "g-b", "OK", now), guid: null },
        { ...entry(3, "g-c", "OK", now), delivered_at: "unknown" },
        entry(1, "g-a", "OK", now),
      ],
      next: null,
    },
  });
  expect(await runRedrive(partly)).toEqual(ok(undefined));
  expect(
    harness.events
      .filter((event) => event.name === "hub.webhook.redrive-page-unreadable")
      .at(-1),
  ).toMatchObject({
    code: "invalid",
    fields: {
      reason: expect.stringMatching(
        /3 unreadable delivery entries.*id must be an exact positive integer.*guid must be a non-empty string.*delivered_at must be a timestamp/,
      ),
    },
  });
});

test("a page that fails other than by waiting is recorded; the run asks for what it read and the next starts from the mark", async () => {
  harness = intakeHarness();
  const now = harness.ports.clock.now();
  const second = "/app/hook/deliveries?per_page=100&cursor=2";
  const gone = fakeGithub({
    [FIRST_PAGE]: {
      entries: [entry(5, "g-new", "Timed out", now - 1000)],
      next: second,
    },
    [second]: { fails: "not-found" },
  });
  expect(await runRedrive(gone)).toEqual(ok(undefined));
  expect(gone.posts()).toEqual(["/app/hook/deliveries/5/attempts"]);
  expect(
    harness.events.find(
      (event) => event.name === "hub.webhook.redrive-page-unreadable",
    ),
  ).toMatchObject({ code: "not-found" });
  // The mark did not move past the page not read: the next run reads the
  // older delivery on it and asks for it.
  harness.ports.advance(10 * 60 * 1000);
  const whole = fakeGithub({
    [FIRST_PAGE]: {
      entries: [entry(5, "g-new", "OK", now - 1000)],
      next: second,
    },
    [second]: {
      entries: [entry(4, "g-old", "Timed out", now - 40 * 60_000)],
      next: null,
    },
  });
  expect(await runRedrive(whole)).toEqual(ok(undefined));
  expect(whole.posts()).toEqual(["/app/hook/deliveries/4/attempts"]);
});

test.each(["server-fault", "rate-limited", "too-costly"] as const)(
  "an older page failing %s leaves the mark in place but fresh failures still get redriven",
  async (fault) => {
    harness = intakeHarness();
    const now = harness.ports.clock.now();
    const second = "/app/hook/deliveries?per_page=100&cursor=2";
    const pages: Parameters<typeof fakeGithub>[0] = {
      [FIRST_PAGE]: {
        entries: [entry(5, "g-new", "Invalid HTTP Response: 429", now - 1000)],
        next: second,
      },
      [second]: { fails: fault },
    };
    const github = fakeGithub(pages);
    const first = await runRedrive(github, "run-1");
    expect(first.ok ? null : first.failure.code).toBe(fault);
    expect(github.posts()).toEqual(["/app/hook/deliveries/5/attempts"]);
    expect(harness.rows("redrive_marks")).toEqual([]);
    pages[second] = {
      entries: [entry(4, "g-old", "Timed out", now - 40 * 60_000)],
      next: null,
    };
    harness.ports.advance(10 * 60 * 1000);
    expect(await runRedrive(github, "run-2")).toEqual(ok(undefined));
    expect(github.asked.map((request) => request.path)).toEqual([
      FIRST_PAGE,
      second,
      "/app/hook/deliveries/5/attempts",
      FIRST_PAGE,
      second,
      "/app/hook/deliveries/4/attempts",
    ]);
  },
);

test("the scan deadline reserves time to redrive failures already read", async () => {
  harness = intakeHarness();
  const now = harness.ports.clock.now();
  const github = fakeGithub({
    [FIRST_PAGE]: {
      entries: [entry(5, "fresh", "Invalid HTTP Response: 429", now - 1000)],
      next: "/app/hook/deliveries?per_page=100&cursor=older",
    },
  });
  const slow = {
    ...github,
    async call(context: UnitContext, request: OutboundRequest) {
      const result = await github.call(context, request);
      if (request.method === "GET")
        harness.ports.advance(context.deadlineAt - now);
      return result;
    },
  };
  expect(await runRedrive(slow)).toEqual(ok(undefined));
  expect(github.asked.map((request) => request.path)).toEqual([
    FIRST_PAGE,
    "/app/hook/deliveries/5/attempts",
  ]);
  expect(harness.rows("redrive_marks")).toEqual([]);
});

test("a scan that runs out of time goes on from the older page it did not reach", async () => {
  harness = intakeHarness();
  const start = harness.ports.clock.now();
  const second = "/app/hook/deliveries?per_page=100&cursor=2";
  const third = "/app/hook/deliveries?per_page=100&cursor=3";
  const pages: Parameters<typeof fakeGithub>[0] = {
    [FIRST_PAGE]: {
      entries: [
        entry(5, "g-head", "OK", start - 1000),
        entry(6, "g-below", "OK", start - 1500),
      ],
      next: second,
    },
    [second]: {
      entries: [entry(4, "g-middle", "OK", start - 2000)],
      next: third,
    },
    [third]: {
      entries: [entry(3, "g-old", "Timed out", start - 3000)],
      next: null,
    },
  };
  const github = fakeGithub(pages);
  // Two pages use up the time a run has for its scan.
  const slow = {
    ...github,
    async call(context: UnitContext, request: OutboundRequest) {
      const result = await github.call(context, request);
      if (request.method === "GET") harness.ports.advance(80_000);
      return result;
    },
  };
  expect(await runRedrive(slow)).toEqual(ok(undefined));
  expect(github.posts()).toEqual([]);
  harness.ports.advance(10 * 60_000);
  expect(await runRedrive(slow)).toEqual(ok(undefined));
  expect(github.asked.map((request) => request.path)).toEqual([
    FIRST_PAGE,
    second,
    FIRST_PAGE,
    third,
    "/app/hook/deliveries/3/attempts",
  ]);
});

test("new attempts sharing the earlier scan's newest time are read before it resumes", async () => {
  harness = intakeHarness();
  const at = harness.ports.clock.now() - 1000;
  const second = "/app/hook/deliveries?per_page=100&cursor=2";
  const third = "/app/hook/deliveries?per_page=100&cursor=3";
  const tied = "/app/hook/deliveries?per_page=100&cursor=tied";
  const pages: Parameters<typeof fakeGithub>[0] = {
    [FIRST_PAGE]: { entries: [entry(5, "g-head", "OK", at)], next: second },
    [second]: {
      entries: [entry(4, "g-middle", "OK", at - 1000)],
      next: third,
    },
    [third]: { fails: "server-fault" },
  };
  const github = fakeGithub(pages);
  await runRedrive(github, "run-1");
  const read = github.asked.length;
  // A second page's worth of attempts arrives at the same time as the head.
  pages[FIRST_PAGE] = { entries: [entry(7, "g-new", "OK", at)], next: tied };
  pages[tied] = {
    entries: [
      entry(6, "g-tied", "Timed out", at),
      entry(5, "g-head", "OK", at),
      entry(4, "g-middle", "OK", at - 1000),
    ],
    next: second,
  };
  pages[third] = { entries: [], next: null };
  harness.ports.advance(10 * 60_000);
  await runRedrive(github, "run-2");
  expect(github.asked.slice(read).map((request) => request.path)).toEqual([
    FIRST_PAGE,
    tied,
    third,
    "/app/hook/deliveries/6/attempts",
  ]);
});

test("partial scans keep a delivery's original time and its redelivery cap", async () => {
  harness = intakeHarness();
  const guid = "11111111-2222-4333-8444-555555555555";
  const older = "/app/hook/deliveries?per_page=100&cursor=older";
  const pages: Parameters<typeof fakeGithub>[0] = {
    [FIRST_PAGE]: {
      entries: [entry(1, guid, "Timed out", harness.ports.clock.now() - 1000)],
      next: null,
    },
    [older]: { fails: "server-fault" },
  };
  const github = fakeGithub(pages);
  expect(await runRedrive(github, "run-1")).toEqual(ok(undefined));
  const original = entry(
    1,
    guid,
    "Timed out",
    harness.ports.clock.now() - 1000,
  );
  const retries: ReturnType<typeof entry>[] = [];
  // Each retry is first seen by a scan that stops before the original.
  for (const id of [2, 3, 4]) {
    harness.ports.advance(10 * 60_000);
    const retry = entry(
      id,
      guid,
      "Timed out",
      harness.ports.clock.now() - 1000,
      true,
    );
    retries.unshift(retry);
    pages[FIRST_PAGE] = { entries: [retry], next: older };
    const sent = github.posts().length;
    await runRedrive(github, `run-${id}`);
    expect(github.posts()).toHaveLength(sent);
    pages[FIRST_PAGE] = { entries: [...retries, original], next: null };
    await runRedrive(github, `run-${id}-whole`);
  }
  expect(github.posts()).toEqual(
    [1, 2, 3].map((id) => `/app/hook/deliveries/${id}/attempts`),
  );
  expect(harness.events).toContainEqual(
    expect.objectContaining({
      name: "hub.webhook.redrive-given-up",
      fields: { delivery: guid, redeliveries: 3 },
    }),
  );
});

test("redeliveries the hub did not ask for count toward the cap of one it did ask for", async () => {
  harness = intakeHarness();
  const guid = "11111111-2222-4333-8444-555555555555";
  const older = "/app/hook/deliveries?per_page=100&cursor=older";
  const at = harness.ports.clock.now() - 1000;
  const original = entry(1, guid, "Timed out", at);
  const pages: Parameters<typeof fakeGithub>[0] = {
    [FIRST_PAGE]: { entries: [original], next: null },
    [older]: { fails: "server-fault" },
  };
  const github = fakeGithub(pages);
  await runRedrive(github, "run-1");
  const retry = (id: number) => entry(id, guid, "Timed out", at + id, true);
  // The hub asked once; a scan then reads only two of three retries.
  harness.ports.advance(10 * 60_000);
  pages[FIRST_PAGE] = { entries: [retry(4), retry(3)], next: older };
  await runRedrive(github, "run-2");
  pages[older] = { entries: [retry(2), original], next: null };
  harness.ports.advance(10 * 60_000);
  await runRedrive(github, "run-3");
  expect(github.posts()).toEqual(["/app/hook/deliveries/1/attempts"]);
});

test("an original read by an earlier run does not count the redeliveries made since", async () => {
  harness = intakeHarness();
  const guid = "11111111-2222-4333-8444-555555555555";
  const older = "/app/hook/deliveries?per_page=100&cursor=older";
  const at = harness.ports.clock.now() - 1000;
  const original = entry(1, guid, "Timed out", at);
  const pages: Parameters<typeof fakeGithub>[0] = {
    [FIRST_PAGE]: { entries: [original], next: null },
    [older]: { fails: "server-fault" },
  };
  const failures: Record<string, FailureClass> = { 1: "rate-limited" };
  const github = fakeGithub(pages, async (id) => failures[id]);
  await runRedrive(github, "run-1");
  const retry = (id: number) => entry(id, guid, "Timed out", at + id, true);
  // Three redeliveries followed; the next scan reads only the newest.
  harness.ports.advance(10 * 60_000);
  pages[FIRST_PAGE] = { entries: [retry(4)], next: older };
  await runRedrive(github, "run-2");
  pages[older] = { entries: [retry(3), retry(2), original], next: null };
  harness.ports.advance(10 * 60_000);
  await runRedrive(github, "run-3");
  expect(github.posts()).toEqual(["/app/hook/deliveries/1/attempts"]);
});

test.each([
  { above: [3], below: [2], posts: [] },
  { above: [], below: [2], posts: ["/app/hook/deliveries/4/attempts"] },
])(
  "a retry with no record of a request waits for its original attempt, counting redeliveries $above read before it and $below after",
  async ({ above, below, posts }) => {
    harness = intakeHarness();
    const now = harness.ports.clock.now();
    const original = now - 5 * 60_000;
    const ticks = (BigInt(original) * 10_000n + 122192928000000000n)
      .toString(16)
      .padStart(15, "0");
    const guid = `${ticks.slice(7)}-${ticks.slice(3, 7)}-1${ticks.slice(0, 3)}-8000-000000000000`;
    const retry = (id: number) =>
      entry(id, guid, "Timed out", original + id * 1000, true);
    const middle = "/app/hook/deliveries?per_page=100&cursor=middle";
    const older = "/app/hook/deliveries?per_page=100&cursor=older";
    const pages: Parameters<typeof fakeGithub>[0] = {
      [FIRST_PAGE]: { entries: [retry(4)], next: middle },
      [middle]: { entries: above.map(retry), next: older },
      [older]: { fails: "server-fault" },
    };
    const github = fakeGithub(pages);
    await runRedrive(github, "run-1");
    expect(github.posts()).toEqual([]);
    pages[older] = {
      entries: [...below.map(retry), entry(1, guid, "Timed out", original)],
      next: null,
    };
    harness.ports.advance(10 * 60_000);
    expect(await runRedrive(github, "run-2")).toEqual(ok(undefined));
    expect(github.posts()).toEqual([...posts]);
  },
);

test("an unauthorized redelivery request fails the step, and a later run with a working credential redelivers the 429-refused delivery", async () => {
  harness = intakeHarness();
  const payload = (n: number) => ({
    after: `sha-${n}`,
    repository: { full_name: "acme/widgets" },
  });
  for (let n = 0; n < DELIVERIES_PER_SECOND; n++)
    expect((await harness.github(payload(n), `g-${n}`)).status).toBe(202);
  const refusedBody = new TextEncoder().encode(JSON.stringify(payload(999)));
  const refusedHeaders = await githubHeaders(
    refusedBody,
    "g-refused",
    "github-secret",
  );
  expect(
    (await harness.send("github", refusedBody, refusedHeaders)).status,
  ).toBe(429);
  const at = harness.ports.clock.now();
  harness.ports.advance(10 * 60 * 1000);
  let credential: FailureClass | undefined = "unauthorized";
  const github = fakeGithub(
    {
      [FIRST_PAGE]: {
        entries: [entry(3, "g-refused", "Invalid HTTP Response: 429", at)],
        next: null,
      },
    },
    async () => {
      if (credential !== undefined) return credential;
      await harness.send("github", refusedBody, refusedHeaders);
      return undefined;
    },
  );
  const first = await runRedrive(github, "run-1");
  expect(first.ok ? null : first.failure.code).toBe("unauthorized");
  expect(
    harness.events.some(
      (event) => event.name === "hub.webhook.redelivery-refused",
    ),
  ).toBe(false);
  credential = undefined;
  harness.ports.advance(10 * 60 * 1000);
  expect(await runRedrive(github, "run-2")).toEqual(ok(undefined));
  expect(github.posts()).toEqual([
    "/app/hook/deliveries/3/attempts",
    "/app/hook/deliveries/3/attempts",
  ]);
  expect(
    harness
      .rows("admitted_deliveries")
      .some((row) => row.delivery_id === "g-refused"),
  ).toBe(true);
});

/**
 * A database another connection holds the write lock of, as a store beside
 * the hub's (the outbound budget) is under load: `meet` asks for its lock
 * and meets `SQLITE_BUSY`, thrown as the driver throws it, until `free`.
 */
function lockedStore() {
  const dir = mkdtempSync(join(tmpdir(), "hub-redrive-busy-"));
  const file = join(dir, "beside.sqlite");
  const holder = new Database(file, { create: true });
  holder.run("PRAGMA journal_mode = WAL");
  holder.run("CREATE TABLE t (x)");
  const asker = new Database(file);
  asker.run("PRAGMA busy_timeout = 0");
  holder.run("BEGIN IMMEDIATE");
  let locked = true;
  return {
    meet: () => {
      asker.run("BEGIN IMMEDIATE");
      asker.run("ROLLBACK");
    },
    free: () => {
      if (locked) holder.run("ROLLBACK");
      locked = false;
    },
    close: () => {
      if (locked) holder.run("ROLLBACK");
      asker.close();
      holder.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a lock met outside a storage call fails the run busy, reports no defect, and the next run retries it", async () => {
  harness = intakeHarness();
  const store = lockedStore();
  try {
    const now = harness.ports.clock.now();
    const github = fakeGithub({
      [FIRST_PAGE]: {
        entries: [entry(4, "g-a", "Timed out", now - 1000)],
        next: null,
      },
    });
    const call = github.call;
    const meeting = {
      ...github,
      call: (unitContext: UnitContext, request: OutboundRequest) => {
        // The transport's own store meets the lock before the request leaves.
        store.meet();
        return call(unitContext, request);
      },
    };
    const first = await runRedrive(meeting, "run-1");
    expect(first.ok).toBe(false);
    if (first.ok) return;
    expect(first.failure.code).toBe("busy");
    expect(first.failure.reason).toContain("database is locked");
    expect(harness.ports.defects).toEqual([]);
    expect(github.asked).toEqual([]);

    // Once the lock is gone and the failed run's lease has lapsed, the next
    // run does the work.
    store.free();
    harness.ports.advance(5 * 60 * 1000 + 1);
    expect(await runRedrive(meeting, "run-2")).toEqual(ok(undefined));
    expect(github.posts()).toEqual(["/app/hook/deliveries/4/attempts"]);
    expect(harness.ports.defects).toEqual([]);
  } finally {
    store.close();
  }
});
