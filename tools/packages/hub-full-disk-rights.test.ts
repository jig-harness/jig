// Scope: viewer rights for #5545 across every release-46 Hub surface on a real
// Hub (SQLite and PostgreSQL 18): machine row, Health, live changes, health.use,
// Work, Inbox, Web Push, narrow agent tokens (#5576) on HTTP and MCP, live team
// machine moves, offer decline draining, and CopyDamaged host path hiding.
import { strict as assert } from "node:assert";
import { expect, setDefaultTimeout, test } from "bun:test";
import { sourceItemOf } from "../../packages/hub/src/storage/index.ts";
import type { HostCapacityReply } from "../../packages/protocol/src/contract/entry.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import { signedIn } from "./hub-oidc-fixture.ts";
import {
  NORTH,
  openTeams,
  SOUTH,
  teamGroup,
  WAITING,
} from "./hub-teams-fixture.ts";
import { ask, bearer, frame, issue, refused } from "./hub-viewer-requests.ts";
import {
  decryptPush,
  makeDevice,
  makeVapid,
  PUBLIC_DNS,
  pushOf,
} from "./hub-web-push-fixture.ts";
import {
  FORGE,
  keepIssue,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

setDefaultTimeout(60_000);

const SECRET_PATH = "/var/lib/secret-host-path/publisher/repos/widgets-copy";

type Read = Awaited<ReturnType<typeof signedIn>>["read"];

const rec = (value: unknown): Record<string, unknown> =>
  value as Record<string, unknown>;

function latestAttempt(
  hub: TestHub,
  workId: string,
): { readonly attempt: number; readonly leaseId: string } {
  const found: { attempt_no: bigint; lease_id: string }[] = [];
  storeWork(hub, (db) => {
    const row = db
      .query<{ attempt_no: bigint; lease_id: string }, [string]>(
        "SELECT attempt_no, lease_id FROM attempt WHERE p='work' AND work_id=? ORDER BY attempt_no DESC LIMIT 1",
      )
      .get(workId);
    if (row) found.push(row);
  });
  const [first] = found;
  assert(first);
  return { attempt: Number(first.attempt_no), leaseId: first.lease_id };
}

const asToken = (
  hub: TestHub,
  token: string,
  extra: Record<string, string> = {},
): Read => {
  const headers = { ...bearer(token), ...extra };
  return (path, kind, payload = {}, more = {}) =>
    ask(hub, "feed", path, { ...headers, ...more }, frame(kind, payload));
};

async function mcpTool(
  hub: TestHub,
  token: string,
  name: string,
  args: object,
) {
  const response = await fetch(`${hub.listeners.feed.origin}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...bearer(token),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  return { status: response.status, text: await response.text() };
}

test("narrow tokens, MCP, live team moves, viewer.changes and health.use respect full-disk rights", async () => {
  using scratch = enrollmentScratch();
  const fleet = {
    ...teamGroup("fleet-widgets", { fleetScope: "all" }),
    repositories: [WIDGETS.repoId],
  };
  const bothFleet = {
    ...teamGroup("fleet-all", { fleetScope: "all" }),
    repositories: [WIDGETS.repoId, SECRETS.repoId],
  };
  const fleetNoRead = {
    ...teamGroup("fleet-watch", { fleetScope: "all" }),
    capabilities: ["fleet.read", "health.read"] as const,
    repositories: [WIDGETS.repoId, SECRETS.repoId],
  };
  const southTeam = { ...SOUTH, repositories: [SECRETS.repoId] };
  const noFleet = {
    ...teamGroup("work-only", { fleetScope: "none" }),
    capabilities: ["work.read"] as const,
    repositories: [WIDGETS.repoId, SECRETS.repoId],
  };
  await using scene = await openTeams(scratch, {
    grants: [fleet, bothFleet, fleetNoRead, southTeam, noFleet],
  });
  const { hub, ids, machines } = scene;
  await scene.propose("north");
  await scene.run("north");
  const widgets = WAITING.north;
  const secrets = `issue:${FORGE}:${SECRETS.repositoryId}:41`;
  const now = scratch.clock.now();

  const reportDisk = async (
    side: "north" | "south",
    seq: number,
    held: readonly string[],
  ) => {
    const { hostId, boot } = machines[side];
    const ok = await hub.hub.recordHostStatus(
      { hostId, boot, grantRevision: 1, nowMs: now + seq * 1_000 },
      {
        kind: "host.status",
        v: 1,
        id: `disk-${side}-${seq}`,
        payload: {
          hostSampleSeq: seq,
          sampledAtMs: now + seq * 1_000,
          totalSlots: 2,
          availableSlots: 0,
          activeAttempts: held.length,
          degraded: true,
          limitedBy: "disk",
          unplacedWork: held.map((workId) => ({
            workId,
            reason: "The disk refuses to keep its result (ENOSPC)",
          })),
        },
      },
    );
    assert(ok.ok, JSON.stringify(ok));
  };
  await reportDisk("north", 1, [widgets, secrets]);

  // Whole-fleet fleet.read/health.read without work.read sees disk limit, never work IDs.
  const watcher = await signedIn(hub, "watch", [fleetNoRead.group]);
  const wTok = await watcher.read(
    "/feed/tokens/issue",
    "viewer.token.issue",
    issue("watch-tok", {
      capabilities: ["fleet.read"],
      repositories: [WIDGETS.repoId, SECRETS.repoId],
    }).payload,
  );
  assert.equal(wTok.status, 200);
  const wHosts = await asToken(hub, rec(wTok.payload).token as string, {
    "x-jig-host-capacity-reason": "1",
  })("/feed/fleet/hosts", "host.capacity");
  expect(wHosts.status).toBe(200);
  const wNorth = (
    rec(wHosts.payload).items as HostCapacityReply["payload"]["items"]
  ).find((r) => r.hostId === ids.north);
  expect(wNorth?.limitedBy).toBe("disk");
  expect(wNorth?.circuitBreakerStates).toEqual([]);

  const joinedUser = await signedIn(hub, "amy", [fleet.group, southTeam.group]);
  const holdsOnNorth = async (read: Read) => {
    const { status, payload } = await read(
      "/feed/fleet/hosts",
      "host.capacity",
    );
    expect(status).toBe(200);
    const items = rec(payload).items as HostCapacityReply["payload"]["items"];
    return items
      .find((r) => r.hostId === ids.north)
      ?.circuitBreakerStates.map((s) => s.dependency)
      .toSorted();
  };
  expect(await holdsOnNorth(joinedUser.read)).toEqual([`disk:${widgets}`]);

  // Add north to south team: secrets appears immediately.
  await scene.setTeam("south", [southTeam.group], ["north", "south"]);
  expect(await holdsOnNorth(joinedUser.read)).toEqual(
    [`disk:${widgets}`, `disk:${secrets}`].toSorted(),
  );

  // Narrow agent tokens (#5576) from joinedUser on HTTP and MCP.
  const mint = async (
    key: string,
    cut: { capabilities: readonly string[]; repositories: readonly string[] },
    tokenClass: "human-cli" | "human-mcp" = "human-cli",
  ) => {
    const res = await joinedUser.read(
      "/feed/tokens/issue",
      "viewer.token.issue",
      {
        ...issue(key, cut).payload,
        tokenClass,
      },
    );
    assert.equal(res.status, 200, JSON.stringify(res.payload));
    return rec(res.payload).token as string;
  };
  const tokFleetOnly = await mint("f-only", {
    capabilities: ["fleet.read"],
    repositories: [WIDGETS.repoId, SECRETS.repoId],
  });
  expect(await holdsOnNorth(asToken(hub, tokFleetOnly))).toEqual([]);

  const tokWorkOnly = await mint("w-only", {
    capabilities: ["work.read"],
    repositories: [WIDGETS.repoId, SECRETS.repoId],
  });
  const wRead = asToken(hub, tokWorkOnly);
  expect(await wRead("/feed/fleet/hosts", "host.capacity")).toEqual(
    refused(403, "outside-scope"),
  );
  const wSnap = await wRead("/feed/snapshot", "viewer.snapshot", {
    views: ["health"],
  });
  expect(wSnap.status).toBe(200);
  expect(
    (rec(wSnap.payload).health as Record<string, unknown>).hosts,
  ).toBeUndefined();

  const tokWidgets = await mint("w-repo", {
    capabilities: ["work.read", "fleet.read"],
    repositories: [WIDGETS.repoId],
  });
  expect(await holdsOnNorth(asToken(hub, tokWidgets))).toEqual([
    `disk:${widgets}`,
  ]);

  const tokSecrets = await mint("s-repo", {
    capabilities: ["work.read", "fleet.read"],
    repositories: [SECRETS.repoId],
  });
  expect(await holdsOnNorth(asToken(hub, tokSecrets))).toEqual([
    `disk:${secrets}`,
  ]);

  const tokWidgetsMcp = await mint(
    "w-mcp",
    {
      capabilities: ["work.read", "fleet.read"],
      repositories: [WIDGETS.repoId],
    },
    "human-mcp",
  );
  const mcpRes = await mcpTool(
    hub,
    tokWidgetsMcp,
    "hub_host_capacity",
    frame("host.capacity", {}),
  );
  expect(mcpRes.status).toBe(200);
  expect(mcpRes.text).toContain(`disk:${widgets}`);
  expect(mcpRes.text).not.toContain(secrets);

  // Remove north from south team: secrets disappears immediately.
  await scene.setTeam("south", [southTeam.group], ["south"]);
  expect(await holdsOnNorth(joinedUser.read)).toEqual([`disk:${widgets}`]);

  // viewer.changes: adding/removing hidden work in unplacedWork leaks nothing.
  const ada = await signedIn(hub, "ada", [fleet.group]);
  const snap0 = await ada.read("/feed/snapshot", "viewer.snapshot", {
    views: ["health"],
  });
  expect(snap0.status).toBe(200);
  const cursor0 = rec(snap0.payload).cursor as string;
  await reportDisk("north", 2, [widgets]);
  const ch = await ada.read("/feed/changes", "viewer.changes", {
    cursor: cursor0,
    waitMs: 0,
  });
  expect(ch.status).toBe(200);
  expect(JSON.stringify(ch.payload)).not.toContain(secrets);

  // health.use: whole-fleet all-repos sees limitedBy disk (no workId); partial
  // repo is withheld; team-scoped and work-only get 403.
  const fullViewer = await signedIn(hub, "full", [bothFleet.group]);
  const useFull = await fullViewer.read("/feed/health/use", "health.use");
  expect(useFull.status).toBe(200);
  expect(rec(useFull.payload).withheld).toBe(false);
  expect(JSON.stringify(useFull.payload)).not.toContain(widgets);
  expect(JSON.stringify(useFull.payload)).not.toContain(secrets);
  const useHost = (
    rec(useFull.payload).hosts as {
      hostId: string;
      limitedBy: string | null;
    }[]
  ).find((h) => h.hostId === ids.north);
  expect(useHost?.limitedBy).toBe("disk");

  const usePartial = await ada.read("/feed/health/use", "health.use");
  expect(usePartial.status).toBe(200);
  expect(rec(usePartial.payload).withheld).toBe(true);
  expect(rec(usePartial.payload).hosts).toEqual([]);

  const sue = await signedIn(hub, "sue", [southTeam.group]);
  expect(await sue.read("/feed/health/use", "health.use")).toEqual(
    refused(403, "outside-scope"),
  );
  const workOnly = await signedIn(hub, "wo", [noFleet.group]);
  expect(await workOnly.read("/feed/health/use", "health.use")).toEqual(
    refused(403, "outside-scope"),
  );
});

test("Work and Inbox hide disk unplaced text from teams, hide decline detail, and never leak CopyDamaged host paths", async () => {
  using scratch = enrollmentScratch();
  const fleet = {
    ...teamGroup("fleet-all", { fleetScope: "all" }),
    repositories: [WIDGETS.repoId, SECRETS.repoId],
  };
  const team = { ...NORTH, repositories: [WIDGETS.repoId] };
  const noFleet = {
    ...teamGroup("work-only", { fleetScope: "none" }),
    capabilities: ["work.read"] as const,
    repositories: [WIDGETS.repoId],
  };
  await using scene = await openTeams(scratch, {
    grants: [fleet, team, noFleet],
  });
  const { hub, machines } = scene;
  const { hostId, boot } = machines.north;
  const now = scratch.clock.now();

  // 1. CopyDamaged terminal refusal on a pickup (contains host directory path).
  const damagedWork = WAITING.north;
  await scene.propose("north");
  const firstAttempt = latestAttempt(hub, damagedWork);
  const copyDamagedSummary = `This machine's git command failed while preparing publication. This host's copy of ${WIDGETS.repoId} is damaged, and repairs did not help. The patch is kept. Once no result of this repository waits for approval or is being published, delete ${SECRET_PATH}. The next publication makes the copy anew.`;
  expect(
    await hub.hub.recordWorkResult({
      hostId,
      authorityGeneration: 1,
      id: "copy-damaged-1",
      nowMs: now + 1_000,
      result: {
        idempotencyKey: "copy-damaged-1",
        workId: damagedWork,
        attempt: firstAttempt.attempt,
        leaseId: firstAttempt.leaseId,
        resultKind: "terminal",
        outcome: "refused",
        evidenceRevision: 1,
        completedAtMs: now + 1_000,
        summary: copyDamagedSummary,
      },
    }),
  ).toMatchObject({ ok: true });

  // Also test CopyDamaged summary preceded by a follow-up write line.
  const damagedFollowup = WAITING.south;
  await scene.propose("south");
  const secondAttempt = latestAttempt(hub, damagedFollowup);
  expect(
    await hub.hub.recordWorkResult({
      hostId: machines.south.hostId,
      authorityGeneration: 1,
      id: "copy-damaged-2",
      nowMs: now + 1_100,
      result: {
        idempotencyKey: "copy-damaged-2",
        workId: damagedFollowup,
        attempt: secondAttempt.attempt,
        leaseId: secondAttempt.leaseId,
        resultKind: "terminal",
        outcome: "refused",
        evidenceRevision: 1,
        completedAtMs: now + 1_100,
        summary: `Filed https://example.test/issues/99\n${copyDamagedSummary}`,
      },
    }),
  ).toMatchObject({ ok: true });

  // 2. Offered work with unplacedWork disk reason on host.status.
  const offeredWork = `issue:${FORGE}:${WIDGETS.repositoryId}:77`;
  await keepIssue(hub, offeredWork, now - 60_000);
  storeWork(hub, (db) => {
    db.run(
      "INSERT INTO work_order VALUES ('work',?,'refs/heads/main',1,1,NULL,2,'{}')",
      [offeredWork],
    );
    db.run("INSERT INTO offer VALUES ('work',?,?,?,?,1,1,'pending',?,'{}')", [
      "offer-disk-77",
      hostId,
      boot,
      offeredWork,
      now + 300_000,
    ]);
  });
  expect(
    await hub.hub.recordHostStatus(
      { hostId, boot, grantRevision: 1, nowMs: now + 2_000 },
      {
        kind: "host.status",
        v: 1,
        id: "disk-unplaced-77",
        payload: {
          hostSampleSeq: 1,
          sampledAtMs: now + 2_000,
          totalSlots: 2,
          availableSlots: 0,
          activeAttempts: 0,
          degraded: true,
          limitedBy: "disk",
          unplacedWork: [
            {
              workId: offeredWork,
              reason: "The disk refuses to keep its result (ENOSPC)",
            },
          ],
        },
      },
    ),
  ).toMatchObject({ ok: true });

  // 3. Work item whose offer was declined with draining ("The disk refuses writes").
  const declinedWork = `issue:${FORGE}:${WIDGETS.repositoryId}:78`;
  await keepIssue(hub, declinedWork, now - 60_000);
  const ref78 = sourceItemOf(declinedWork);
  assert(ref78);
  let input78 = hub.hub.nextSourceInvalidation(ref78.partition);
  let lastInput78 = input78;
  while (input78) {
    await hub.hub.applySourceInvalidation(input78);
    await hub.hub.confirmSourceInvalidation(input78, now);
    lastInput78 = input78;
    input78 = hub.hub.nextSourceInvalidation(ref78.partition);
  }
  assert(lastInput78);
  expect(
    await hub.hub.offerWork({
      workId: declinedWork,
      target: declinedWork,
      targets: [
        {
          kind: "branch",
          sourceInstanceId: FORGE,
          repositoryId: WIDGETS.repositoryId,
          ref: "refs/heads/topic-78",
        },
      ],
      repo: WIDGETS.repoId,
      actionKind: "pickup",
      offerId: "offer-decl-78",
      hostId,
      boot,
      grantRevision: 1,
      evidenceRevision: 1,
      lifetimeMs: 300_000,
      inputs: [lastInput78],
      publishTo: {
        sourceInstanceId: FORGE,
        repositoryId: WIDGETS.repositoryId,
      },
      offered: {
        targetKind: "pickup",
        itemId: "78",
        baseSha: "1".repeat(40),
        baseBranch: "main",
      },
    }),
  ).toMatchObject({ ok: true });
  expect(
    await hub.hub.declineOffer({
      id: "decline-78",
      idempotencyKey: "decline-78",
      hostId,
      boot,
      offerId: "offer-decl-78",
      workId: declinedWork,
      reason: "draining",
      grantRevision: 1,
      authorityGeneration: 1,
      nowMs: now + 2_000,
    }),
  ).toMatchObject({ ok: true });

  const viewers = {
    whole: await signedIn(hub, "whole", [fleet.group]),
    team: await signedIn(hub, "team", [team.group]),
    none: await signedIn(hub, "none", [noFleet.group]),
  };

  for (const [label, person] of Object.entries(viewers)) {
    const showDamaged = await person.read("/feed/work/show", "work.show", {
      workId: damagedWork,
    });
    expect(showDamaged.status).toBe(200);
    const snap = await person.read("/feed/snapshot", "viewer.snapshot", {
      views: ["work", "inbox", "health"],
    });
    expect(snap.status).toBe(200);
    const combined =
      JSON.stringify(showDamaged.payload) + JSON.stringify(snap.payload);
    expect({ label, leakedPath: combined.includes(SECRET_PATH) }).toEqual({
      label,
      leakedPath: false,
    });
    expect(combined).toContain(
      "This machine's git command failed while preparing publication.",
    );

    const showOffered = await person.read("/feed/work/show", "work.show", {
      workId: offeredWork,
    });
    expect(showOffered.status).toBe(200);
    const offeredReason = String(
      (rec(showOffered.payload).row as { reason?: string } | undefined)
        ?.reason ?? "",
    );
    if (label === "whole") {
      expect(offeredReason).toContain(
        "The disk refuses to keep its result (ENOSPC)",
      );
    } else if (label === "team") {
      expect(offeredReason).toContain(
        "None of its agents takes this work now.",
      );
      expect(offeredReason).not.toContain("ENOSPC");
      expect(offeredReason).not.toContain("disk");
    } else {
      expect(offeredReason).not.toContain("ENOSPC");
      expect(offeredReason).not.toContain("disk");
      expect(offeredReason).not.toContain("None of its agents");
    }

    const showDecl = await person.read("/feed/work/show", "work.show", {
      workId: declinedWork,
    });
    expect(showDecl.status).toBe(200);
    const declText = JSON.stringify(showDecl.payload);
    expect(declText).toContain("Last offer declined (draining).");
    expect(declText).not.toContain("The disk refuses writes");
  }

  const showFollowup = await viewers.whole.read(
    "/feed/work/show",
    "work.show",
    {
      workId: damagedFollowup,
    },
  );
  expect(showFollowup.status).toBe(200);
  const fuText = JSON.stringify(showFollowup.payload);
  expect(fuText).not.toContain(SECRET_PATH);
  expect(fuText).toContain(
    "This machine's git command failed while preparing publication.",
  );
});

test("Web Push never leaks held disk work, disk codes, or CopyDamaged paths", async () => {
  using scratch = enrollmentScratch();
  const device = makeDevice();
  const pushes: { sub: string; payload: ReturnType<typeof decryptPush> }[] = [];
  const fullFleet = {
    ...teamGroup("fleet-all", { fleetScope: "all" }),
    capabilities: ["work.read", "health.read", "fleet.read"] as const,
    repositories: [WIDGETS.repoId, SECRETS.repoId],
  };
  const teamNorth = {
    ...NORTH,
    capabilities: ["work.read", "health.read", "fleet.read"] as const,
    repositories: [WIDGETS.repoId],
  };
  const southTeam = {
    ...SOUTH,
    capabilities: ["work.read", "health.read", "fleet.read"] as const,
    repositories: [SECRETS.repoId],
  };
  const noFleet = {
    ...teamGroup("no-fleet", { fleetScope: "none" }),
    capabilities: ["work.read"] as const,
    repositories: [WIDGETS.repoId],
  };
  await using scene = await openTeams(scratch, {
    grants: [fullFleet, teamNorth, southTeam, noFleet],
    push: {
      vapid: makeVapid(scratch.directory),
      lookup: PUBLIC_DNS,
      coalesceMs: 10,
      sendRaw: async ({ pinned, body }) => {
        pushes.push({
          sub: pinned.url.pathname.slice(1),
          payload: decryptPush(body, device),
        });
        return { status: 201, retryAfterHeader: null };
      },
    },
  });
  const { hub, machines } = scene;
  const now = scratch.clock.now();

  for (const [sub, group] of [
    ["whole", fullFleet.group],
    ["team-north", teamNorth.group],
    ["team-south", southTeam.group],
    ["no-fleet", noFleet.group],
  ] as const) {
    const person = await signedIn(hub, sub, [group]);
    expect(
      await person.read("/feed/push/subscribe", "push.subscribe", {
        endpoint: `https://fcm.googleapis.com/${sub}`,
        keys: device.keys,
        eventKinds: [
          "publication-waiting",
          "need-parked",
          "followup-failed",
          "pr-ready",
        ],
      }),
    ).toMatchObject({ status: 200 });
  }
  await pushOf(hub).flush();
  pushes.splice(0);

  await scene.run("north");
  const secrets = `issue:${FORGE}:${SECRETS.repositoryId}:41`;
  const { hostId, boot } = machines.north;
  expect(
    await hub.hub.recordHostStatus(
      { hostId, boot, grantRevision: 1, nowMs: now },
      {
        kind: "host.status",
        v: 1,
        id: "disk-push-1",
        payload: {
          hostSampleSeq: 1,
          sampledAtMs: now,
          totalSlots: 2,
          availableSlots: 0,
          activeAttempts: 1,
          degraded: true,
          limitedBy: "disk",
          unplacedWork: [
            {
              workId: secrets,
              reason: "The disk refuses to keep its result (ENOSPC)",
            },
          ],
        },
      },
    ),
  ).toMatchObject({ ok: true });

  await pushOf(hub).flush();
  expect(pushes).toEqual([]);

  await scene.propose("north");
  await pushOf(hub).flush();
  expect(pushes.map((p) => `${p.sub} ${p.payload.kind}`).toSorted()).toEqual([
    "team-north publication-waiting",
    "whole publication-waiting",
  ]);
  for (const { payload } of pushes) {
    const text = JSON.stringify(payload);
    expect(text).not.toMatch(/disk|ENOSPC|secrets|secret-host-path/i);
  }
  pushes.splice(0);

  const pushAttempt = latestAttempt(hub, WAITING.north);
  expect(
    await hub.hub.recordWorkResult({
      hostId,
      authorityGeneration: 1,
      id: "copy-damaged-push",
      nowMs: now + 1_000,
      result: {
        idempotencyKey: "copy-damaged-push",
        workId: WAITING.north,
        attempt: pushAttempt.attempt,
        leaseId: pushAttempt.leaseId,
        resultKind: "terminal",
        outcome: "refused",
        evidenceRevision: 1,
        completedAtMs: now + 1_000,
        summary: `This machine's git command failed while preparing publication. delete ${SECRET_PATH}`,
      },
    }),
  ).toMatchObject({ ok: true });
  await pushOf(hub).flush();
  expect(pushes).toEqual([]);
});
