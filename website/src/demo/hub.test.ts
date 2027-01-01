import { describe, expect, test } from "bun:test";
import { browser } from "@jig/protocol/bindings/browser";
import {
  type ViewerCalls,
  ViewerProtocol,
} from "../../../packages/app/src/protocol.ts";
import { DemoHub } from "./hub.ts";

const START = Date.UTC(2026, 11, 23, 14, 8);
const signal = new AbortController().signal;

/** The demo's hub behind the dashboard's own client, which checks every
 * reply against the protocol. */
function opened() {
  const clock = { now: START };
  const hub = new DemoHub({ now: () => clock.now, random: () => 0 });
  const protocol = new ViewerProtocol(
    browser,
    async (wire, _headers, abort) => {
      const { status, body } = await hub.handle(String(wire.body), abort);
      return new Response(body, { status });
    },
  );
  let capabilities: readonly string[] = [];
  const read = async <K extends keyof ViewerCalls & string>(
    kind: K,
    payload: unknown,
  ) => {
    const reply = await protocol.read(
      kind as "work.show",
      payload as { workId: string },
      capabilities,
      signal,
    );
    return (
      reply as unknown as {
        payload: Extract<
          ViewerCalls[K]["reply"],
          { payload: unknown }
        >["payload"];
      }
    ).payload as Exclude<ViewerCalls[K]["reply"], { kind: "error" }>["payload"];
  };
  const pass = (seconds: number) => {
    clock.now += seconds * 1000;
    hub.step();
  };
  return {
    hub,
    clock,
    read,
    pass,
    async sign() {
      const hello = await read("viewer.hello", {
        clientKind: "browser",
        protocolVersions: [1],
      });
      capabilities = hello.capabilities;
      return hello;
    },
    snapshot: () =>
      read("viewer.snapshot", { views: ["work", "inbox", "health"] }),
  };
}

type Opened = ReturnType<typeof opened>;

async function signedIn(): Promise<Opened> {
  const demo = opened();
  await demo.sign();
  return demo;
}

const inboxOf = async (demo: Opened, category: string) => {
  const { inbox } = await demo.snapshot();
  const item = inbox.find((entry) => entry.category === category);
  if (!item) throw new Error(`no ${category} in the Inbox`);
  return item;
};

const rowOf = async (demo: Opened, workId: string) =>
  (await demo.read("work.show", { workId })).row;

const keyed = { idempotencyKey: "press-1" };

describe("the demo's hub", () => {
  test("answers every read the dashboard makes", async () => {
    const demo = await signedIn();
    const { rows, inbox } = await demo.snapshot();
    expect(rows.length).toBeGreaterThan(10);
    expect(inbox.map(({ category }) => category).sort()).toEqual([
      "merge-ready",
      "needs-decision",
      "review-ready",
    ]);
    for (const { workId, prNumber } of rows) {
      await demo.read("work.show", { workId });
      await demo.read("work.rounds", { workId });
      await demo.read("work.publication.show", { workId });
      if (prNumber === undefined) continue;
      const { files } = await demo.read("work.diff", { workId });
      expect(files?.length).toBeGreaterThan(0);
      const { items } = await demo.read("merge.show", { workIds: [workId] });
      expect(items).toHaveLength(1);
    }
    for (const days of [7, 14]) {
      await demo.read("health.totals", { days });
      await demo.read("health.deliveries", { days });
    }
    for (const kind of [
      "health.use",
      "health.caching",
      "health.stall",
      "priorities.status",
      "rollout.status",
      "inbox.list",
      "host.capacity",
      "push.config",
      "viewer.token.list",
      "topic.own",
      "topic.list",
      "decision.list",
      "task.list",
    ] as const)
      await demo.read(kind, {});
  });

  test("links to nothing, because no repository of the demo exists", async () => {
    const demo = await signedIn();
    for (let count = 0; count < 60; count += 1) demo.pass(100);
    expect(JSON.stringify(await demo.snapshot())).not.toMatch(/https?:/);
  });

  test("shows an answer from one screen on the other", async () => {
    const demo = await signedIn();
    const { cursor } = await demo.snapshot();
    const card = await inboxOf(demo, "needs-decision");
    const desktop = demo.read("viewer.changes", { cursor, waitMs: 10_000 });
    await demo.read("work.answer", {
      workId: card.workId,
      expectedOccurrenceId: card.occurrenceId,
      questionDigest: card.questionDigest,
      option: "A",
      ...keyed,
    });
    const seen = await desktop;
    expect(seen.inboxRemovals).toContain(card.inboxId);
    const [row] = seen.updates;
    expect(row?.workId).toBe(card.workId);
    expect(row?.state).toBe("queued");
    // The machine is full, so running work ends first and the answer is used.
    for (let count = 0; count < 4; count += 1) demo.pass(3);
    const later = await rowOf(demo, card.workId);
    expect([later.state, later.attempt]).toEqual(["running", 3]);
  });

  test("publishes a result that a person approved", async () => {
    const demo = await signedIn();
    const { workId } = await inboxOf(demo, "review-ready");
    const shown = await demo.read("work.publication.show", { workId });
    expect(shown.canApprove).toBe(true);
    await demo.read("work.publication.decide", {
      workId,
      attempt: shown.attempt,
      digest: shown.preview?.digest,
      expectedOccurrenceId: shown.occurrenceId,
      action: "approve",
      ...keyed,
    });
    demo.pass(3);
    const { linkedPulls } = await rowOf(demo, workId);
    expect(linkedPulls?.map(({ state }) => state)).toEqual(["draft"]);
  });

  test("merges what a person asked to merge, once", async () => {
    const demo = await signedIn();
    const { workId } = await inboxOf(demo, "merge-ready");
    const { items } = await demo.read("merge.show", { workIds: [workId] });
    const [control] = items;
    if (!control) throw new Error("no merge control");
    expect(control.button).toBe("merge");
    const wish = {
      workId,
      prNumber: control.prNumber,
      mode: "merge",
      expectedHeadSha: control.headSha,
      expectedBaseRef: control.baseRef,
      expectedEvidenceRevision: control.evidenceRevision,
      ...keyed,
    };
    const first = await demo.read("merge.wish", wish);
    const second = await demo.read("merge.wish", wish);
    expect(second.requestId).toBe(first.requestId);
    for (let count = 0; count < 3; count += 1) demo.pass(3);
    expect((await rowOf(demo, workId)).reason).toContain("was merged as");
  });

  test("offers no merge while a hold is on, and one after its release", async () => {
    const demo = await signedIn();
    const held = demo.hub.held;
    if (!held) throw new Error("nothing is held");
    const { workId, evidenceRevision } = held;
    const before = await demo.read("merge.show", { workIds: [workId] });
    expect(before.items[0]?.unavailable).toBe("held");
    await demo.read("work.release", {
      workId,
      expectedEvidenceRevision: evidenceRevision,
      ...keyed,
    });
    const after = await demo.read("merge.show", { workIds: [workId] });
    expect(after.items[0]?.button).toBe("merge");
  });

  test("ends an attempt that a person stopped, and starts it on release", async () => {
    const demo = await signedIn();
    const { rows } = await demo.snapshot();
    const running = rows.find(
      ({ state, prNumber }) => state === "running" && !prNumber,
    );
    if (!running) throw new Error("nothing runs");
    const { workId, attempt } = running;
    await demo.read("work.stop", {
      scope: "attempt",
      workId,
      attempt,
      reason: "wrong approach",
      ...keyed,
    });
    expect((await rowOf(demo, workId)).reason).toContain("Asked to stop.");
    demo.pass(3);
    const stopped = await rowOf(demo, workId);
    expect(stopped.state).toBe("stopped");
    await demo.read("work.release", {
      workId,
      expectedEvidenceRevision: stopped.evidenceRevision,
      idempotencyKey: "press-2",
    });
    expect((await rowOf(demo, workId)).state).toBe("waiting");
  });

  test("refuses a press on work that has changed", async () => {
    const demo = await signedIn();
    const { rows } = await demo.snapshot();
    const [row] = rows;
    if (!row) throw new Error("no work");
    const press = demo.read("work.hold", {
      workId: row.workId,
      expectedEvidenceRevision: row.evidenceRevision + 1,
      reason: "wait",
      ...keyed,
    });
    await expect(press).rejects.toThrow("stale-revision");
  });

  test("keeps the visitor's own work and moves the rest until it is done", async () => {
    const demo = await signedIn();
    const states = new Set<string>();
    for (let count = 0; count < 400; count += 1) {
      demo.pass(15);
      const { rows } = await demo.snapshot();
      for (const { state } of rows) states.add(state);
    }
    expect([...states].sort()).toEqual([
      "blocked",
      "merged",
      "queued",
      "ready-to-merge",
      "running",
      "waiting",
    ]);
    const { inbox, rows } = await demo.snapshot();
    expect(inbox).toHaveLength(3);
    const ready = rows.find(({ state }) => state === "ready-to-merge");
    // A proof older than ten minutes no longer counts as ready.
    expect(ready?.readinessExpiresAtMs).toBeGreaterThan(demo.clock.now);
  });

  test("leaves alone what a visitor has open", async () => {
    const demo = await signedIn();
    const { rows } = await demo.snapshot();
    const running = rows.find(({ state }) => state === "running");
    if (!running) throw new Error("nothing runs");
    demo.hub.watch({
      busy: () => false,
      active: () => false,
      reading: () => running.workId,
    });
    for (let count = 0; count < 100; count += 1) demo.pass(15);
    expect((await rowOf(demo, running.workId)).evidenceRevision).toBe(
      running.evidenceRevision,
    );
  });

  test("starts over with the same team", async () => {
    const demo = await signedIn();
    const { cursor } = await demo.snapshot();
    for (let count = 0; count < 10; count += 1) demo.pass(15);
    demo.hub.reset();
    const old = demo.read("viewer.changes", { cursor });
    await expect(old).rejects.toThrow("cursor-expired");
    const { rows } = await demo.snapshot();
    expect(rows).toHaveLength(16);
  });
});
