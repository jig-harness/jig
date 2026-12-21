// Scope: the status of a rolling upgrade as the dashboard asks a whole Hub for
// it: who gets which part, and what a Hub answers that takes part in none.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { browser } from "../../../packages/app/src/__tests__/binding.ts";
import { LiveViewer } from "../../../packages/app/src/live-viewer.ts";
import { ViewerProtocol } from "../../../packages/app/src/protocol.ts";
import { createFront } from "../../../packages/front/src/front.ts";
import { statusOf } from "../../../packages/hub/src/rollout/status.ts";
import {
  FRONT_SECRET,
  ORIGIN,
  type TestHub,
} from "../hub-enrollment-fixture.ts";
import {
  asAlice,
  ask,
  bearer,
  frame,
  refused,
  terms,
} from "../hub-viewer-requests.ts";
import { cliToken } from "../hub-work-fixture.ts";
import {
  installed,
  MINUTE,
  next,
  old,
  openRollout,
  type World,
} from "./hub-fixture.ts";

const whole = {
  ...terms,
  capabilities: ["work.read", "health.read"],
  fleetScope: "all",
} as const;

/** A rollout that halted: a host took its step without the permission. */
async function halted(world: World) {
  const { second } = world;
  expect(await world.begin()).toMatchObject({ ok: true });
  expect(await world.prepare()).toMatchObject({ ok: true });
  await world.replaceHub({ ...old, hub: next.hub });
  await world.present();
  expect(await world.reserve("dispatcher", [second])).toMatchObject({
    ok: true,
  });
  const packages = installed(old, { dispatcher: next.dispatcher });
  expect(await second.hello(packages, "next")).toMatchObject({ status: 200 });
}

const askStatus = (
  hub: TestHub,
  headers: Record<string, string> = asAlice,
  listener: "feed" | "auth" = "feed",
) =>
  ask(
    hub,
    listener,
    "/feed/rollout/status",
    headers,
    frame("rollout.status", {}),
  );

/** The dashboard's own client, live before this Hub through the front. */
async function openPage({ hub, scratch }: World) {
  const unix = join(scratch.directory, "front.sock");
  const front = createFront({
    hubUrl: hub.listeners.feed.origin,
    dashboardOrigin: ORIGIN,
    secret: FRONT_SECRET,
  });
  await new Promise<void>((resolve) => front.listen(unix, resolve));
  const viewer = new LiveViewer(
    new ViewerProtocol(browser, (wire, headers, signal) => {
      headers.set("Origin", ORIGIN);
      headers.set("X-Forwarded-Host", new URL(ORIGIN).host);
      headers.set("Tailscale-User-Login", "alice@example.com");
      return fetch(`http://localhost${wire.path}`, {
        unix,
        method: wire.method,
        headers,
        signal,
        body: wire.body,
      });
    }),
  );
  const live = Promise.withResolvers<void>();
  viewer.subscribe(({ phase }) => {
    if (phase === "live") live.resolve();
  });
  viewer.setActive(true);
  await live.promise;
  return {
    read: () => viewer.status("rollout.status", new AbortController().signal),
    async [Symbol.asyncDispose]() {
      viewer.dispose();
      front.closeAllConnections();
      await new Promise((resolve) => front.close(resolve));
    },
  };
}

test("the dashboard reads a halted rollout through the front as the operator sees it", async () => {
  await using world = await openRollout();
  const { hub, first, second, status } = world;
  await hub.admin.allowViewer(whole);
  await halted(world);
  await using page = await openPage(world);
  const read = await page.read();
  expect(read).toEqual(status());
  expect(read).toMatchObject({
    state: "halted",
    approval: { by: "operator" },
    hub: { digest: next.hub, step: "writer" },
  });
  expect(read.stoppedBecause).toContain(second.hostId);
  expect(read.installations.map(({ hostId }) => hostId).sort()).toEqual(
    [first.hostId, second.hostId].sort(),
  );
});

test("who may not see the hosts gets no host, no count of them and no text that names one", async () => {
  await using world = await openRollout();
  const { hub, first, second } = world;
  await hub.admin.allowViewer({ ...whole, fleetScope: "none" });
  await halted(world);

  const answer = await askStatus(hub);
  expect(answer).toMatchObject({
    status: 200,
    payload: {
      state: "halted",
      transitionId: world.transition.transitionId,
      approval: null,
      stoppedBecause: null,
      unavailable: 0,
      upgraded: 0,
      installations: [],
    },
  });
  const text = JSON.stringify(answer);
  for (const { hostId } of [first, second]) expect(text).not.toContain(hostId);
  expect(text).not.toContain("operator");
});

test("who may see some hosts gets those, and counts of no other", async () => {
  await using world = await openRollout();
  const { hub, first, second } = world;
  await halted(world);
  // Nobody has answered for three minutes, so every host counts as away.
  world.scratch.advance(3 * MINUTE);
  const snapshot = hub.hub.rolloutSnapshot();
  assert(snapshot);
  expect(statusOf(snapshot)).toMatchObject({ unavailable: 2 });
  const part = statusOf(snapshot, new Set([first.hostId]));
  expect(part).toMatchObject({
    approval: null,
    stoppedBecause: null,
    unavailable: 1,
    installations: [{ hostId: first.hostId }],
  });
  expect(JSON.stringify(part)).not.toContain(second.hostId);
});

test("only a signed-in person with access to health reads the status", async () => {
  await using world = await openRollout();
  const { hub } = world;
  await hub.admin.allowViewer(terms);
  expect(await askStatus(hub)).toEqual(refused(403, "outside-scope"));
  await hub.admin.allowViewer(whole);
  expect(await askStatus(hub, bearer(await cliToken(hub)))).toEqual(
    refused(403, "outside-scope"),
  );
  expect((await askStatus(hub, {})).status).toBe(401);
  expect(
    await ask(
      hub,
      "feed",
      "/feed/rollout/status",
      asAlice,
      frame("rollout.status", { hostId: "all" }),
    ),
  ).toEqual(refused(400, "invalid-request"));
});

test("a Hub that takes part answers before its first rollout, and another one does not know the question", async () => {
  await using taking = await openRollout();
  await taking.hub.admin.allowViewer(whole);
  expect(await askStatus(taking.hub)).toMatchObject({
    status: 200,
    payload: { state: "idle", transitionId: null, hub: { digest: old.hub } },
  });
  await using plain = await openRollout({ rollout: false });
  await plain.hub.admin.allowViewer(whole);
  expect(await askStatus(plain.hub)).toEqual(refused(404, "not-found"));
  await using page = await openPage(plain);
  // The page hides its section only for this code.
  expect(await page.read().catch((error: unknown) => error)).toMatchObject({
    code: "not-found",
  });
});
