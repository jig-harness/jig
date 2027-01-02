import { expect, test } from "bun:test";
import { createFront } from "../../packages/front/src/front.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  openHost,
  request,
} from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import { ISSUE, MINUTE, openWork, storeWork } from "./hub-work-fixture.ts";

const asUser = { ...asAlice, "x-jig-viewer": "user@example.com" };
const withRanOn = (headers: Record<string, string>) => ({
  ...headers,
  "x-jig-work-ran-on": "1",
});

test("work.show serves ranOn for shared hosts, nulls personal hosts for users, omits unknown hosts, and strips legacy callers", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const start = scratch.clock.now();

  const shared = await openHost(scratch, hub, "shared").join({
    ...request,
    hostKind: "shared",
    label: "Cedar",
  });
  const personal = await openHost(scratch, hub, "personal").join({
    ...request,
    hostKind: "personal",
    label: "Private-Laptop",
  });

  await hub.admin.allowViewer({
    ...terms,
    viewer: "front:alice@example.com",
    capabilities: ["work.read", "health.read"],
    fleetScope: "all",
  });
  await hub.admin.allowViewer({
    ...terms,
    viewer: "front:user@example.com",
    capabilities: ["work.read", "health.read"],
    fleetScope: "none",
  });

  const recordAttempt = (attemptNo: number, hostId: string, place?: string) => {
    storeWork(hub, (db) => {
      db.run(
        `INSERT INTO attempt(p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,patch_digest,proposal,terminal,granted_ms)
         VALUES ('work',?,?,?,'boot',1,?,?,NULL,NULL,'completed',?)`,
        [
          ISSUE,
          attemptNo,
          hostId,
          `lease-${attemptNo}`,
          start + 10 * MINUTE,
          start + attemptNo * MINUTE,
        ],
      );
      if (place) {
        db.run(
          `INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,work_id,attempt_no,host_id,details)
           VALUES ('work',?,?,1,'ref',?,?,'complete',?,?,?,?)`,
          [
            JSON.stringify(["host", hostId]),
            JSON.stringify(["result", ISSUE, attemptNo, "proposal"]),
            start + attemptNo * MINUTE,
            start + attemptNo * MINUTE,
            ISSUE,
            attemptNo,
            hostId,
            JSON.stringify({ version: 1, execution: { place } }),
          ],
        );
      }
    });
  };

  // 1. Shared host with execution.place
  recordAttempt(1, shared.hostId, "process");
  const sharedUser = await ask(
    hub,
    "feed",
    "/feed/work/show",
    withRanOn(asUser),
    frame("work.show", { workId: ISSUE }),
  );
  expect(sharedUser).toMatchObject({
    status: 200,
    payload: { ranOn: { name: "Cedar", place: "process" } },
  });
  expect(JSON.stringify(sharedUser.payload)).not.toContain(shared.hostId);

  // Legacy caller without X-Jig-Work-Ran-On gets no ranOn field.
  const legacy = await ask(
    hub,
    "feed",
    "/feed/work/show",
    asUser,
    frame("work.show", { workId: ISSUE }),
  );
  expect(legacy.status).toBe(200);
  expect(legacy.payload).not.toHaveProperty("ranOn");

  // Departed shared host still shows its last display name (after rename).
  await hub.admin.renameHost(shared.hostId, "Cedar-West");
  await hub.admin.revokeHost({ hostId: shared.hostId, actor: "operator" });
  const departedShared = await ask(
    hub,
    "feed",
    "/feed/work/show",
    withRanOn(asUser),
    frame("work.show", { workId: ISSUE }),
  );
  expect(departedShared).toMatchObject({
    status: 200,
    payload: { ranOn: { name: "Cedar-West", place: "process" } },
  });

  // 2. Personal host: user sees name: null and NEVER sees Private-Laptop or hostId anywhere.
  recordAttempt(2, personal.hostId, "process");
  const personalUser = await ask(
    hub,
    "feed",
    "/feed/work/show",
    withRanOn(asUser),
    frame("work.show", { workId: ISSUE }),
  );
  const personalAdmin = await ask(
    hub,
    "feed",
    "/feed/work/show",
    withRanOn(asAlice),
    frame("work.show", { workId: ISSUE }),
  );
  expect(personalUser).toMatchObject({
    status: 200,
    payload: { ranOn: { name: null, place: "process" } },
  });
  expect(personalAdmin).toMatchObject({
    status: 200,
    payload: {
      ranOn: { name: "Private-Laptop", place: "process" },
      row: { hostId: personal.hostId },
    },
  });

  // Check ALL user feed/list/show/capacity responses for zero personal name and zero hostId leakage.
  const userList = await ask(
    hub,
    "feed",
    "/feed/work/list",
    asUser,
    frame("work.list", {}),
  );
  const userFiltered = await ask(
    hub,
    "feed",
    "/feed/work/list",
    asUser,
    frame("work.list", { filter: { hostIds: [personal.hostId] } }),
  );
  const userSnap = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    asUser,
    frame("viewer.snapshot", { views: ["work", "merge", "health"] }),
  );
  const userCap = await ask(
    hub,
    "feed",
    "/feed/fleet/hosts",
    asUser,
    frame("host.capacity", {}),
  );
  expect(userFiltered).toMatchObject({ status: 200, payload: { items: [] } });
  expect(userCap).toMatchObject({ status: 200, payload: { items: [] } });
  const userData = JSON.stringify([
    personalUser.payload,
    userList.payload,
    userFiltered.payload,
    userSnap.payload,
    userCap.payload,
  ]);
  expect(userData).not.toContain("Private-Laptop");
  expect(userData).not.toContain(personal.hostId);
  expect(userData).not.toContain(shared.hostId);

  // Departed personal host: user still gets name: null, admin still gets Private-Laptop.
  await hub.admin.revokeHost({ hostId: personal.hostId, actor: "operator" });
  expect(
    await ask(
      hub,
      "feed",
      "/feed/work/show",
      withRanOn(asUser),
      frame("work.show", { workId: ISSUE }),
    ),
  ).toMatchObject({
    status: 200,
    payload: { ranOn: { name: null, place: "process" } },
  });
  expect(
    await ask(
      hub,
      "feed",
      "/feed/work/show",
      withRanOn(asAlice),
      frame("work.show", { workId: ISSUE }),
    ),
  ).toMatchObject({
    status: 200,
    payload: { ranOn: { name: "Private-Laptop", place: "process" } },
  });

  // 3. Unknown host: ranOn omitted.
  recordAttempt(3, "f".repeat(32));
  const unknown = await ask(
    hub,
    "feed",
    "/feed/work/show",
    withRanOn(asUser),
    frame("work.show", { workId: ISSUE }),
  );
  expect(unknown.status).toBe(200);
  expect(unknown.payload).not.toHaveProperty("ranOn");

  // 4. Legacy shared host with an IP address label never leaks IP or hostId.
  storeWork(hub, (db) => {
    db.run(
      `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
       VALUES ('directory','host-label',?,99,?,?,?)`,
      [
        shared.hostId,
        shared.hostId,
        start + 100,
        JSON.stringify({ version: 1, label: "192.0.2.99" }),
      ],
    );
  });
  recordAttempt(4, shared.hostId, "process");
  const legacyIp = await ask(
    hub,
    "feed",
    "/feed/work/show",
    withRanOn(asUser),
    frame("work.show", { workId: ISSUE }),
  );
  expect(legacyIp.status).toBe(200);
  expect(legacyIp.payload).not.toHaveProperty("ranOn");
  expect(JSON.stringify(legacyIp.payload)).not.toContain("192.0.2.99");
  expect(JSON.stringify(legacyIp.payload)).not.toContain(shared.hostId);

  // Restore clean label for front forwarding check.
  storeWork(hub, (db) => {
    db.run(
      `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
       VALUES ('directory','host-label',?,100,?,?,?)`,
      [
        shared.hostId,
        shared.hostId,
        start + 101,
        JSON.stringify({ version: 1, label: "Cedar-West" }),
      ],
    );
  });

  // 5. Front forwards X-Jig-Work-Ran-On: 1 to the Hub.
  const feedOrigin = hub.listeners.feed?.origin;
  if (!feedOrigin) throw new Error("missing feed listener");
  const front = createFront({
    hubUrl: feedOrigin,
    dashboardOrigin: "https://relay.example.test",
    secret: FRONT_SECRET,
  });
  await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
  try {
    const address = front.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const frontReply = await fetch(
      `http://127.0.0.1:${address.port}/feed/work/show`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-host": "relay.example.test",
          "tailscale-user-login": "user@example.com",
          "x-forwarded-for": "192.0.2.7",
          "x-jig-work-ran-on": "1",
        },
        body: JSON.stringify(frame("work.show", { workId: ISSUE })),
      },
    );
    expect(frontReply.status).toBe(200);
    expect(await frontReply.json()).toMatchObject({
      payload: { ranOn: { name: "Cedar-West", place: "process" } },
    });
  } finally {
    await new Promise<void>((resolve) => front.close(() => resolve()));
  }
});
