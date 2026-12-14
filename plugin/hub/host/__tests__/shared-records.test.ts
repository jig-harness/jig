import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failed, ok } from "../../../shared/outcome.ts";
import {
  hubHolder,
  type PullLaunchDraft,
} from "../../../shared/records/shared.ts";
import { openSharedRecords } from "../../../shared/records/shared-factory.ts";
import { hubClaims } from "../claim-session.ts";
import { heldLeases } from "../leases.ts";
import { type RecordJudge, renewHeld, replayed } from "../renew.ts";
import { currentMs } from "../../../shared/time.ts";
import { hubFronted } from "../shared-records.ts";
import { fakeForge, fakeHub, notes } from "./fake-claims.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hub-fronted-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const target = { repo: "acme/web", pr: 7 };
const FINGERPRINT = "f".repeat(64);
const writer = { host: "sha256:0000000000000000", pid: 1 };
const draft: PullLaunchDraft = {
  stage: "drive",
  pr: 7,
  run: "tick",
  action: "rearm",
  record: "20261214T000000Z-aaaaaaaa",
  host: "sha256:aaaaaaaaaaaaaaaa",
  owner: true,
  writer,
};

/** Every launch record ended, or every one still running, as the tick read them. */
const ended: RecordJudge = { state: () => "ended", graceMs: 0, now: 0 };
const running: RecordJudge = { state: () => "running", graceMs: 0, now: 0 };

const budget = () => {
  let spent = 0;
  return {
    left: () => 10_000 - spent,
    spend: (n: number) => {
      spent += n;
    },
  };
};

function fronted() {
  const hub = fakeHub();
  const forge = fakeForge();
  const trace: string[] = [];
  hub.trace = trace;
  forge.trace = trace;
  const noted = notes();
  const claims = hubClaims(hub.send, budget());
  const records = hubFronted(forge.records, {
    hub: claims,
    root,
    fingerprint: FINGERPRINT,
    record: noted.record,
  });
  return { hub, forge, records, ops: noted.ops, claims, trace };
}

describe("shared records with the hub in front of the forge", () => {
  test("a launch asks the hub before it writes the forge claim, and keeps the lease", async () => {
    const { hub, forge, records, ops, trace } = fronted();
    const answer = await records.claim(target, draft);
    expect(answer).toEqual(ok({ kind: "holds", id: 101, attempt: 1 }));
    expect(hub.calls).toEqual(["claim acme/web drive 7"]);
    expect(forge.calls).toEqual(["claim drive"]);
    // One trace over both: the hub answers before the forge is written.
    expect(trace).toEqual(["hub:claim acme/web drive 7", "forge:claim drive"]);
    expect(heldLeases(root)).toEqual([
      {
        repository: "acme/web",
        stage: "drive",
        pr: 7,
        attempt: 1,
        record: draft.record,
        own: 101,
        at: expect.any(Number),
        hub: FINGERPRINT,
      },
    ]);
    expect(ops).toEqual([
      { op: "claim", target: "PR #7", ok: true, via: "hub" },
    ]);
    expect(records.medium).toBe("hub");
  });

  test("a drive asks the hub for the attempt its forge claim will take, so a replay can be backed", async () => {
    const { hub, forge, records } = fronted();
    forge.listed = [
      {
        id: 90,
        stage: "drive",
        login: "bot",
        createdAt: "",
        trusted: true,
        says: ok({
          pr: 7,
          attempt: 4,
          at: "",
          run: "tick",
          action: "rearm",
          record: null,
          host: "other-host",
          owner: true,
          facts: null,
          change: null,
          conflictStop: false,
          end: null,
          legacy: false,
        }),
      },
    ];
    await records.claim(target, draft);
    expect(forge.lists).toBe(1);
    expect(hub.rows.get("acme/web drive 7")?.attempt).toBe(5);
    expect(heldLeases(root)[0]?.attempt).toBe(5);
  });

  test("a launch replayed under a grant this host still holds goes on under it, with no new grant", async () => {
    const { hub, forge, records } = fronted();
    await records.claim(target, draft);
    // The hub refuses a second grant on a live claim, its own host's too.
    const replay = await records.claim(target, { ...draft, replay: true });
    expect(replay).toEqual(ok({ kind: "holds", id: 101, attempt: 1 }));
    // The kept lease is no proof: the hub re-checks it before the replay.
    expect(hub.calls).toEqual([
      "claim acme/web drive 7",
      "check acme/web drive 7",
    ]);
    expect(forge.calls).toEqual(["claim drive", "claim drive"]);
    expect(heldLeases(root)).toHaveLength(1);
  });

  test("another launch on a target this host holds a grant for leaves the grant while the forge holds the earlier launch", async () => {
    const { hub, forge, records } = fronted();
    await records.claim(target, draft);
    forge.answer = ok({
      kind: "held",
      by: {
        id: 101,
        stage: "drive",
        login: "bot",
        createdAt: "",
        trusted: true,
        says: failed("unreadable", "x"),
      },
    });
    const other = {
      ...draft,
      action: "takeover" as const,
      record: "20261214T000001Z-cccccccc",
    };
    const answer = await records.claim(target, other);
    expect(answer.ok && answer.value.kind).toBe("held");
    expect(hub.calls).toEqual(["claim acme/web drive 7"]);
    expect(heldLeases(root)).toMatchObject([
      { record: draft.record, attempt: 1 },
    ]);
  });

  test("another launch the forge awards takes the grant again at the forge's attempt", async () => {
    const { hub, forge, records } = fronted();
    await records.claim(target, draft);
    forge.answer = ok({ kind: "holds", id: 102, attempt: 3 });
    const other = {
      ...draft,
      action: "takeover" as const,
      record: "20261214T000001Z-cccccccc",
    };
    await records.claim(target, other);
    expect(hub.calls).toEqual([
      "claim acme/web drive 7",
      "end acme/web drive 7",
      "claim acme/web drive 7",
    ]);
    expect(heldLeases(root)).toMatchObject([
      { record: other.record, attempt: 3, own: 102 },
    ]);
  });

  test("a hub-held answer names the hub's holder, never a comment", async () => {
    const { hub, records } = fronted();
    hub.rows.set("acme/web drive 7", {
      host: "other-host",
      attempt: 2,
      ended: false,
    });
    const answer = await records.claim(target, draft);
    expect(answer.ok && answer.value.kind === "held").toBe(true);
    if (answer.ok && answer.value.kind === "held")
      expect(hubHolder(answer.value.by)).toBe("other-host");
  });

  test("another host's grant stops the launch at once: nothing is written to the forge", async () => {
    const { hub, forge, records } = fronted();
    hub.rows.set("acme/web drive 7", {
      host: "other-host",
      attempt: 2,
      ended: false,
    });
    const answer = await records.claim(target, draft);
    expect(answer.ok && answer.value.kind).toBe("held");
    if (answer.ok && answer.value.kind === "held")
      expect(answer.value.by.says.ok && answer.value.by.says.value.host).toBe(
        "other-host",
      );
    expect(forge.calls).toEqual([]);
    expect(heldLeases(root)).toEqual([]);
  });

  test("the forge wins over the hub's grant: a claim the forge awards elsewhere ends the grant", async () => {
    const { hub, forge, records } = fronted();
    forge.answer = ok({
      kind: "earlier",
      id: 102,
      by: {
        id: 99,
        stage: "drive",
        login: "other",
        createdAt: "",
        trusted: true,
        says: failed("unreadable", "x"),
      },
    });
    const answer = await records.claim(target, draft);
    expect(answer.ok && answer.value.kind).toBe("earlier");
    expect(hub.calls).toEqual([
      "claim acme/web drive 7",
      "end acme/web drive 7",
    ]);
    expect(hub.rows.get("acme/web drive 7")?.ended).toBe(true);
    expect(heldLeases(root)).toEqual([]);
  });

  test("a forge claim that could not be made ends the grant too", async () => {
    const { hub, forge, records } = fronted();
    forge.answer = failed("not-posted", "the forge refused the post");
    const answer = await records.claim(target, draft);
    expect(answer.ok).toBe(false);
    expect(hub.calls.at(-1)).toBe("end acme/web drive 7");
  });

  test("a slot-cap refusal posts nothing and says why", async () => {
    const { hub, forge, records } = fronted();
    hub.mode = "slots-full";
    const answer = await records.claim(target, draft);
    expect(answer.ok).toBe(false);
    if (!answer.ok) {
      expect(answer.failure.code).toBe("not-posted");
      expect(answer.failure.reason).toContain("slots-full");
    }
    expect(forge.calls).toEqual([]);
  });

  test("a hub that does not answer falls back to the forge claim, keeping the reservation for the next hello", async () => {
    const { hub, forge, records, ops } = fronted();
    hub.mode = "down";
    expect(await records.claim(target, draft)).toEqual(
      ok({ kind: "holds", id: 101, attempt: 1 }),
    );
    expect(
      await records.claim({ repo: "acme/web", pr: 8 }, { ...draft, pr: 8 }),
    ).toEqual(ok({ kind: "holds", id: 101, attempt: 1 }));
    expect(hub.calls).toHaveLength(1);
    expect(forge.calls).toEqual(["claim drive", "claim drive"]);
    expect(ops.map((op) => op.via)).toEqual(["fallback", "fallback"]);
    // The grant the hub may have committed with no answer is kept, so the
    // next `hello` replays it; the forge's claim is the fence meanwhile.
    expect(heldLeases(root)).toMatchObject([
      { pr: 7, attempt: 1, record: draft.record, own: null },
    ]);
  });

  test("a check asks the forge and, where it fronts the claim, the hub", async () => {
    const { hub, forge, records, ops } = fronted();
    await records.claim(target, draft);
    const seen = await records.check(target, "drive", 101);
    expect(seen.ok && seen.value.verdict).toBe("holds");
    expect(forge.calls.at(-1)).toBe("check drive 101");
    expect(hub.calls.at(-1)).toBe("check acme/web drive 7");
    expect(ops.at(-1)).toEqual({
      op: "check",
      target: "PR #7",
      ok: true,
      via: "hub",
    });
  });

  test("an end writes the forge's end, then ends the grant and forgets the lease", async () => {
    const { hub, forge, records, trace } = fronted();
    await records.claim(target, draft);
    trace.length = 0;
    await records.end(target, "drive", 101, {
      state: "ended",
      at: "2026-12-14T00:00:00.000Z",
      exit: 0,
      outcome: null,
    });
    expect(forge.calls.at(-1)).toBe("end drive 101");
    expect(hub.calls.at(-1)).toBe("end acme/web drive 7");
    // The forge's end lands first; only then is the grant ended.
    expect(trace).toEqual(["forge:end drive 101", "hub:end acme/web drive 7"]);
    expect(heldLeases(root)).toEqual([]);
  });

  test("a release withdraws the forge claim and ends the grant", async () => {
    const { hub, records, trace } = fronted();
    await records.claim(target, draft);
    trace.length = 0;
    await records.release(target, 101);
    expect(hub.calls.at(-1)).toBe("end acme/web drive 7");
    expect(trace).toEqual(["forge:release 101", "hub:end acme/web drive 7"]);
    expect(heldLeases(root)).toEqual([]);
  });

  test("a process without a session uses the forge alone and leaves its leases for the tick", async () => {
    const first = fronted();
    await first.records.claim(target, draft);
    const forge = fakeForge();
    const opened = openSharedRecords("hub", { login: "bot" });
    expect(opened.ok && opened.value.medium).toBe("hub");
    const alone = hubFronted(forge.records, {
      hub: null,
      root,
      fingerprint: FINGERPRINT,
    });
    await alone.end(target, "drive", 101, {
      state: "died",
      at: "2026-12-14T00:00:00.000Z",
      reason: "gone",
    });
    expect(forge.calls).toEqual(["end drive 101"]);
    expect(heldLeases(root)).toHaveLength(1);
    // The tick ends the grant of a launch that has ended.
    const summary = await renewHeld(first.claims, root, ended);
    expect(summary).toEqual({ renewed: 0, lost: 0, ended: 1, unsettled: 0 });
    expect(heldLeases(root)).toEqual([]);
  });

  test("a repository the hub does not serve claims on the forge alone, with no hub call", async () => {
    const hub = fakeHub();
    const forge = fakeForge();
    const records = hubFronted(forge.records, {
      hub: hubClaims(hub.send, budget()),
      root,
      fingerprint: FINGERPRINT,
      serves: () => false,
    });
    await records.claim(target, draft);
    expect(hub.calls).toEqual([]);
    expect(forge.calls).toEqual(["claim drive"]);
  });
});

describe("pickup work keys", () => {
  const item = { repo: "acme/web", item: "ENG-42" };
  const pickup = {
    stage: "pickup",
    item: "ENG-42",
    run: "tick",
    action: "pickup",
    record: "20261214T000000Z-bbbbbbbb",
    host: "sha256:aaaaaaaaaaaaaaaa",
    owner: true,
    writer,
  } as const;

  test("two hosts arbitrate one item's pickup through the hub; the forge writes nothing", async () => {
    const hub = fakeHub("host-a");
    const first = hubFronted(fakeForge().records, {
      hub: hubClaims(hub.send, budget()),
      root,
      fingerprint: FINGERPRINT,
    });
    expect(await first.claim(item, pickup)).toEqual(
      ok({ kind: "holds", id: 0, attempt: 1 }),
    );
    expect(heldLeases(root)[0]).toMatchObject({
      stage: "pickup",
      item: "ENG-42",
      own: null,
    });
    // The second host asks the same hub and hears held by the first.
    const other = fakeHub("host-b");
    other.rows.set("acme/web pickup ENG-42", {
      host: "host-a",
      attempt: 1,
      ended: false,
    });
    const otherRoot = mkdtempSync(join(tmpdir(), "hub-fronted-b-"));
    try {
      const second = hubFronted(fakeForge().records, {
        hub: hubClaims(other.send, budget()),
        root: otherRoot,
        fingerprint: FINGERPRINT,
      });
      const answer = await second.claim(item, pickup);
      expect(answer.ok && answer.value.kind).toBe("held");
      expect(heldLeases(otherRoot)).toEqual([]);
    } finally {
      rmSync(otherRoot, { recursive: true, force: true });
    }
  });
});

describe("renewal and replay", () => {
  test("one batched renewal keeps every live lease; a lease the hub lost is forgotten", async () => {
    const { hub, records, claims } = fronted();
    await records.claim(target, draft);
    await records.claim({ repo: "acme/web", pr: 8 }, { ...draft, pr: 8 });
    hub.rows.set("acme/web drive 8", {
      host: "other-host",
      attempt: 5,
      ended: false,
    });
    const summary = await renewHeld(claims, root, running);
    expect(summary).toEqual({ renewed: 1, lost: 1, ended: 0, unsettled: 0 });
    expect(hub.calls.filter((c) => c.startsWith("renew"))).toEqual(["renew 2"]);
    expect(heldLeases(root).map((lease) => lease.pr)).toEqual([7]);
  });

  test("a lease whose record the tick did not read is kept within the grace, then ended", async () => {
    const { hub, records, claims } = fronted();
    await records.claim(target, draft);
    const unread = (now: number): RecordJudge => ({
      state: () => "unknown",
      graceMs: 60_000,
      now,
    });
    const kept = await renewHeld(claims, root, unread(currentMs()));
    expect(kept).toMatchObject({ renewed: 1, ended: 0 });
    const late = await renewHeld(claims, root, unread(currentMs() + 120_000));
    expect(late).toMatchObject({ renewed: 0, ended: 1 });
    expect(hub.calls.at(-1)).toBe("end acme/web drive 7");
    expect(heldLeases(root)).toEqual([]);
  });

  test("a renewal the hub answers with a failure of its own counts unsettled and keeps the lease", async () => {
    const hub = fakeHub();
    const claims = hubClaims(
      async (call, body, timeoutMs) =>
        call === "renew"
          ? { ok: true, body: { leases: [{ outcome: "busy" }] } }
          : hub.send(call, body, timeoutMs),
      budget(),
    );
    const records = hubFronted(fakeForge().records, {
      hub: claims,
      root,
      fingerprint: FINGERPRINT,
    });
    await records.claim(target, draft);
    const summary = await renewHeld(claims, root, running);
    expect(summary).toEqual({ renewed: 0, lost: 0, ended: 0, unsettled: 1 });
    expect(heldLeases(root)).toHaveLength(1);
  });

  test("a host with no lease makes no call", async () => {
    const hub = fakeHub();
    const summary = await renewHeld(hubClaims(hub.send, budget()), root);
    expect(summary).toEqual({ renewed: 0, lost: 0, ended: 0, unsettled: 0 });
    expect(hub.calls).toEqual([]);
  });

  test("a renewal the hub does not answer keeps the leases for the next cycle", async () => {
    const { hub, records, claims } = fronted();
    await records.claim(target, draft);
    hub.mode = "down";
    const summary = await renewHeld(claims, root);
    expect(summary.unreachable).toBe("no answer");
    expect(heldLeases(root)).toHaveLength(1);
  });

  test("the replay names the leases of launches that still run", async () => {
    const { records } = fronted();
    await records.claim(target, draft);
    await records.claim(
      { repo: "acme/web", pr: 8 },
      { ...draft, pr: 8, record: "20261214T000000Z-cccccccc" },
    );
    const judge: RecordJudge = {
      state: (record) => (record === draft.record ? "running" : "ended"),
      graceMs: 60_000,
      now: currentMs(),
    };
    expect(replayed(root, judge).claims).toEqual([
      { repository: "acme/web", stage: "drive", pr: 7, attempt: 1 },
    ]);
  });
});
