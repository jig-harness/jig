// The Slack action bridge on the Hub's recovered coordinator: a press takes the
// path of a viewer command, with its log, its refusals and its limits.
import { expect, test } from "bun:test";
import {
  createSqliteChatLinkStore,
  createSqliteInteractionJournal,
} from "../../packages/hub/src/adapters/chat/sqlite-chat-links.ts";
import { createRecoveredViewerWorkStore } from "../../packages/hub/src/adapters/viewer/recovered-work-store.ts";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { FULL_MEMBER } from "../../packages/hub/src/core/chat/__tests__/full-member.ts";
import type {
  SlackActionPayload,
  SlackInteractionEnvelope,
} from "../../packages/hub/src/core/chat/bridge-types.ts";
import { createSlackActionBridge } from "../../packages/hub/src/core/chat/bridge.ts";
import {
  type LiveViewerGrant,
  refuse,
  succeed,
} from "../../packages/hub/src/core/viewer/ports.ts";
import { createWorkRequests } from "../../packages/hub/src/core/viewer/work-requests.ts";
import { initial } from "../design/hub-storage-recovery-fixture.ts";
import { openFixture, send } from "./hub-viewer-fixture.ts";
import { holdNamed } from "./hub-viewer-requests.ts";

const now = 1_800_000_000_000;
const team = "T0123456789";
const stop = {
  kind: "work.stop",
  repoId: "sample/widgets",
  workId: "work-7",
  scope: "drive",
  reason: "stop",
} as const;
const onWork = (kind: "work.retry" | "work.release") => ({
  kind,
  repoId: "sample/widgets",
  workId: "work-7",
  expectedEvidenceRevision: 42,
});
const retry = { ...onWork("work.retry"), attempt: 1 } as const;
const hold = {
  ...onWork("work.retry"),
  kind: "work.hold",
  reason: "hold",
} as const;

async function openBridge() {
  const fx = await openFixture();
  // Each principal's live grant, read again for every press.
  const grants = new Map<string, LiveViewerGrant>();
  const links = createSqliteChatLinkStore(fx.hub());
  for (const name of ["alice", "bob"]) {
    grants.set(name, {
      principalId: name,
      principalKind: "human",
      grantRevision: 1,
      expiresAtMs: now + 60_000,
      scopeDigest: `sha256:${"a".repeat(64)}`,
      repositories: ["sample/widgets"],
      capabilities: ["work.read", "work.operate"],
      fleetScope: "none",
    });
    const linked = await links.upsertLink(
      {
        workspaceId: team,
        enterpriseId: null,
        chatUserId: `U_${name}`,
        forgeLogin: name,
        principalId: name,
        linkedAtMs: now,
      },
      AbortSignal.timeout(5_000),
    );
    expect(linked.ok).toBe(true);
  }
  const journal = createSqliteInteractionJournal(fx.hub());
  /** Runs between the bridge's own grant check and the Hub's decision. */
  let beforeDecision: () => void = () => undefined;
  const bridge = createSlackActionBridge({
    config: {
      instanceId: initial.instanceId,
      appId: "A0123456789",
      teamId: team,
      enterpriseId: null,
      bridgeIdentity: "jig-chat-bridge",
    },
    clock: createScriptedClock({ wallMs: now }),
    linkStore: links,
    membershipVerifier: FULL_MEMBER,
    journal,
    directory: {
      resolveGrant({ principalId }) {
        const grant = grants.get(principalId);
        return grant === undefined
          ? refuse("unauthorized", "No live grant.")
          : succeed(grant);
      },
    },
    workRequests: createWorkRequests(
      createRecoveredViewerWorkStore({
        storage: fx.hub(),
        verifyAccess(access) {
          beforeDecision();
          return grants.get(access.principalId)?.grantRevision ===
            access.grantRevision
            ? succeed(undefined)
            : refuse("grant-stale", "The grant changed.");
        },
        repositoryOf: (workId) =>
          workId === "work-7" ? "sample/widgets" : undefined,
      }),
    ),
  });
  let envelopes = 0;
  async function press(
    name: string,
    interactionId: string,
    action: SlackActionPayload,
  ) {
    envelopes += 1;
    const replies: string[] = [];
    const envelope: SlackInteractionEnvelope = {
      envelopeId: `env-${envelopes}`,
      interactionId,
      appId: "A0123456789",
      teamId: team,
      enterpriseId: null,
      actor: { chatUserId: `U_${name}`, userTeamId: team },
      action,
    };
    const outcome = await bridge.handleInteraction(envelope, {
      ack: () => true,
      replyPrivate: ({ text }) => {
        replies.push(text);
      },
    });
    return {
      code: outcome.ok ? "recorded" : outcome.failure.code,
      reply: replies.join("\n"),
    };
  }
  return {
    fx,
    grants,
    links,
    journal,
    bridge,
    press,
    onDecision(run: () => void) {
      beforeDecision = run;
    },
  };
}

function workRequestLogCount(
  entries: readonly { readonly payload: Uint8Array }[],
): number {
  return entries.filter((entry) => {
    const changes = JSON.parse(new TextDecoder().decode(entry.payload)) as {
      table_name: string;
    }[];
    return changes.some((c) => c.table_name === "control_request");
  }).length;
}

test("presses are decisions of the recovered coordinator, once each, under the person who pressed", async () => {
  const { fx, press } = await openBridge();
  try {
    const together = await Promise.all([
      press("alice", "trigger-1", hold),
      press("alice", "trigger-1", hold),
      press("alice", "trigger-1", hold),
    ]);
    const again = await press("alice", "trigger-1", hold);
    expect(together.map(({ code }) => code)).toEqual([
      "recorded",
      "recorded",
      "recorded",
    ]);
    expect(new Set([...together, again].map(({ reply }) => reply)).size).toBe(
      1,
    );
    expect(workRequestLogCount(fx.entries)).toBe(1);
    expect((await press("bob", "trigger-1", hold)).code).toBe("key-reused");
    expect((await press("bob", "trigger-2", stop)).code).toBe("recorded");
    expect(workRequestLogCount(fx.entries)).toBe(2);

    const pressed = () =>
      fx.db
        .query<{ actor: string; action: string }, []>(
          "SELECT actor,action FROM control_request ORDER BY action",
        )
        .all();
    const keys = () =>
      fx.db
        .query<{ caller: string; retry_key: string }, []>(
          "SELECT caller,retry_key FROM replay WHERE retry_key LIKE 'slack:%' ORDER BY retry_key",
        )
        .all();
    const who = [
      { actor: "alice", action: "hold" },
      { actor: "bob", action: "stop" },
    ];
    const through = [
      { caller: "alice", retry_key: `slack:${team}:trigger-1` },
      { caller: "bob", retry_key: `slack:${team}:trigger-2` },
    ];
    expect(pressed()).toEqual(who);
    expect(keys()).toEqual(through);
    const holdRow = fx.db
      .query<{ request_id: string; arguments: string }, []>(
        "SELECT request_id,arguments FROM control_request WHERE action='hold'",
      )
      .get();
    expect(holdRow).not.toBeNull();
    const expectedAttribution = {
      via: "chat",
      bridgeIdentity: "jig-chat-bridge",
      workspaceId: team,
      enterpriseId: null,
      chatUserId: "U_alice",
      forgeLogin: "alice",
      principalId: "alice",
      interactionId: "trigger-1",
    } as const;
    expect(JSON.parse(holdRow?.arguments ?? "{}").attribution).toEqual(
      expectedAttribution,
    );
    const loggedAttributions = fx.entries.flatMap((entry) => {
      const changes = JSON.parse(new TextDecoder().decode(entry.payload)) as {
        table_name: string;
        after_row: string | null;
      }[];
      return changes.flatMap((change) => {
        if (
          change.table_name !== "control_request" ||
          change.after_row === null
        )
          return [];
        const cells = JSON.parse(change.after_row) as unknown[];
        const args = JSON.parse(String(cells[6] ?? "{}")) as {
          attribution?: unknown;
        };
        return args.attribution === undefined ? [] : [args.attribution];
      });
    });
    expect(loggedAttributions).toContainEqual(expectedAttribution);
    expect(fx.hub().findViewerRequest(holdRow?.request_id ?? "")).toMatchObject(
      {
        ok: true,
        value: { attribution: expectedAttribution },
      },
    );
    await fx.reopen();
    expect(pressed()).toEqual(who);
    expect(keys()).toEqual(through);
    expect(fx.hub().findViewerRequest(holdRow?.request_id ?? "")).toMatchObject(
      {
        ok: true,
        value: { attribution: expectedAttribution },
      },
    );
  } finally {
    fx.close();
  }
});

test("a press gets the refusals of a viewer command and the same limits on its effect", async () => {
  const { fx, press } = await openBridge();
  try {
    const stopped = await press("alice", "stop", stop);
    expect(stopped.reply).toContain("until a person releases it");
    expect(stopped.reply).toContain("already running is ended");
    expect((await press("alice", "hold", hold)).reply).toContain(
      "already running finishes",
    );
    const timed = { ...hold, holdUntilAtMs: now + 60_000 };
    expect((await press("alice", "timed", timed)).reply).toContain(
      "until its end time, or until someone releases it",
    );
    expect(await press("alice", "retry", onWork("work.retry"))).toMatchObject({
      code: "work-stopped",
    });
    expect(
      await press("alice", "stale", {
        ...onWork("work.release"),
        expectedEvidenceRevision: 41,
      }),
    ).toMatchObject({ code: "stale-revision" });
    expect(
      await press("alice", "elsewhere", { ...stop, workId: "work-order" }),
    ).toMatchObject({ code: "not-found" });
    expect(workRequestLogCount(fx.entries)).toBe(3);
    // A press that names no hold lifts none, and its reply lists them.
    const listed = await press("alice", "several", onWork("work.release"));
    expect(listed.code).toBe("work-stopped");
    expect(listed.reply).toContain("3 holds or stops are in force");
    const names = [
      ...listed.reply.matchAll(
        /• (hold:[0-9a-f]{12}) is a (hold|stop) by a person, since 2027-01-15T08:00Z/g,
      ),
    ].map(([, name]) => name as string);
    expect(names).toHaveLength(3);
    expect(listed.reply).toContain(
      "/jig release sample/widgets work-7 42 &lt;name&gt;",
    );
    // A redelivery of the same press lists them again and lifts nothing.
    expect(await press("alice", "several", onWork("work.release"))).toEqual(
      listed,
    );
    const holds = fx.db
      .query<{ holdId: string }, []>(
        "SELECT request_id AS holdId FROM control_request WHERE action IN ('hold','stop')",
      )
      .all();
    for (const { holdId } of holds.slice(1))
      expect(
        (
          await send(fx.handler(), "release", {
            workId: "work-7",
            expectedEvidenceRevision: 42,
            idempotencyKey: holdId,
            holdId: holdNamed(holdId),
          })
        ).status,
      ).toBe(200);
    // Also the last one is lifted by its name alone.
    const last = await press("alice", "last", onWork("work.release"));
    expect(last.reply).toContain("1 hold or stop is in force");
    const [name = ""] = names.filter((one) => last.reply.includes(one));
    const release = { ...onWork("work.release"), holdId: name };
    const released = await press("alice", "free", release);
    expect(released.reply).toContain("may not start at once");
    // Slack delivers the press again after the hold is gone.
    expect(await press("alice", "free", release)).toEqual(released);
    expect(await press("alice", "gone", release)).toMatchObject({
      code: "stale-revision",
    });
    const unnamed = await press("alice", "unnamed", onWork("work.retry"));
    expect(unnamed).toMatchObject({ code: "invalid-request" });
    expect(unnamed.reply).toContain(
      "/jig retry sample/widgets work-7 42 attempt:",
    );
    const retried = await press("alice", "again", retry);
    expect(retried.reply).toContain("may not start at once");
    expect(workRequestLogCount(fx.entries)).toBe(7);
  } finally {
    fx.close();
  }
});

test("a press takes both rights in the repository, and groups never add them up", async () => {
  const { fx, grants, press } = await openBridge();
  try {
    await press("bob", "placed", hold);
    const [placed] = fx.db
      .query<{ id: string }, []>("SELECT request_id AS id FROM control_request")
      .all();
    const release = {
      ...onWork("work.release"),
      holdId: holdNamed(placed?.id ?? ""),
    };
    const grant = grants.get("alice");
    if (grant === undefined) throw new Error("Missing grant.");
    const part = (
      repository: string,
      capabilities: LiveViewerGrant["capabilities"],
    ) => ({
      repositories: [repository],
      capabilities,
      fleetScope: "none" as const,
      visibleHostIds: [],
      expiresAtMs: grant.expiresAtMs,
    });
    const both = ["sample/widgets", "sample/other"];
    const cases: [string, LiveViewerGrant, string][] = [
      ["acts", { ...grant, capabilities: ["work.operate"] }, "outside-scope"],
      [
        "reads elsewhere",
        {
          ...grant,
          repositories: both,
          parts: [
            part("sample/widgets", ["work.operate"]),
            part("sample/other", ["work.read"]),
          ],
        },
        "not-found",
      ],
      [
        "acts elsewhere",
        {
          ...grant,
          repositories: both,
          parts: [
            part("sample/widgets", ["work.read"]),
            part("sample/other", ["work.operate"]),
          ],
        },
        "not-found",
      ],
    ];
    const told: string[] = [];
    const expected: string[] = [];
    for (const [name, changed, code] of cases) {
      grants.set("alice", changed);
      for (const action of [retry, hold, release, stop]) {
        const key = `${name}-${action.kind}`.replace(" ", "-");
        const real = await press("alice", key, action);
        const absent = await press("alice", `${key}-absent`, {
          ...action,
          workId: "work-order",
        });
        told.push(`${key}: ${real.code} ${real.reply === absent.reply}`);
        expected.push(`${key}: ${code} true`);
      }
    }
    expect(told).toEqual(expected);
    expect(workRequestLogCount(fx.entries)).toBe(1);
    // Two groups that give one right each in this repository give both.
    grants.set("alice", {
      ...grant,
      parts: [
        part("sample/widgets", ["work.read"]),
        part("sample/widgets", ["work.operate"]),
      ],
    });
    expect((await press("alice", "joined", stop)).code).toBe("recorded");
  } finally {
    fx.close();
  }
});

test("the repeat of a settled press takes both rights, and says no more than for absent work", async () => {
  const { fx, grants, press } = await openBridge();
  try {
    const grant = grants.get("alice");
    if (grant === undefined) throw new Error("Missing grant.");
    const recorded = await press("alice", "recorded", hold);
    expect(recorded.code).toBe("recorded");
    // Held work is not tried again, which only a reader of the work is told.
    const turnedDown = await press("alice", "turned-down", retry);
    expect(turnedDown.code).toBe("work-stopped");
    const part = (
      repository: string,
      capabilities: LiveViewerGrant["capabilities"],
    ) => ({
      repositories: [repository],
      capabilities,
      fleetScope: "none" as const,
      visibleHostIds: [],
      expiresAtMs: grant.expiresAtMs,
    });
    const cases: [string, LiveViewerGrant, string][] = [
      ["acts", { ...grant, capabilities: ["work.operate"] }, "outside-scope"],
      [
        "reads-elsewhere",
        {
          ...grant,
          repositories: ["sample/widgets", "sample/other"],
          parts: [
            part("sample/widgets", ["work.operate"]),
            part("sample/other", ["work.read"]),
          ],
        },
        "not-found",
      ],
    ];
    for (const [name, changed, code] of cases) {
      grants.set("alice", changed);
      const absent = await press("alice", `${name}-absent`, {
        ...hold,
        workId: "work-order",
      });
      expect(absent.code).toBe(code);
      expect(await press("alice", "recorded", hold)).toEqual(absent);
      expect(await press("alice", "turned-down", retry)).toEqual(absent);
    }
    // The receipt is kept, and comes again with the rights.
    grants.set("alice", grant);
    expect(await press("alice", "recorded", hold)).toEqual(recorded);
    expect(await press("alice", "turned-down", retry)).toEqual(turnedDown);
    expect(workRequestLogCount(fx.entries)).toBe(1);
  } finally {
    fx.close();
  }
});

test("a grant that ends before or during the press records nothing", async () => {
  const { fx, grants, press, onDecision } = await openBridge();
  try {
    const grant = grants.get("alice");
    if (grant === undefined) throw new Error("Missing grant.");
    grants.delete("alice");
    expect((await press("alice", "gone", stop)).code).toBe("unauthorized");
    grants.set("alice", grant);
    onDecision(() => {
      grants.set("alice", { ...grant, grantRevision: 2 });
    });
    expect((await press("alice", "changed", stop)).code).toBe("grant-stale");
    expect(workRequestLogCount(fx.entries)).toBe(0);
  } finally {
    fx.close();
  }
});

test("chat link revocations, erasures, and journal admissions survive backup restore through the recovery log", async () => {
  const { fx, links, press } = await openBridge();
  const { join } = await import("node:path");
  const signal = AbortSignal.timeout(5_000);
  try {
    // Take a backup while alice and bob links are active and before any interaction is admitted.
    const backup = join(fx.dir, "pre-chat-backup.sqlite");
    fx.db.query("VACUUM INTO ?").run(backup);

    // Record a press, revoke alice's link, and erase bob's link AFTER the backup.
    const recorded = await press("alice", "trig-before-restore", hold);
    expect(recorded.code).toBe("recorded");
    const revoked = await links.revokeLink(
      {
        workspaceId: team,
        enterpriseId: null,
        chatUserId: "U_alice",
        revokedAtMs: now + 100,
      },
      signal,
    );
    expect(revoked).toEqual({ ok: true, value: true });
    const erased = await links.eraseLink(
      {
        workspaceId: team,
        enterpriseId: null,
        chatUserId: "U_bob",
      },
      signal,
    );
    expect(erased).toEqual({ ok: true, value: true });

    // Restore the backup taken before the revocation, erasure, and journal admission.
    const restoredHub = await fx.reopen("restore", backup);

    // 1. Restored alice link MUST stay revoked (never re-enabled by an older backup).
    const afterLinks = createSqliteChatLinkStore(restoredHub);
    const aliceFound = await afterLinks.findLink(
      { workspaceId: team, enterpriseId: null, chatUserId: "U_alice" },
      signal,
    );
    expect(aliceFound.ok && aliceFound.value?.revokedAtMs).toBe(now + 100);

    // 2. Restored bob link MUST stay erased (deleted + purge marker replayed).
    const bobFound = await afterLinks.findLink(
      { workspaceId: team, enterpriseId: null, chatUserId: "U_bob" },
      signal,
    );
    expect(bobFound).toEqual({ ok: true, value: undefined });

    // 3. Restored journal MUST keep the admitted/settled interaction so deduplication is preserved.
    const afterJournal = createSqliteInteractionJournal(restoredHub);
    const tampered = await afterJournal.admit(
      {
        workspaceId: team,
        interactionId: "trig-before-restore",
        payloadDigest: "different-digest-after-restore",
        nowMs: now + 200,
      },
      signal,
    );
    expect(tampered).toEqual({
      ok: true,
      value: { kind: "payload-mismatch" },
    });
  } finally {
    fx.close();
  }
});
