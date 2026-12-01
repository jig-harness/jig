/**
 * The redrive job (`redrive.ts`): a delivery refused with 429 is admitted
 * later, when the job asks GitHub to send it again; a delivery that
 * succeeded or that the hub admitted is never asked for; the log is read
 * page by page back to 3 days; and with no App the job does nothing.
 */
import { afterEach, expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import { isoFromMs } from "../../../shared/time.ts";
import type { OutboundAnswer, OutboundRequest } from "../outbound.ts";
import {
  FIRST_PAGE,
  GITHUB_KEEPS_DELIVERIES_MS,
  REDRIVE_JOB,
  redriveHandler,
} from "../redrive.ts";
import type { UnitContext } from "../unit.ts";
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
function entry(id: number, guid: string, status: string, at: number) {
  return {
    id,
    guid,
    delivered_at: isoFromMs(at),
    redelivery: false,
    status,
    status_code: status === "OK" ? 202 : 429,
    event: "push",
  };
}

/** The App's delivery log as pages, and what each redelivery request does. */
function fakeGithub(
  pages: Record<string, { entries: unknown[]; next: string | null }>,
  onRedeliver: (id: number) => Promise<void> = async () => undefined,
) {
  const asked: OutboundRequest[] = [];
  return {
    asked,
    call: async (
      _context: UnitContext,
      request: OutboundRequest,
    ): Promise<
      { ok: true; value: OutboundAnswer } | { ok: false; failure: never }
    > => {
      asked.push(request);
      if (request.method === "POST") {
        const id = Number(
          /deliveries\/(\d+)\/attempts/.exec(request.path)?.[1],
        );
        await onRedeliver(id);
        return ok({ status: 202, body: {}, notModified: false });
      }
      const page = pages[request.path] ?? { entries: [], next: null };
      return ok({
        status: 200,
        body: page.entries,
        notModified: false,
        next: page.next,
      });
    },
  };
}

test("a delivery refused with 429 is admitted later through the redrive job", async () => {
  harness = intakeHarness();
  const payload = (n: number) => ({
    after: `sha-${n}`,
    repository: { full_name: "acme/widgets" },
  });
  for (let n = 0; n < DELIVERIES_PER_SECOND; n++)
    expect((await harness.github(payload(n), `g-${n}`)).status).toBe(202);
  // The 101st in the second is refused, as GitHub's log then records it.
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
  const github = fakeGithub(
    {
      [FIRST_PAGE]: {
        entries: [
          entry(3, "g-refused", "Invalid HTTP Response: 429", at),
          entry(2, "g-0", "OK", at),
          // Admitted, though GitHub saw the attempt fail: never asked for.
          entry(1, "g-1", "Timed out", at),
        ],
        next: null,
      },
    },
    // GitHub sends the same delivery again, under its own id.
    async () => {
      await harness.send("github", refusedBody, refusedHeaders);
    },
  );
  const handler = redriveHandler(
    { ...harness.ports, outbound: github },
    { configured: true },
  );
  expect(await handler(context(), { job: REDRIVE_JOB, dueAt: 0 })).toEqual(
    ok(undefined),
  );
  expect(
    github.asked
      .filter((request) => request.method === "POST")
      .map((request) => request.path),
  ).toEqual(["/app/hook/deliveries/3/attempts"]);
  expect(
    harness
      .rows("webhook_deliveries")
      .some((row) => row.delivery_id === "g-refused"),
  ).toBe(true);
  expect(
    harness
      .rows("admitted_deliveries")
      .some((row) => row.delivery_id === "g-refused"),
  ).toBe(true);
});

test("the log is read page by page, once a run per GUID, back to 3 days", async () => {
  harness = intakeHarness();
  const now = harness.ports.clock.now();
  const old = now - GITHUB_KEEPS_DELIVERIES_MS - 1;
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
    "POST /app/hook/deliveries/12/attempts",
    "GET /app/hook/deliveries?per_page=100&cursor=2",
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
