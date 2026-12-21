// Scope: which issues a delivery names are still read when background reads
// have used their share of the hour's requests.
import { expect, test } from "bun:test";
import type { HubRequest } from "../../packages/hub/src/server/types.ts";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import {
  LINEAR_PARTITION,
  makeIssue,
  openLinearHub,
  PICKUP_LABEL,
  REPO_ID,
  TEAM,
  WORKSPACE,
} from "./hub-linear-fixture.ts";
import { LOCATION } from "./source-bindings/github-registry.ts";

/** An event as a verified delivery brings it to its handler. */
const event = (message: object) =>
  ({
    message,
    rawBody: new TextEncoder().encode(JSON.stringify(message)),
    signal: new AbortController().signal,
  }) as unknown as HubRequest;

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
    intake.handlers.linear?.(
      event({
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
      }),
    );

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

test("a GitHub issue that gets the pickup label is read after the repository's share is spent", async () => {
  await using env = await openLinearHub({
    githubCallsPerHour: 20,
    githubPickupLabel: PICKUP_LABEL,
  });
  const { apis, clock, intake } = env;
  const at = () => new Date(clock.wallMs()).toISOString();
  const deliver = (message: object) =>
    intake.handlers.github?.(
      event({
        repository: {
          id: Number(REPO_ID),
          owner: { id: Number(LOCATION.ownerId) },
        },
        ...message,
      }),
    );
  const reads = (operation: string) =>
    apis.asked.filter((asked) => asked === operation);
  const pause = (ms: number) =>
    env.pass(() => false, ms).catch(() => undefined);

  await using _running = intake.start();
  for (let index = 1; index <= 20; index += 1)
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
  expect(commits).toBeLessThan(20);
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
}, 60_000);
