import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { expectSpawnKilled } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { createRecoveredViewerWorkStore } from "../../packages/hub/src/adapters/viewer/recovered-work-store.ts";
import {
  refuse,
  succeed,
  type ViewerAccess,
} from "../../packages/hub/src/core/viewer/ports.ts";
import { createWorkRequests } from "../../packages/hub/src/core/viewer/work-requests.ts";
import type {
  RecoveredHubStorage,
  ViewerWorkRows,
} from "../../packages/hub/src/storage/index.ts";
import { assignment, branch } from "../design/hub-storage-fixture.ts";
import {
  hold as adminHold,
  CONFIRMED_APPEND_WAIT_MS,
  initial,
  offerToRunner,
  reserveLaunch,
} from "../design/hub-storage-recovery-fixture.ts";
import { openFixture, send } from "./hub-viewer-fixture.ts";
import { holdNamed } from "./hub-viewer-requests.ts";

type Fixture = Awaited<ReturnType<typeof openFixture>>;

const retry = {
  workId: "work-7",
  expectedEvidenceRevision: 42,
  attempt: 1,
  idempotencyKey: "retry-1",
};
const stop = {
  scope: "drive",
  workId: "work-7",
  reason: "stop",
  idempotencyKey: "stop-1",
};

const control = (fx: Fixture) =>
  fx.db
    .query<{ action: string; target: string; disposition: string | null }, []>(
      "SELECT action,target,disposition FROM control_request ORDER BY action,target",
    )
    .all();
const order = (fx: Fixture, workId: string) =>
  fx.db
    .query<
      { evaluation: number; remaining: number; next_due: number | null },
      [string]
    >("SELECT evaluation,remaining,next_due FROM work_order WHERE work_id=?")
    .get(workId);

function person(kind: "human" | "service" = "human"): ViewerAccess {
  return {
    instanceId: initial.instanceId,
    principalId: kind === "human" ? "viewer-human" : "viewer-service",
    principalKind: kind,
    audience: "cli",
    grantRevision: 7,
    grantExpiresAtMs: 2_000_000_000_000,
    scopeDigest: `sha256:${"a".repeat(64)}`,
    repositories: ["sample/widgets"],
    capabilities: ["work.read", "work.operate"],
    fleetScope: "none",
    teamIds: [],
    visibleHostIds: [],
  };
}

function workRequests(hub: RecoveredHubStorage) {
  return createWorkRequests(
    createRecoveredViewerWorkStore({
      storage: hub,
      verifyAccess: () => ({ ok: true, value: undefined }),
      repositoryOf: (workId) =>
        workId === "work-7" || workId === "work-order"
          ? "sample/widgets"
          : undefined,
    }),
  );
}

/** A second offer of the work offerToRunner prepared, at its current evaluation. */
async function reoffer(fx: Fixture, offerId: string) {
  const first = fx.db
    .query<{ payload: string }, []>(
      "SELECT payload FROM offer WHERE offer_id='offer'",
    )
    .get();
  const inputs = JSON.parse(first?.payload ?? "{}").inputs;
  const evaluation = order(fx, "work-order")?.evaluation ?? 0;
  const result = await fx.hub().recordWorkOffer({
    hostId: "runner",
    boot: "boot",
    grantRevision: 1,
    workId: "work-order",
    offerId,
    target: "target",
    evidenceRevision: 1,
    evaluation,
    remaining: 1,
    expiresAtMs: 500,
    targets: [branch, assignment],
    inputs,
  });
  return { result, evaluation };
}

test("records retry, hold, release and stop on a coordinator-opened database and shows each", async () => {
  const fx = await openFixture();
  try {
    const fetch = fx.handler();
    const requests = [
      ["retry", retry, "work.retry"],
      [
        "hold",
        {
          workId: "work-7",
          expectedEvidenceRevision: 42,
          idempotencyKey: "hold-1",
          reason: "hold",
        },
        "work.hold",
      ],
      [
        "release",
        {
          workId: "work-7",
          expectedEvidenceRevision: 42,
          idempotencyKey: "release-1",
        },
        "work.release",
      ],
      ["stop", stop, "work.stop"],
    ] as const;
    const receipts = [];
    for (const [route, payload, verb] of requests) {
      const recorded = await send(
        fetch,
        route,
        route === "release"
          ? { ...payload, holdId: holdNamed(receipts[1]?.requestId ?? "") }
          : payload,
      );
      expect(recorded.status).toBe(200);
      expect(recorded.body.payload).toMatchObject({
        state: "recorded",
        requestRevision: 1,
      });
      receipts.push({ verb, requestId: recorded.body.payload.requestId });
    }
    for (const { verb, requestId } of receipts) {
      const shown = await send(fetch, "show", { requestId });
      expect(shown.status).toBe(200);
      expect(shown.body.payload).toMatchObject({
        requestId,
        verb,
        targetId: "work-7",
      });
    }
    // The hold was released and the stop was not: only the stop still blocks.
    expect(control(fx)).toEqual([
      { action: "hold", target: "work-7", disposition: "superseded" },
      { action: "release", target: "work-7", disposition: null },
      { action: "retry", target: "work-7", disposition: null },
      { action: "stop", target: "work-7", disposition: null },
    ]);
    const hold = await send(fetch, "show", {
      requestId: receipts[1]?.requestId,
    });
    expect(hold.body.payload).toMatchObject({
      state: "superseded",
      requestRevision: 2,
    });
    expect(order(fx, "work-7")).toMatchObject({ remaining: 1, evaluation: 5 });
    expect(fx.entries).toHaveLength(4);
  } finally {
    fx.close();
  }
});

test("a hold or stop refuses the earlier offer and a release lets the work be offered and claimed", async () => {
  const fx = await openFixture({ hubNow: () => 220 });
  try {
    const fetch = fx.handler();
    const claim = await offerToRunner(fx.hub());
    const held = await send(fetch, "hold", {
      workId: "work-order",
      expectedEvidenceRevision: 1,
      idempotencyKey: "hold-1",
      reason: "hold",
    });
    expect(held.status).toBe(200);
    expect(
      fx.db.query("SELECT status FROM offer WHERE offer_id='offer'").get(),
    ).toEqual({ status: "invalidated" });
    expect(await fx.hub().claimWork(claim)).toMatchObject({
      ok: false,
      code: "work-unavailable",
    });
    expect((await reoffer(fx, "offer-while-held")).result).toMatchObject({
      ok: false,
      code: "work-unavailable",
    });
    const released = await send(fetch, "release", {
      workId: "work-order",
      expectedEvidenceRevision: 1,
      idempotencyKey: "release-1",
      holdId: holdNamed(held.body.payload.requestId),
    });
    expect(released.status).toBe(200);
    const second = await reoffer(fx, "offer-2");
    expect(second.result).toMatchObject({ ok: true, changed: true });
    expect(
      await fx.hub().claimWork({
        ...claim,
        id: "wire-2",
        idempotencyKey: "claim-2",
        offerId: "offer-2",
        leaseId: "lease-2",
        evaluationGeneration: second.evaluation,
      }),
    ).toMatchObject({ ok: true, changed: true });
  } finally {
    fx.close();
  }
});

test("only a person releases a stop and a release clears no wider control", async () => {
  const fx = await openFixture({ hubNow: () => 220 });
  try {
    const fetch = fx.handler();
    const claim = await offerToRunner(fx.hub());
    const stopped = await send(fetch, "stop", {
      ...stop,
      workId: "work-order",
    });
    expect(stopped.status).toBe(200);
    expect(await fx.hub().claimWork(claim)).toMatchObject({
      ok: false,
      code: "work-unavailable",
    });
    const release = {
      kind: "work.release",
      v: 1,
      id: "wire",
      payload: {
        workId: "work-order",
        expectedEvidenceRevision: 1,
        idempotencyKey: "release-service",
        holdId: holdNamed(stopped.body.payload.requestId),
      },
    } as const;
    // Through the feed-facing request logic.
    expect(
      await workRequests(fx.hub()).record(
        person("service"),
        release,
        new AbortController().signal,
      ),
    ).toMatchObject({ ok: false, code: "outside-scope" });
    // And in the storage decision itself.
    const before = fx.entries.length;
    const decided = await fx
      .hub()
      .decideViewerWork("direct", (rows: ViewerWorkRows) => ({
        value: rows.record({
          action: "release",
          principalId: "viewer-service",
          principalKind: "service",
          key: "direct",
          payloadDigest: "digest",
          requestId: "direct-request",
          requestRevision: 1,
          workId: "work-order",
          repoId: "sample/widgets",
          attempt: null,
          arguments: {},
          reason: null,
          outcome: {},
        }),
        keep: true,
      }));
    expect(decided).toEqual({
      ok: true,
      value: { ok: false, code: "person-required" },
    });
    expect(fx.entries).toHaveLength(before);
    expect(control(fx)).toEqual([
      { action: "stop", target: "work-order", disposition: null },
    ]);
    // A stop aimed at the work's whole target stays in force after a release.
    expect(
      await fx.hub().recordWorkControl({
        requestId: "target-wide",
        target: "target",
        action: "stop",
        actor: "administrator",
        revision: 1,
      }),
    ).toEqual({ ok: true, changed: true });
    const released = await send(fetch, "release", release.payload);
    expect(released.status).toBe(200);
    expect(control(fx)).toContainEqual({
      action: "stop",
      target: "work-order",
      disposition: "superseded",
    });
    expect(control(fx)).toContainEqual({
      action: "stop",
      target: "target",
      disposition: null,
    });
    expect((await reoffer(fx, "offer-after-release")).result).toMatchObject({
      ok: false,
      code: "work-unavailable",
    });
    const retried = await send(fetch, "retry", {
      workId: "work-order",
      expectedEvidenceRevision: 1,
      idempotencyKey: "retry-blocked",
    });
    expect(retried.status).toBe(409);
    expect(retried.body.payload.code).toBe("work-stopped");
  } finally {
    fx.close();
  }
});

test("the same key and content return the first receipt after the evidence moved", async () => {
  const fx = await openFixture();
  try {
    const fetch = fx.handler();
    const first = await send(fetch, "retry", retry);
    expect(first.status).toBe(200);
    fx.db.run("UPDATE work_order SET evidence_rev=43 WHERE work_id='work-7'");
    const repeated = await send(fetch, "retry", retry);
    expect(repeated.status).toBe(200);
    expect(repeated.body.payload).toMatchObject({
      requestId: first.body.payload.requestId,
      recordedAtMs: first.body.payload.recordedAtMs,
    });
    const reused = await send(fetch, "retry", {
      ...retry,
      expectedEvidenceRevision: 43,
    });
    expect(reused.status).toBe(409);
    expect(reused.body.payload.code).toBe("key-reused");
    const fresh = await send(fetch, "retry", {
      ...retry,
      idempotencyKey: "retry-2",
    });
    expect(fresh.status).toBe(409);
    expect(fresh.body.payload.code).toBe("stale-revision");
    expect(fx.entries).toHaveLength(1);
    expect(order(fx, "work-7")?.remaining).toBe(1);
  } finally {
    fx.close();
  }
});

test("a request confirmed in the log before a kill is replayed once at the next start", async () => {
  const fx = await openFixture({ hubNow: () => 220 });
  try {
    const fence = await fx.anchor.readCoordinator(initial.instanceId);
    if (!fence.ok) throw new Error(fence.code);
    fx.hub()[Symbol.dispose]();
    const moduleUrl = (relative: string) =>
      new URL(relative, import.meta.url).href;
    const script = `
      import { recoverHubStorage } from ${JSON.stringify(moduleUrl("../../packages/hub/src/storage/index.ts"))};
      import { openLocalRecoveryAnchor } from ${JSON.stringify(moduleUrl("../packages/recovery-log/local-anchor.ts"))};
      import { createRecoveredViewerWorkStore } from ${JSON.stringify(moduleUrl("../../packages/hub/src/adapters/viewer/recovered-work-store.ts"))};
      import { createWorkRequests } from ${JSON.stringify(moduleUrl("../../packages/hub/src/core/viewer/work-requests.ts"))};
      const { config, path, expectedFence, access, request } = await Bun.stdin.json();
      using anchor = openLocalRecoveryAnchor(path);
      process.on("message", () => {});
      const log = { ...anchor, async append(input) {
        const confirmed = await anchor.append(input);
        if (!confirmed.ok) throw new Error(confirmed.code);
        process.send({ opId: input.opId, sequence: confirmed.value.seq });
        return new Promise(() => {});
      } };
      const opened = await recoverHubStorage(config, { log, coordinator: anchor, expectedFence, reason: "reconcile", now: () => 220 });
      if (!opened.ok) throw new Error(opened.code);
      const store = createRecoveredViewerWorkStore({
        storage: opened.value,
        verifyAccess: () => ({ ok: true, value: undefined }),
        repositoryOf: () => "sample/widgets",
      });
      await createWorkRequests(store).record(access, request, new AbortController().signal);
    `;
    const ready = Promise.withResolvers<{ opId: string; sequence: number }>();
    const child = Bun.spawn({
      cmd: [process.execPath, "--no-env-file", "-e", script],
      cwd: fx.dir,
      stdout: "pipe",
      stderr: "pipe",
      stdin: new Blob([
        JSON.stringify({
          config: fx.config,
          path: join(fx.dir, "anchor.sqlite"),
          expectedFence: fence.value,
          access: person(),
          request: { kind: "work.retry", v: 1, id: "wire", payload: retry },
        }),
      ]),
      ipc(message: { opId: string; sequence: number }) {
        ready.resolve(message);
      },
    });
    const output = Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const deadline = setTimeout(
      () => ready.reject(new Error("Writer did not reach confirmed append")),
      CONFIRMED_APPEND_WAIT_MS,
    );
    try {
      await Promise.race([
        ready.promise,
        child.exited.then(async (status) => {
          const [stdout, stderr] = await output;
          throw new Error(
            `Writer exited ${status} before confirmed append\n${stdout}\n${stderr}`,
          );
        }),
      ]);
      expect(order(fx, "work-7")?.remaining).toBe(0);
    } finally {
      clearTimeout(deadline);
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await child.exited;
    }
    const [stdout, stderr] = await output;
    expectSpawnKilled(
      {
        exitCode: child.signalCode === "SIGKILL" ? null : child.exitCode,
        stdout,
        stderr,
      },
      "uncommitted viewer request writer",
    );
    expect(control(fx)).toEqual([]);
    const hub = await fx.reopen();
    const sequence = hub.partitionHead("work")?.sequence;
    expect(control(fx)).toEqual([
      { action: "retry", target: "work-7", disposition: null },
    ]);
    expect(order(fx, "work-7")?.remaining).toBe(1);
    const stored = fx.db
      .query<{ request_id: string }, []>(
        "SELECT request_id FROM control_request",
      )
      .get();
    const repeated = await workRequests(hub).record(
      person(),
      { kind: "work.retry", v: 1, id: "again", payload: retry },
      new AbortController().signal,
    );
    expect(repeated).toMatchObject({
      ok: true,
      value: { requestId: stored?.request_id, state: "recorded" },
    });
    expect(hub.partitionHead("work")?.sequence).toBe(sequence);
    expect(order(fx, "work-7")?.remaining).toBe(1);
  } finally {
    fx.close();
  }
}, 20_000);

test("a restore from a backup before a retry and a human stop brings both back once", async () => {
  const fx = await openFixture({ hubNow: () => 220 });
  try {
    const backup = join(fx.dir, "backup.sqlite");
    fx.db.query("VACUUM INTO ?").run(backup);
    const fetch = fx.handler();
    const retried = await send(fetch, "retry", retry);
    const stopped = await send(fetch, "stop", stop);
    expect([retried.status, stopped.status]).toEqual([200, 200]);
    const ids = [retried, stopped].map((sent) => sent.body.payload.requestId);
    const shown = await Promise.all(
      ids.map((requestId) => send(fetch, "show", { requestId })),
    );
    await fx.reopen("restore", backup);
    using restored = new Database(backup, { readonly: true });
    expect(
      restored
        .query("SELECT action,disposition FROM control_request ORDER BY action")
        .all(),
    ).toEqual([
      { action: "retry", disposition: null },
      { action: "stop", disposition: null },
    ]);
    expect(
      restored
        .query("SELECT remaining FROM work_order WHERE work_id='work-7'")
        .get(),
    ).toEqual({ remaining: 1 });
    const after = fx.handler();
    const appended = fx.entries.length;
    const answer = (sent: Awaited<ReturnType<typeof send>>) => [
      sent.status,
      sent.body.payload,
    ];
    expect(answer(await send(after, "retry", retry))).toEqual(answer(retried));
    expect(answer(await send(after, "stop", stop))).toEqual(answer(stopped));
    for (const [index, requestId] of ids.entries())
      expect(answer(await send(after, "show", { requestId }))).toEqual(
        answer(shown[index] as typeof retried),
      );
    expect(fx.entries).toHaveLength(appended);
    expect(
      restored
        .query("SELECT remaining FROM work_order WHERE work_id='work-7'")
        .get(),
    ).toEqual({ remaining: 1 });
  } finally {
    fx.close();
  }
});

test("a restore brings back a release of a person's and an administrator's controls unchanged", async () => {
  const fx = await openFixture({ hubNow: () => 220 });
  try {
    const backup = join(fx.dir, "backup.sqlite");
    fx.db.query("VACUUM INTO ?").run(backup);
    const fetch = fx.handler();
    await fx
      .hub()
      .recordWorkControl({ ...adminHold("admin"), target: "work-7" });
    const stopped = await send(fetch, "stop", stop);
    expect(stopped.status).toBe(200);
    for (const holdId of ["admin", stopped.body.payload.requestId].map(
      holdNamed,
    )) {
      const released = await send(fetch, "release", {
        workId: "work-7",
        expectedEvidenceRevision: 42,
        idempotencyKey: `release-${holdId}`,
        holdId,
      });
      expect(released.status).toBe(200);
    }
    const rows = (db: Database) =>
      ["control_request", "work_order", "replay"].map((table) =>
        db.query(`SELECT * FROM ${table} ORDER BY 1,2,3`).all(),
      );
    const live = rows(fx.db);
    expect(live[0]).toHaveLength(4);
    await fx.reopen("restore", backup);
    using restored = new Database(backup, { readonly: true });
    expect(rows(restored)).toEqual(live);
  } finally {
    fx.close();
  }
});

test("a lost append reply refuses every caller already waiting in the same turn", async () => {
  const queued: Promise<unknown>[] = [];
  let signed = false;
  const fx = await openFixture({
    dropAppendConfirmation: true,
    onAppend() {
      if (queued.length) return;
      queued.push(
        fx.hub().recordWorkControl(adminHold("other")),
        fx.hub().sign(() => {
          signed = true;
        }),
      );
    },
  });
  try {
    const fetch = fx.handler();
    const lost = await send(fetch, "retry", retry);
    expect(lost.status).toBe(503);
    expect(lost.body.payload.code).toBe("recovery-paused");
    expect(await Promise.all(queued)).toEqual([
      { ok: false, code: "recovery-paused" },
      { ok: false, code: "unavailable" },
    ]);
    expect(signed).toBe(false);
    expect(fx.entries).toHaveLength(1);
    const lookup = await send(fetch, "show", { requestId: "any-request" });
    expect(lookup.status).toBe(503);
    expect(lookup.body.payload.code).toBe("recovery-paused");
    expect(control(fx)).toEqual([]);
  } finally {
    fx.close();
  }
});

test("checks the live grant inside the decision, before the request key", async () => {
  let clock = 220;
  const fx = await openFixture({ hubNow: () => clock });
  try {
    const request = {
      kind: "work.retry",
      v: 1,
      id: "wire",
      payload: retry,
    } as const;
    let live = true;
    const requests = createWorkRequests(
      createRecoveredViewerWorkStore({
        storage: fx.hub(),
        verifyAccess: () =>
          live
            ? succeed(undefined)
            : refuse("token-revoked", "The proof was withdrawn."),
        repositoryOf: () => "sample/widgets",
      }),
    );
    const record = (
      access: ViewerAccess,
      signal = new AbortController().signal,
    ) => requests.record(access, request, signal);
    const access = { ...person(), grantExpiresAtMs: 300 };
    expect(await record(access)).toMatchObject({ ok: true });
    // Each refusal wins over the stored receipt of the same request.
    expect(await record({ ...access, instanceId: "another" })).toMatchObject({
      ok: false,
      code: "instance-mismatch",
    });
    expect(await record(access, AbortSignal.abort())).toMatchObject({
      ok: false,
      code: "deadline-passed",
    });
    live = false;
    expect(await record(access)).toMatchObject({
      ok: false,
      code: "token-revoked",
    });
    live = true;
    clock = 300;
    expect(await record(access)).toMatchObject({
      ok: false,
      code: "grant-stale",
    });
    expect(fx.entries).toHaveLength(1);
  } finally {
    fx.close();
  }
});

test("a hold with a deadline blocks until it and a refused request appends nothing", async () => {
  const clock = { now: 220 };
  const fx = await openFixture({ hubNow: () => clock.now });
  try {
    const fetch = fx.handler();
    const claim = await offerToRunner(fx.hub());
    const unchanged = () => ({
      entries: fx.entries.length,
      control: control(fx),
      work: order(fx, "work-order"),
    });
    const body = {
      workId: "work-order",
      expectedEvidenceRevision: 1,
      reason: "until",
    };
    const before = unchanged();
    for (const [payload, code] of [
      [
        { ...body, idempotencyKey: "past", holdUntilAtMs: 220 },
        "invalid-request",
      ],
      [
        { ...body, expectedEvidenceRevision: 2, idempotencyKey: "stale" },
        "stale-revision",
      ],
      [{ ...body, workId: "absent", idempotencyKey: "absent" }, "not-found"],
    ] as const) {
      const refused = await send(fetch, "hold", payload);
      expect(refused.body.payload.code).toBe(code);
    }
    expect(unchanged()).toEqual(before);
    // A decision that records and then refuses leaves no row and no entry.
    const refusedAfterRecording = await fx
      .hub()
      .decideViewerWork("late-refusal", (rows: ViewerWorkRows) => ({
        value: rows.record({
          action: "hold",
          principalId: "viewer-human",
          principalKind: "human",
          key: "late-refusal",
          payloadDigest: "digest",
          requestId: "late-refusal-request",
          requestRevision: 1,
          workId: "work-order",
          repoId: "sample/widgets",
          attempt: null,
          arguments: {},
          reason: null,
          outcome: {},
        }),
        keep: false,
      }));
    expect(refusedAfterRecording).toEqual({ ok: true, value: undefined });
    expect(unchanged()).toEqual(before);
    expect(fx.db.query("SELECT COUNT(*) AS count FROM replay").get()).toEqual({
      count: 0,
    });
    const held = await send(fetch, "hold", {
      ...body,
      idempotencyKey: "hold-1",
      holdUntilAtMs: 300,
    });
    expect(held.status).toBe(200);
    expect(await fx.hub().claimWork(claim)).toMatchObject({ ok: false });
    clock.now = 299;
    expect((await reoffer(fx, "offer-at-299")).result).toMatchObject({
      ok: false,
      code: "work-unavailable",
    });
    const blocked = await send(fetch, "retry", {
      workId: "work-order",
      expectedEvidenceRevision: 1,
      idempotencyKey: "retry-blocked",
    });
    expect(blocked.body.payload.code).toBe("work-stopped");
    const active = await send(fetch, "show", {
      requestId: held.body.payload.requestId,
    });
    expect(active.body.payload).toMatchObject({ state: "recorded" });
    clock.now = 300;
    const expired = await send(fetch, "show", {
      requestId: held.body.payload.requestId,
    });
    expect(expired.body.payload).toMatchObject({
      state: "expired",
      updatedAtMs: 300,
    });
    // A later release finds nothing in force and leaves the expired request.
    const released = await send(fetch, "release", {
      workId: "work-order",
      expectedEvidenceRevision: 1,
      idempotencyKey: "release-1",
      holdId: holdNamed(held.body.payload.requestId),
    });
    expect(released.body.payload.code).toBe("stale-revision");
    expect(
      (await send(fetch, "show", { requestId: held.body.payload.requestId }))
        .body.payload,
    ).toMatchObject({ state: "expired", requestRevision: 1 });
    const second = await reoffer(fx, "offer-at-300");
    expect(second.result).toMatchObject({ ok: true, changed: true });
    expect(
      await fx.hub().claimWork({
        ...claim,
        id: "wire-2",
        idempotencyKey: "claim-2",
        offerId: "offer-at-300",
        leaseId: "lease-2",
        evaluationGeneration: second.evaluation,
      }),
    ).toMatchObject({ ok: true, changed: true });
  } finally {
    fx.close();
  }
});

test("a timed hold refuses a running attempt's reserved effect until its deadline", async () => {
  const clock = { now: 220 };
  const fx = await openFixture({ hubNow: () => clock.now });
  try {
    const consume = await reserveLaunch(fx.hub());
    const held = await send(fx.handler(), "hold", {
      workId: "work-order",
      expectedEvidenceRevision: 1,
      idempotencyKey: "hold-1",
      reason: "hold",
      holdUntilAtMs: 240,
    });
    expect(held.status).toBe(200);
    expect(order(fx, "work-order")).toMatchObject({ next_due: 220 });
    clock.now = 239;
    expect(await fx.hub().consumeEffect(consume)).toMatchObject({ ok: false });
    clock.now = 240;
    expect(await fx.hub().consumeEffect(consume)).toMatchObject({
      ok: true,
      changed: true,
    });
  } finally {
    fx.close();
  }
});

test("hides work, receipts and requests of a repository outside the grant", async () => {
  const fx = await openFixture();
  try {
    const requests = workRequests(fx.hub());
    const signal = new AbortController().signal;
    const request = {
      kind: "work.retry",
      v: 1,
      id: "wire",
      payload: retry,
    } as const;
    const outside = { ...person(), repositories: ["sample/other"] };
    const hidden = { ok: false, code: "not-found" };
    expect(await requests.record(outside, request, signal)).toMatchObject(
      hidden,
    );
    expect(fx.entries).toHaveLength(0);
    const recorded = await requests.record(person(), request, signal);
    if (!recorded.ok) throw new Error(recorded.code);
    const { requestId } = recorded.value;
    expect(await requests.record(outside, request, signal)).toMatchObject(
      hidden,
    );
    expect(await requests.show(outside, requestId, signal)).toMatchObject(
      hidden,
    );
    expect(await requests.show(person(), requestId, signal)).toMatchObject({
      ok: true,
      value: { requestId },
    });
  } finally {
    fx.close();
  }
});

test("refuses a second retry while the restored slot is available", async () => {
  const fx = await openFixture();
  try {
    const fetch = fx.handler();
    expect((await send(fetch, "retry", retry)).status).toBe(200);
    const spent = await send(fetch, "retry", {
      ...retry,
      idempotencyKey: "retry-2",
    });
    expect(spent.body.payload.code).toBe("budget-exhausted");
    expect(order(fx, "work-7")?.remaining).toBe(1);
    expect(fx.entries).toHaveLength(1);
  } finally {
    fx.close();
  }
});

test("a damaged stored request is a reported defect, not an absent request", async () => {
  const failures: unknown[] = [];
  const fx = await openFixture({
    onFailure: (failure) => failures.push(failure),
  });
  try {
    const fetch = fx.handler();
    const recorded = await send(fetch, "retry", retry);
    expect(recorded.status).toBe(200);
    const { requestId } = recorded.body.payload;
    const body = fx.db
      .query<{ arguments: string }, []>("SELECT arguments FROM control_request")
      .get()?.arguments;
    for (const damaged of [
      "{",
      "{}",
      '{"args":{}}',
      JSON.stringify({ ...JSON.parse(body ?? ""), recordedAtMs: -1 }),
    ]) {
      fx.db.run("UPDATE control_request SET arguments=?", [damaged]);
      const shown = await send(fetch, "show", { requestId });
      expect(shown.body.payload.code).toBe("internal-defect");
    }
    fx.db.run("UPDATE replay SET payload_digest='damaged'");
    const repeated = await send(fetch, "retry", retry);
    expect(repeated.body.payload.code).toBe("internal-defect");
    expect(failures).toEqual(
      Array(5).fill(expect.objectContaining({ code: "invalid-database" })),
    );
  } finally {
    fx.close();
  }
});

test("an administrator's control is no viewer request, also after a release", async () => {
  const failures: unknown[] = [];
  const fx = await openFixture({
    onFailure: (failure) => failures.push(failure),
  });
  try {
    const fetch = fx.handler();
    expect(
      await fx
        .hub()
        .recordWorkControl({ ...adminHold("admin"), target: "work-7" }),
    ).toMatchObject({ ok: true });
    const hidden = async () =>
      (await send(fetch, "show", { requestId: "admin" })).body.payload.code;
    expect(await hidden()).toBe("not-found");
    const released = await send(fetch, "release", {
      workId: "work-7",
      expectedEvidenceRevision: 42,
      idempotencyKey: "release-1",
      holdId: holdNamed("admin"),
    });
    expect(released.status).toBe(200);
    expect(control(fx)).toContainEqual({
      action: "hold",
      target: "work-7",
      disposition: "superseded",
    });
    expect(await hidden()).toBe("not-found");
    expect(failures).toEqual([]);
  } finally {
    fx.close();
  }
});

test("a coordinator that lost its fence reports why it refuses requests", async () => {
  const failures: unknown[] = [];
  const fx = await openFixture({
    onFailure: (failure) => failures.push(failure),
  });
  try {
    fx.db.run("UPDATE recovery_position SET fence=fence+1");
    const fetch = fx.handler();
    for (const idempotencyKey of ["first", "second"]) {
      const refused = await send(fetch, "retry", { ...retry, idempotencyKey });
      expect(refused.body.payload.code).toBe("recovery-paused");
    }
    expect(failures).toEqual(["stale-fence"]);
    expect(fx.entries).toHaveLength(0);
  } finally {
    fx.close();
  }
});

test("a signature that finds a newer fence reports it once and stops requests", async () => {
  const failures: unknown[] = [];
  const fx = await openFixture({
    onFailure: (failure) => failures.push(failure),
  });
  try {
    expect(
      await fx.anchor.advanceFence(fx.hub().fence, "reconcile"),
    ).toMatchObject({ ok: true });
    expect(await fx.hub().sign(() => "signed")).toMatchObject({
      ok: false,
      code: "stale-fence",
    });
    const refused = await send(fx.handler(), "retry", retry);
    expect(refused.body.payload.code).toBe("recovery-paused");
    expect(failures).toEqual(["stale-fence"]);
  } finally {
    fx.close();
  }
});

test("a stale Work row cannot hold work or spend a retry", async () => {
  const fx = await openFixture();
  try {
    const fetch = fx.handler();
    fx.db.run("UPDATE work_order SET evidence_rev=43 WHERE work_id='work-7'");
    const { workId, expectedEvidenceRevision } = retry;
    const before = fx.entries.length;
    const held = await send(fetch, "hold", {
      workId,
      expectedEvidenceRevision,
      reason: "Delay this attempt",
      idempotencyKey: "stale-hold",
    });
    const retried = await send(fetch, "retry", retry);
    for (const result of [held, retried]) {
      expect(result.status).toBe(409);
      expect(result.body.payload.code).toBe("stale-revision");
    }
    expect(fx.entries).toHaveLength(before);
    expect(control(fx)).toEqual([]);
  } finally {
    fx.close();
  }
});

test("Hold applies to the drive even when the displayed attempt ended on the same revision", async () => {
  const fx = await openFixture();
  try {
    const fetch = fx.handler();
    const { workId, expectedEvidenceRevision } = retry;
    const held = await send(fetch, "hold", {
      workId,
      expectedEvidenceRevision,
      reason: "Hold the drive",
      idempotencyKey: "hold-after-attempt",
    });
    expect(held.status).toBe(200);
    expect(control(fx)).toContainEqual({
      action: "hold",
      target: workId,
      disposition: null,
    });
  } finally {
    fx.close();
  }
});
