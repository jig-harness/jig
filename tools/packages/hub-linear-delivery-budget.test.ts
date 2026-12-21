// Scope: what a listing of a large Linear team leaves of the hour's requests
// for the issues that a delivery names.
import { expect, test } from "bun:test";
import type { HubRequest } from "../../packages/hub/src/server/types.ts";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import {
  LINEAR_PARTITION,
  makeIssue,
  openLinearHub,
  TEAM,
  WORKSPACE,
} from "./hub-linear-fixture.ts";

const CALLS = 20;
const HOUR_MS = 3_600_000;

test("an issue that a delivery names is read while the first listing has used its share", async () => {
  await using env = await openLinearHub({ callsPerHour: CALLS, pageSize: 50 });
  const { linearServer, clock, intake, hub } = env;
  for (let index = 1; index <= 40; index += 1)
    linearServer.issues.set(`iss-${index}`, makeIssue(`iss-${index}`));
  const windowOf = () => Math.floor(clock.wallMs() / HOUR_MS);
  const known = (id: string) =>
    hub.hub.sourceItem(LINEAR_PARTITION, issueTarget(TEAM, id));
  const deliver = (id: string) =>
    intake.handlers.linear?.({
      message: {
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
      },
      rawBody: new Uint8Array(),
      signal: new AbortController().signal,
    } as HubRequest);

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
  const [named = ""] = waiting;
  expect((await deliver(named))?.status).toBe(200);
  await env.pass(() => known(named) !== undefined, 15_000);
  expect(linearServer.requests).toHaveLength(listed + 1);

  // Deliveries take what is left, and never more than the whole allowance.
  for (const id of waiting.slice(1)) await deliver(id);
  await env.pass(() => linearServer.requests.length >= CALLS, 60_000);
  await env.pass(() => false, 60_000).catch(() => undefined);
  expect(windowOf()).toBe(window);
  expect(linearServer.requests).toHaveLength(CALLS);
}, 60_000);
