import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  extraToken,
  frame,
  openFixture,
  post,
  retry,
  tokens,
  tool,
  waitUntil,
} from "./hub-viewer-fixture.ts";

test("a transient fence gap in a read-only lookup does not pause admission", async () => {
  const { path, database, handler, pauseCalls, setFenceGap } =
    await openFixture();
  const fetch = handler(database);
  const lookup = () =>
    fetch(
      new Request("https://viewer.invalid/feed/requests/show", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tokens.cli}`,
        },
        body: JSON.stringify(
          frame("request.show", { requestId: "missing-request" }),
        ),
      }),
    );
  try {
    setFenceGap(true);
    const paused = await lookup();
    expect(paused.status).toBe(503);
    expect(await paused.json()).toMatchObject({
      payload: { code: "recovery-paused" },
    });
    expect(pauseCalls()).toBe(0);

    setFenceGap(false);
    const found = await lookup();
    expect(found.status).toBe(404);
    expect(await found.json()).toMatchObject({
      payload: { code: "not-found" },
    });
  } finally {
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("an uncertain append pauses admission and a verified replay restores the original receipt", async () => {
  const { path, database, listen, entries, restore } = await openFixture({
    dropAppendConfirmation: true,
  });
  const server = listen(database);
  let restarted: ReturnType<typeof listen> | undefined;
  try {
    for (let i = 0; i < 2; i++) {
      const result = await post(
        server.url,
        "/feed/requests/retry",
        frame("work.retry", retry),
        tokens.cli,
      );
      expect(result.status).toBe(503);
      expect(await result.json()).toMatchObject({
        payload: { code: "recovery-paused" },
      });
    }
    expect(entries).toHaveLength(1);
    expect(
      database.query("SELECT COUNT(*) AS count FROM replay").get(),
    ).toEqual({ count: 0 });
    const entry = entries[0];
    if (entry === undefined) throw new Error("Missing test recovery entry");
    expect(new TextDecoder().decode(entry.payload)).toBe(
      '{"expectedEvidenceRevision":42,"workId":"work-7"}',
    );
    expect(restore(entry)).toEqual({ ok: true, value: true });
    restarted = listen(database);
    const result = await post(
      restarted.url,
      "/mcp",
      tool("hub_work_retry", retry),
      tokens.mcp,
    );
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      result: { structuredContent: { payload: { requestId: entry.opId } } },
    });
    expect(entries).toHaveLength(1);
  } finally {
    if (restarted) await restarted.stop(true);
    await server.stop(true);
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("a failed shared pause keeps admission closed and retries the transition", async () => {
  const { path, database, handler, entries, pauseCalls } = await openFixture({
    dropAppendConfirmation: true,
    pauseFailures: 1,
  });
  const fetch = handler(database);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await fetch(
        new Request("https://viewer.invalid/feed/requests/retry", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${tokens.cli}`,
          },
          body: JSON.stringify(frame("work.retry", retry)),
        }),
      );
      expect(result.status).toBe(503);
      expect(await result.json()).toMatchObject({
        payload: { code: "recovery-paused" },
      });
    }
    expect(entries).toHaveLength(1);
    expect(pauseCalls()).toBe(2);
  } finally {
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("a late failure from abandoned viewer work reaches the defect callback", async () => {
  const entered = Promise.withResolvers<void>();
  const failure = Promise.withResolvers<never>();
  const defects: { traceId: string; category: string }[] = [];
  const { path, database, handler } = await openFixture({
    changesFailure: {
      entered: () => entered.resolve(),
      failure: failure.promise,
    },
    onDefect: (event) => defects.push(event),
  });
  const fetch = handler(database);
  try {
    const controller = new AbortController();
    const pending = fetch(
      new Request("https://viewer.invalid/feed/changes", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tokens.cli}`,
        },
        body: JSON.stringify(
          frame("viewer.changes", { cursor: "cursor", waitMs: 30_000 }),
        ),
        signal: controller.signal,
      }),
    );
    await entered.promise;
    controller.abort();
    const response = await pending;
    expect(response.status).toBe(504);
    failure.reject(new Error("late local failure"));
    await waitUntil(() => defects.length === 1);
    expect(defects[0]).toEqual({
      traceId: expect.any(String),
      category: "unknown",
    });
  } finally {
    failure.reject(new Error("test cleanup"));
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

const changesRequest = (token: string, signal?: AbortSignal) =>
  new Request("https://viewer.invalid/feed/changes", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(
      frame("viewer.changes", { cursor: "cursor", waitMs: 30_000 }),
    ),
    ...(signal === undefined ? {} : { signal }),
  });
const operatorRequest = (token: string, kind: "stop" | "hold") =>
  new Request(`https://viewer.invalid/feed/requests/${kind}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(
      kind === "stop"
        ? frame("work.stop", {
            scope: "drive",
            workId: "work-7",
            idempotencyKey: "stop-work-7",
            reason: "Stop the drive.",
          })
        : frame("work.hold", {
            workId: "work-7",
            expectedEvidenceRevision: 42,
            idempotencyKey: "hold-work-7",
            reason: "Hold the work.",
          }),
    ),
  });

function heldChanges(count: number) {
  const reached = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  let entered = 0;
  return {
    entered: () => entered,
    proceed,
    options: {
      entered: () => {
        entered++;
        if (entered === count) reached.resolve();
      },
      proceed: proceed.promise,
    },
    reached: reached.promise,
  };
}

test("one viewer holds 8 polls and a 9th is refused while other viewers and stop proceed", async () => {
  const held = heldChanges(9);
  const { path, database, handler, entries } = await openFixture({
    holdChanges: held.options,
  });
  const fetch = handler(database);
  try {
    const pending: Promise<Response>[] = [];
    for (let index = 0; index < 8; index++)
      pending.push(fetch(changesRequest(tokens.service)));
    await waitUntil(() => held.entered() === 8);
    const refused = await fetch(changesRequest(tokens.service));
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({
      payload: { code: "rate-limited", retryMs: 2_000 },
    });
    pending.push(fetch(changesRequest(tokens.cli)));
    await held.reached;
    const stopped = await fetch(operatorRequest(tokens.cli, "stop"));
    expect(stopped.status).toBe(200);
    expect(entries).toHaveLength(1);
    held.proceed.resolve();
    for (const response of pending) expect((await response).status).toBe(200);
  } finally {
    held.proceed.resolve();
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("viewers filling the shared poll slots leave stop and hold admitted", async () => {
  const held = heldChanges(96);
  const { path, database, handler, entries } = await openFixture({
    extraViewers: 12,
    holdChanges: held.options,
  });
  const fetch = handler(database);
  try {
    const pending: Promise<Response>[] = [];
    for (let viewer = 0; viewer < 12; viewer++)
      for (let poll = 0; poll < 8; poll++)
        pending.push(fetch(changesRequest(extraToken(viewer))));
    await held.reached;
    const refused = await fetch(changesRequest(tokens.service));
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({
      payload: { code: "hub-busy", retryMs: 2_000 },
    });
    const hold = await fetch(operatorRequest(tokens.cli, "hold"));
    expect(hold.status).toBe(200);
    const stopped = await fetch(operatorRequest(tokens.cli, "stop"));
    expect(stopped.status).toBe(200);
    expect(entries).toHaveLength(2);
    held.proceed.resolve();
    for (const response of pending) expect((await response).status).toBe(200);
  } finally {
    held.proceed.resolve();
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("admission stays accounted until abandoned viewer work settles", async () => {
  const held = heldChanges(8);
  const { path, database, handler } = await openFixture({
    holdChanges: held.options,
  });
  const fetch = handler(database);
  try {
    const controllers: AbortController[] = [];
    const pending: Promise<Response>[] = [];
    for (let index = 0; index < 8; index++) {
      const controller = new AbortController();
      controllers.push(controller);
      pending.push(fetch(changesRequest(tokens.cli, controller.signal)));
    }
    await held.reached;
    for (const controller of controllers) controller.abort();
    for (const response of pending) expect((await response).status).toBe(504);
    const blocked = await fetch(changesRequest(tokens.cli));
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({
      payload: { code: "rate-limited" },
    });
    held.proceed.resolve();
    const deadline = performance.now() + 2_000;
    for (;;) {
      const retried = await fetch(changesRequest(tokens.cli));
      if (retried.status !== 429) {
        expect(retried.status).toBe(200);
        break;
      }
      if (performance.now() >= deadline)
        throw new Error(
          "Admission permit was not released after work settled.",
        );
      await Bun.sleep(1);
    }
  } finally {
    held.proceed.resolve();
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});
