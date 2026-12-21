import { expect, test } from "bun:test";
import { join } from "node:path";
import { joinHub } from "../../packages/dispatcher/src/enrollment/join.ts";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  request,
} from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import { storeWork } from "./hub-work-fixture.ts";

const GENERATED = /^host-[a-z0-9]{4}$/;

const allowAdmin = (hub: Awaited<ReturnType<typeof openHub>>) =>
  hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
    fleetScope: "all",
  });

async function hostNames(hub: Awaited<ReturnType<typeof openHub>>) {
  const reply = await ask(
    hub,
    "feed",
    "/feed/fleet/hosts",
    asAlice,
    frame("host.capacity", {}),
  );
  expect(reply.status).toBe(200);
  const items = (
    reply.payload as unknown as {
      items: readonly { hostId: string; displayName: string }[];
    }
  ).items;
  return new Map(items.map((item) => [item.hostId, item.displayName]));
}

test("empty, localhost, container ID, and address-derived join labels become random host-xxxx names", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "meaningless-names");
  await allowAdmin(hub);

  const labels = [
    " ",
    "localhost",
    "localhost.localdomain",
    "a1b2c3d4e5f6",
    "192.0.2.1",
    "::1",
    "ip-10-0-1-2",
    "ip-172-31-42-10.ec2.internal",
    "ec2-198-51-100-1.compute-1.amazonaws.com",
    "10-0-1-2",
  ];
  const enrolled = [];
  for (const [index, label] of labels.entries()) {
    enrolled.push(
      await openHost(scratch, hub, `m-${index}`).join({ ...request, label }),
    );
  }
  const names = await hostNames(hub);
  const seen = new Set<string>();
  for (const { hostId } of enrolled) {
    const name = names.get(hostId) ?? "";
    expect(name).toMatch(GENERATED);
    expect(name).not.toContain(hostId.slice(0, 4));
    expect(seen.has(name)).toBe(false);
    seen.add(name);
  }
});

test("pool names number sequentially and never reuse numbers after a host leaves", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "pool-names");
  await allowAdmin(hub);

  const manual = await openHost(scratch, hub, "manual").join({
    ...request,
    label: "builders-1",
  });
  const firstPool = await openHost(scratch, hub, "pool-a").join({
    ...request,
    label: "builders-#",
  });
  const secondPool = await openHost(scratch, hub, "pool-b").join({
    ...request,
    label: "builders-#",
  });
  let names = await hostNames(hub);
  expect(names.get(manual.hostId)).toBe("builders-1");
  expect(names.get(firstPool.hostId)).toBe("builders-2");
  expect(names.get(secondPool.hostId)).toBe("builders-3");

  await hub.admin.revokeHost({ hostId: firstPool.hostId, actor: "operator" });
  const thirdPool = await openHost(scratch, hub, "pool-c").join({
    ...request,
    label: "builders-#",
  });
  names = await hostNames(hub);
  expect(names.get(thirdPool.hostId)).toBe("builders-4");
});

test("two concurrent approvals for the same name assign distinct names", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "concurrent-approvals");
  await allowAdmin(hub);

  const stateA = openEnrollmentState(
    join(scratch.directory, "conc-a"),
    hub.pin.instanceId,
  );
  const stateB = openEnrollmentState(
    join(scratch.directory, "conc-b"),
    hub.pin.instanceId,
  );
  let approvedBoth = false;
  const barrier = {
    ...scratch.clock,
    async sleep() {
      if (approvedBoth) return;
      const pending = hub.admin
        .joins()
        .filter(({ status }) => status === "pending");
      if (pending.length < 2) {
        await Bun.sleep(10);
        return;
      }
      approvedBoth = true;
      await Promise.all(
        pending.map((item) =>
          hub.admin.approve({
            ...item,
            ownerEligible: true,
            actor: "operator",
          }),
        ),
      );
    },
  };
  const [a, b] = await Promise.all([
    joinHub(
      hub.pin,
      { ...request, label: "Cedar" },
      stateA,
      () => undefined,
      barrier,
    ),
    joinHub(
      hub.pin,
      { ...request, label: "Cedar" },
      stateB,
      () => undefined,
      barrier,
    ),
  ]);
  const names = await hostNames(hub);
  const pair = [names.get(a.hostId) ?? "", names.get(b.hostId) ?? ""].sort();
  expect(pair).toContain("Cedar");
  const other = pair.find((n) => n !== "Cedar") ?? "";
  expect(other).toMatch(GENERATED);
});

test("a restart keeps the name, re-join with the same key keeps it unless taken, and a new machine can take a departed name", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "rejoin-and-departed");
  await allowAdmin(hub);

  const hostA = openHost(scratch, hub, "host-a");
  const joinedA = await hostA.join({ ...request, label: "localhost" });
  const initialName = (await hostNames(hub)).get(joinedA.hostId) ?? "";
  expect(initialName).toMatch(GENERATED);

  // Rename and restart: keeps renamed name.
  await hub.admin.renameHost(joinedA.hostId, "Alder");
  await hostA.restart();
  expect((await hostNames(hub)).get(joinedA.hostId)).toBe("Alder");

  // Leave and re-join with the same key (even with a blank/meaningless label): gets "Alder" back.
  await hostA.leave("operator-leave");
  const rejoinedA = await hostA.join(
    { ...request, label: " " },
    { rejoinHostId: joinedA.hostId },
  );
  expect((await hostNames(hub)).get(rejoinedA.hostId)).toBe("Alder");

  // Leave again; a NEW machine takes the departed host's name "Alder".
  await hostA.leave("operator-leave");
  const hostB = openHost(scratch, hub, "host-b");
  const joinedB = await hostB.join({ ...request, label: "Alder" });
  expect((await hostNames(hub)).get(joinedB.hostId)).toBe("Alder");

  // Now hostA rejoins while "Alder" is taken: gets a fresh generated name.
  const rejoinedAgain = await hostA.join(
    { ...request, label: " " },
    { rejoinHostId: joinedA.hostId },
  );
  const afterConflict = (await hostNames(hub)).get(rejoinedAgain.hostId) ?? "";
  expect(afterConflict).toMatch(GENERATED);
  expect(afterConflict).not.toBe("Alder");

  // Re-join with the exact same key fingerprint (without rejoinHostId) gets its name back.
  const prior = hub.admin.hosts().find((h) => h.hostId === joinedB.hostId);
  expect(prior?.label).toBe("Alder");
  if (!prior) throw new Error("missing prior host");
  await hostB.leave("operator-leave");
  const started = await hub.hub.startJoin({
    joinId: "0123456789abcdef0123456789abcdef",
    pollTokenHash: "poll-hash-same-key",
    userCode: "SAMEKEY1",
    publicKey: "pub",
    keyFingerprint: prior.keyFingerprint,
    encryptionPublicKey: "enc",
    encryptionKeyFingerprint: "sha256:enc",
    role: "dispatcher",
    hostKind: "personal",
    totalSlots: 1,
    label: "localhost",
    requestedScope: request.scope,
    challenge: "chal",
  });
  expect(started.ok).toBe(true);
  const approvedSameKey = await hub.admin.approve({
    userCode: "SAMEKEY1",
    keyFingerprint: prior.keyFingerprint,
    encryptionKeyFingerprint: "sha256:enc",
    ownerEligible: true,
    actor: "operator",
  });
  expect(approvedSameKey.label).toBe("Alder");
});

test("rename-host refuses taken names and tolerates legacy duplicate names", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "rename-conflicts");
  await allowAdmin(hub);

  const first = await openHost(scratch, hub, "r-a").join({
    ...request,
    label: "Birch",
  });
  const second = await openHost(scratch, hub, "r-b").join({
    ...request,
    label: "Spruce",
  });

  // Case-insensitive conflict refused.
  await expect(hub.admin.renameHost(second.hostId, "birch")).rejects.toThrow();
  // Renaming to its own name with different case is allowed.
  await hub.admin.renameHost(second.hostId, "spruce");
  expect((await hostNames(hub)).get(second.hostId)).toBe("spruce");

  // Simulate legacy duplicate names from before hosts-4 by inserting a matching host-label event.
  storeWork(hub, (db) => {
    db.run(
      `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
       VALUES ('directory','host-label',?,99,?,?,?)`,
      [
        second.hostId,
        second.hostId,
        scratch.clock.now(),
        JSON.stringify({ version: 1, label: "Birch" }),
      ],
    );
  });

  // A third join requesting "Birch" gets a generated name.
  const third = await openHost(scratch, hub, "r-c").join({
    ...request,
    label: "Birch",
  });
  expect((await hostNames(hub)).get(third.hostId)).toMatch(GENERATED);

  // Renaming one duplicate onto the shared duplicate name fails, renaming away succeeds.
  await expect(hub.admin.renameHost(first.hostId, "Birch")).rejects.toThrow();
  await hub.admin.renameHost(first.hostId, "Birch-East");
  expect((await hostNames(hub)).get(first.hostId)).toBe("Birch-East");

  // Repeated collisions from a colliding generator never produce an unchecked duplicate.
  const colliding = await hub.hub.startJoin({
    joinId: "fedcba9876543210fedcba9876543210",
    pollTokenHash: "poll-hash-collide",
    userCode: "COLLIDE1",
    publicKey: "pub2",
    keyFingerprint: "sha256:pub2",
    encryptionPublicKey: "enc2",
    encryptionKeyFingerprint: "sha256:enc2",
    role: "dispatcher",
    hostKind: "shared",
    totalSlots: 1,
    label: "Birch",
    requestedScope: request.scope,
    challenge: "chal2",
  });
  expect(colliding.ok).toBe(true);
  const approvedFallback = await hub.hub.approveJoin({
    userCode: "COLLIDE1",
    keyFingerprint: "sha256:pub2",
    encryptionKeyFingerprint: "sha256:enc2",
    ownerEligible: true,
    newHostId: "9".repeat(32),
    redeemChallenge: "redeem-chal",
    actor: "operator",
    generateLabel: () => "Birch",
  });
  expect(approvedFallback.ok).toBe(true);
  if (approvedFallback.ok) {
    expect(approvedFallback.join.approval?.label).not.toBe("Birch");
    expect(approvedFallback.join.approval?.label).toMatch(/^host-[a-z0-9]{8}$/);
  }
});
