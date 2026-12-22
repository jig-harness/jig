import { expect, test } from "bun:test";
import { LiveViewer, type LiveState } from "../live-viewer.ts";
import { desktopCommand, mergeStatus } from "../merge-evidence.ts";
import {
  checking,
  firstPart,
  heartbeat,
  hello,
  NOW,
  ready,
  scope,
  snapshot,
} from "./fixtures.ts";
import {
  fixture,
  type Message,
  pending,
  respond,
  until,
} from "./live-viewer-fixture.ts";

test("a dropped split batch resumes from page one's cursor without offering its stale command", async () => {
  let pageReads = 0;
  let resumed = 0;
  let continuations = 0;
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot") {
        pageReads += 1;
        const pageOne = message.payload.pageCursor === undefined;
        return respond(
          message,
          "viewer.snapshot",
          pageOne
            ? {
                ...snapshot,
                page: {
                  ...snapshot.page,
                  hasMore: true,
                  nextCursor: "snapshot-next",
                },
              }
            : {
                ...snapshot,
                cursor: "feed-later",
                streamSeq: 21,
                rows: [],
              },
        );
      }
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      const { cursor, partIndex, batchId, waitMs } = message.payload;
      if (waitMs) return pending(signal);
      if (cursor === "feed-start") {
        if (partIndex === undefined) {
          resumed += 1;
          return respond(message, "viewer.batch", firstPart);
        }
        expect(partIndex).toBe(2);
        expect(batchId).toBe(firstPart.batchId ?? "");
        continuations += 1;
        if (continuations === 1)
          return Promise.reject(new TypeError("Feed connection dropped"));
        return respond(message, "viewer.batch", {
          ...firstPart,
          cursor: "feed-next",
          streamSeq: 22,
          batchPart: 2,
          updates: [],
          healthDelta: { ...snapshot.health, degradedSources: ["forge"] },
        });
      }
      expect(cursor).toBe("feed-next");
      return respond(message, "viewer.batch", {
        ...heartbeat,
        cursor,
        streamSeq: 22,
      });
    }),
  );
  const phases: LiveState[] = [];
  viewer.subscribe((state) => phases.push(state));
  try {
    viewer.setActive(true);
    const state = await until(viewer, (state) => state.phase === "live");
    expect(pageReads).toBe(2);
    expect(resumed).toBe(2);
    expect(continuations).toBe(2);
    expect(state.view?.cursor).toBe("feed-next");
    expect(state.view?.rows.get(ready.workId)).toEqual(checking);
    expect(state.view?.health.degradedSources).toEqual(["forge"]);
    for (const phase of phases) {
      const row = phase.view?.rows.get(ready.workId);
      if (!row) continue;
      expect(
        desktopCommand(row, phase.now, {
          live: phase.phase === "live",
          phone: false,
          canOperate: true,
        }),
      ).toBeUndefined();
      if (phase.view?.cursor === "feed-start")
        expect(mergeStatus(row, phase.now)).toBe("ready");
    }
  } finally {
    viewer.dispose();
  }
});

test("narrowing a grant clears the view before a late scoped lookup arrives", async () => {
  const activePoll = Promise.withResolvers<Message>();
  const pollReply = Promise.withResolvers<Response>();
  const lookup = Promise.withResolvers<Message>();
  const listReply = Promise.withResolvers<Response>();
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot")
        return respond(message, "viewer.snapshot", snapshot);
      if (message.kind === "work.list") {
        expect(message.payload.filter).toEqual({ hostIds: ["a".repeat(32)] });
        lookup.resolve(message);
        return listReply.promise;
      }
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      if (!message.payload.waitMs)
        return respond(message, "viewer.batch", heartbeat);
      activePoll.resolve(message);
      return Promise.race([pollReply.promise, pending(signal)]);
    }),
  );
  const wait = AbortSignal.timeout(3_000);
  try {
    viewer.setActive(true);
    await until(viewer, (state) => state.phase === "live");
    const result = viewer
      .list({ filter: { hostIds: ["a".repeat(32)] } }, wait)
      .then(
        () => "visible",
        () => "discarded",
      );
    const [poll, request] = await Promise.all([
      activePoll.promise,
      lookup.promise,
    ]);
    pollReply.resolve(
      respond(poll, "viewer.batch", {
        ...heartbeat,
        streamSeq: 21,
        cursor: "feed-narrowed",
        reset: true,
        serverTimeMs: NOW + 100,
        scopeInvalidation: { reason: "grant-narrowed" },
      }),
    );
    const narrowed = await until(viewer, (state) => state.scopeEpoch > 0);
    expect(narrowed.view).toBeUndefined();
    expect(narrowed.authority).toBeUndefined();
    listReply.resolve(
      respond(request, "work.list", {
        ...scope,
        items: [ready],
        page: snapshot.page,
      }),
    );
    expect(await result).toBe("discarded");
  } finally {
    viewer.dispose();
  }
});

test("merge readiness rejects evidence observed after the Hub clock", () => {
  expect(mergeStatus({ ...ready, updatedAtMs: NOW + 1 }, NOW)).toBe("checking");
});

test("connection failures retain a privacy-safe diagnostic separately", async () => {
  const viewer = new LiveViewer(fixture(() => new Response("broken input")));
  try {
    viewer.setActive(true);
    const state = await until(
      viewer,
      (next) => next.problem !== undefined && next.phase === "offline",
    );
    expect(state.problem).toBe("Hub connection interrupted. (invalid-reply)");
    expect(state.diagnostic).toBe(
      "invalid-reply: viewer.hello: the message is not JSON",
    );
  } finally {
    viewer.dispose();
  }
});

test("invalid replies retain the binding refusal without exposing the reply", async () => {
  const protocol = fixture(() => new Response("broken input"));
  const request = protocol.read(
    "viewer.hello",
    {
      clientKind: "browser",
      protocolVersions: [1],
    },
    [],
    new AbortController().signal,
  );
  await expect(request).rejects.toMatchObject({
    cause: expect.objectContaining({ ok: false, reason: expect.any(String) }),
  });
});

test("authorization statuses turn error envelopes into unauthorized", async () => {
  for (const status of [401, 403]) {
    const protocol = fixture((message) =>
      respond(
        message,
        "error",
        {
          code: "outside-scope",
          reason: "The caller lacks access to this operation",
        },
        status,
      ),
    );
    await expect(
      protocol.read(
        "work.list",
        {},
        ["work.read"],
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });
  }
});

test("other error envelopes keep their code", async () => {
  const protocol = fixture((message) =>
    respond(
      message,
      "error",
      { code: "invalid-request", reason: "The request is invalid" },
      400,
    ),
  );
  await expect(
    protocol.read("work.list", {}, ["work.read"], new AbortController().signal),
  ).rejects.toMatchObject({ code: "invalid-request" });
});

test("a 403 error envelope on a scoped lookup clears the view", async () => {
  let hellos = 0;
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello") {
        hellos += 1;
        return hellos === 1
          ? respond(message, "viewer.hello", hello)
          : pending(signal);
      }
      if (message.kind === "viewer.snapshot")
        return respond(message, "viewer.snapshot", snapshot);
      if (message.kind === "work.list")
        return respond(
          message,
          "error",
          {
            code: "outside-scope",
            reason: "The caller lacks access to this operation",
          },
          403,
        );
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      return respond(message, "viewer.batch", heartbeat);
    }),
  );
  try {
    viewer.setActive(true);
    await until(viewer, (state) => state.phase === "live");
    const outcome = await viewer.list({}, new AbortController().signal).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(outcome).toMatchObject({ code: "unauthorized" });
    const cleared = await until(
      viewer,
      (state) => state.authority === undefined && state.view === undefined,
    );
    expect(cleared.problem).toBe("Hub authorization changed. (unauthorized)");
  } finally {
    viewer.dispose();
  }
});

const capacity = {
  ...scope,
  items: [],
  page: { ...snapshot.page, totalEstimate: 0 },
};

const fleetReader: typeof hello.capabilities = ["work.read", "health.read"];

function capacityViewer(
  reply: (message: Message) => Response | Promise<Response>,
): LiveViewer {
  return new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", {
          ...hello,
          capabilities: fleetReader,
        });
      if (message.kind === "viewer.snapshot")
        return respond(message, "viewer.snapshot", snapshot);
      if (message.kind === "host.capacity") return reply(message);
      if (message.kind === "viewer.changes" && message.payload.waitMs)
        return pending(signal);
      return respond(message, "viewer.batch", heartbeat);
    }, fleetReader),
  );
}

test("host capacity reads a page through the browser binding", async () => {
  const asked: Message["payload"][] = [];
  const viewer = capacityViewer((message) => {
    asked.push(message.payload);
    return respond(message, "host.capacity", capacity);
  });
  try {
    viewer.setActive(true);
    await until(viewer, (state) => state.phase === "live");
    const signal = new AbortController().signal;
    const page = await viewer.capacity(
      { limit: 200, pageCursor: "page-two" },
      signal,
    );
    expect(page.items).toEqual([]);
    expect(asked).toEqual([{ limit: 200, pageCursor: "page-two" }]);
  } finally {
    viewer.dispose();
  }
});

test("a capacity page that contradicts its own cursor is refused", async () => {
  const viewer = capacityViewer((message) =>
    respond(message, "host.capacity", {
      ...capacity,
      page: { ...capacity.page, hasMore: true, nextCursor: "page-two" },
    }),
  );
  try {
    viewer.setActive(true);
    await until(viewer, (state) => state.phase === "live");
    await expect(
      viewer.capacity({ pageCursor: "page-two" }, new AbortController().signal),
    ).rejects.toMatchObject({ code: "cursor-invalid" });
  } finally {
    viewer.dispose();
  }
});

test("a capacity reply under a narrowed grant is dropped with the old view", async () => {
  const viewer = capacityViewer((message) =>
    respond(message, "host.capacity", {
      ...capacity,
      grantRevision: scope.grantRevision + 1,
    }),
  );
  try {
    viewer.setActive(true);
    await until(viewer, (state) => state.phase === "live");
    const { scopeEpoch } = viewer.state;
    await expect(
      viewer.capacity({}, new AbortController().signal),
    ).rejects.toMatchObject({ code: "grant-changed" });
    await until(viewer, (state) => state.scopeEpoch > scopeEpoch);
  } finally {
    viewer.dispose();
  }
});

test("a refused capacity read sets when the Hub takes the next one", async () => {
  const viewer = capacityViewer((message) =>
    respond(
      message,
      "error",
      { code: "rate-limited", reason: "Too many reads", retryMs: 60_000 },
      429,
    ),
  );
  try {
    viewer.setActive(true);
    await until(viewer, (state) => state.phase === "live");
    const { now } = viewer.state;
    await expect(
      viewer.capacity({}, new AbortController().signal),
    ).rejects.toMatchObject({ code: "rate-limited" });
    expect(viewer.capacityFrom).toBeGreaterThanOrEqual(now + 60_000);
    viewer.reauthenticate();
    // Reauthentication keeps the Hub's remaining wait.
    expect(viewer.capacityFrom).toBeGreaterThan(0);
    expect(viewer.capacityFrom).toBeLessThanOrEqual(now + 60_000);
  } finally {
    viewer.dispose();
  }
});

test("a capacity read survives a feed update split across pages", async () => {
  const held = Promise.withResolvers<void>();
  const first = Promise.withResolvers<void>();
  const viewer = new LiveViewer(
    fixture(async (message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", {
          ...hello,
          capabilities: fleetReader,
        });
      if (message.kind === "viewer.snapshot")
        return respond(message, "viewer.snapshot", snapshot);
      if (message.kind === "host.capacity") {
        first.resolve();
        await held.promise;
        return respond(message, "host.capacity", capacity);
      }
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      if (message.payload.partIndex !== undefined) return pending(signal);
      if (!message.payload.waitMs)
        return respond(message, "viewer.batch", heartbeat);
      await first.promise;
      return respond(message, "viewer.batch", firstPart);
    }, fleetReader),
  );
  try {
    viewer.setActive(true);
    await until(viewer, (state) => state.phase === "live");
    const page = viewer.capacity({}, new AbortController().signal);
    await until(viewer, (state) => state.phase === "catching-up");
    // Work rows are between two revisions, so only capacity may read here.
    await expect(
      viewer.list({}, new AbortController().signal),
    ).rejects.toMatchObject({ code: "offline" });
    held.resolve();
    expect((await page).items).toEqual([]);
  } finally {
    viewer.dispose();
  }
});

test("a page too large to read is asked for again in smaller ones", async () => {
  const asked: unknown[] = [];
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot") {
        const { limit, pageCursor } = message.payload;
        asked.push([limit, pageCursor]);
        if (pageCursor === undefined)
          return respond(message, "viewer.snapshot", {
            ...snapshot,
            page: { ...snapshot.page, hasMore: true, nextCursor: "page-two" },
          });
        return limit === 200
          ? new Response(" ".repeat(4_194_305), {
              headers: { "content-type": "application/json" },
            })
          : respond(message, "viewer.snapshot", { ...snapshot, rows: [] });
      }
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      return message.payload.waitMs
        ? pending(signal)
        : respond(message, "viewer.batch", heartbeat);
    }),
  );
  try {
    viewer.setActive(true);
    const { view } = await until(viewer, ({ phase }) => phase === "live");
    expect(view?.rows.size).toBe(1);
    expect(asked).toEqual([
      [200, undefined],
      [200, "page-two"],
      [100, "page-two"],
    ]);
  } finally {
    viewer.dispose();
  }
});

test("a Hub that greets late is not taken for one that is away", async () => {
  let greetings = 0;
  const viewer = new LiveViewer(
    fixture(async (message, signal) => {
      if (message.kind === "viewer.hello") {
        greetings += 1;
        await Promise.race([
          Bun.sleep(2_200),
          new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason)),
          ),
        ]);
        return respond(message, "viewer.hello", hello);
      }
      if (message.kind === "viewer.snapshot")
        return respond(message, "viewer.snapshot", snapshot);
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      return message.payload.waitMs
        ? pending(signal)
        : respond(message, "viewer.batch", heartbeat);
    }),
  );
  const phases = new Set<string>();
  viewer.subscribe(({ phase }) => phases.add(phase));
  try {
    viewer.setActive(true);
    await until(viewer, (state) => state.phase === "live");
    expect(greetings).toBe(1);
    expect(phases).not.toContain("offline");
  } finally {
    viewer.dispose();
  }
}, 10_000);

test("a health refresh replaces the summary without losing feed rows", async () => {
  let health = snapshot.health;
  const asked: Message["payload"][] = [];
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", {
          ...hello,
          capabilities: fleetReader,
        });
      if (message.kind === "viewer.snapshot") {
        asked.push(message.payload);
        return respond(message, "viewer.snapshot", { ...snapshot, health });
      }
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      if (message.payload.waitMs) return pending(signal);
      return respond(message, "viewer.batch", heartbeat);
    }, fleetReader),
  );
  try {
    viewer.setActive(true);
    await until(viewer, (state) => state.phase === "live");
    health = { ...snapshot.health, degradedSources: ["forge"] };
    await viewer.refreshHealth(new AbortController().signal);
    const state = viewer.state;
    expect(state.view?.health.degradedSources).toEqual(["forge"]);
    expect(state.view?.rows.size).toBe(1);
    expect(asked).toEqual([
      { views: ["work", "merge", "inbox", "health"], limit: 200 },
      { views: ["health"], limit: 200 },
    ]);
  } finally {
    viewer.dispose();
  }
});

test("a health refresh survives an in-flight feed heartbeat", async () => {
  const poll = Promise.withResolvers<Message>();
  const answer = Promise.withResolvers<Response>();
  const fresh = { ...snapshot.health, degradedSources: ["forge"] };
  const viewer = new LiveViewer(
    fixture((message) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", {
          ...hello,
          capabilities: fleetReader,
        });
      if (message.kind === "viewer.snapshot") {
        const healthOnly = message.payload.views.length === 1;
        return respond(message, "viewer.snapshot", {
          ...snapshot,
          health: healthOnly ? fresh : snapshot.health,
        });
      }
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      if (!message.payload.waitMs)
        return respond(message, "viewer.batch", heartbeat);
      poll.resolve(message);
      return answer.promise;
    }, fleetReader),
  );
  try {
    viewer.setActive(true);
    await until(viewer, (state) => state.phase === "live");
    const inFlight = await poll.promise;
    await viewer.refreshHealth(new AbortController().signal);
    expect(viewer.state.view?.health.degradedSources).toEqual(["forge"]);
    answer.resolve(respond(inFlight, "viewer.batch", heartbeat));
    await Bun.sleep(0);
    expect(viewer.state.view?.health.degradedSources).toEqual(["forge"]);
  } finally {
    viewer.dispose();
  }
});

test("a health refresh leaves an unfinished split batch catching up", async () => {
  const feed = Promise.withResolvers<Message>();
  const feedAnswer = Promise.withResolvers<Response>();
  const health = Promise.withResolvers<Message>();
  const healthAnswer = Promise.withResolvers<Response>();
  const split = Promise.withResolvers<Message>();
  const splitAnswer = Promise.withResolvers<Response>();
  const fresh = { ...snapshot.health, degradedSources: ["forge"] };
  let waits = 0;
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", {
          ...hello,
          capabilities: fleetReader,
        });
      if (message.kind === "viewer.snapshot") {
        if (message.payload.views.length === 1) {
          health.resolve(message);
          return healthAnswer.promise;
        }
        return respond(message, "viewer.snapshot", snapshot);
      }
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      if (message.payload.partIndex === 2) {
        split.resolve(message);
        return splitAnswer.promise;
      }
      if (message.payload.waitMs) {
        if (waits++ === 0) {
          feed.resolve(message);
          return feedAnswer.promise;
        }
        return pending(signal);
      }
      return respond(message, "viewer.batch", heartbeat);
    }, fleetReader),
  );
  try {
    viewer.setActive(true);
    await until(viewer, (state) => state.phase === "live");
    const poll = await feed.promise;
    const refreshing = viewer.refreshHealth(new AbortController().signal);
    const ask = await health.promise;
    feedAnswer.resolve(respond(poll, "viewer.batch", firstPart));
    const continuing = await split.promise;
    expect(viewer.state.phase).toBe("catching-up");
    healthAnswer.resolve(
      respond(ask, "viewer.snapshot", { ...snapshot, health: fresh }),
    );
    await refreshing;
    expect(viewer.state.phase).toBe("catching-up");
    expect(viewer.state.view?.rows.get(ready.workId)).toEqual(ready);
    splitAnswer.resolve(
      respond(continuing, "viewer.batch", {
        ...firstPart,
        cursor: "feed-next",
        streamSeq: 22,
        batchPart: 2,
        updates: [],
      }),
    );
    const state = await until(
      viewer,
      (next) =>
        next.phase === "live" &&
        (next.view?.health.degradedSources.includes("forge") ?? false),
    );
    expect(state.view?.rows.get(ready.workId)).toEqual(checking);
  } finally {
    viewer.dispose();
  }
});

test("a snapshot refusal's wait gates later reads across reauthentication", async () => {
  let refusals = 0;
  let hellos = 0;
  const asked: string[] = [];
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello") {
        hellos += 1;
        return respond(message, "viewer.hello", {
          ...hello,
          capabilities: fleetReader,
        });
      }
      if (message.kind === "viewer.snapshot") {
        if (message.payload.views.length === 1) {
          refusals += 1;
          asked.push("viewer.snapshot");
          return respond(
            message,
            "error",
            {
              code: "rate-limited",
              reason: "Too many reads",
              retryMs: 300_000,
            },
            429,
          );
        }
        return respond(message, "viewer.snapshot", snapshot);
      }
      if (message.kind === "host.capacity") {
        asked.push("host.capacity");
        return respond(message, "host.capacity", capacity);
      }
      if (message.kind === "viewer.changes" && message.payload.waitMs)
        return pending(signal);
      return respond(message, "viewer.batch", heartbeat);
    }, fleetReader),
  );
  try {
    viewer.setActive(true);
    await until(viewer, (state) => state.phase === "live");
    await expect(
      viewer.refreshHealth(new AbortController().signal),
    ).rejects.toMatchObject({ code: "rate-limited" });
    expect(refusals).toBe(1);
    expect(viewer.capacityFrom).toBeGreaterThan(0);
    await expect(
      viewer.capacity({}, new AbortController().signal),
    ).rejects.toMatchObject({ code: "rate-limited" });
    expect(asked).toEqual(["viewer.snapshot"]);
    viewer.reauthenticate();
    // A new session still owes the wait, so it does not even say hello.
    const held = await until(viewer, (state) => state.phase === "busy");
    expect(held.problem).toContain("rate-limited");
    expect(hellos).toBe(1);
    expect(viewer.capacityFrom).toBeGreaterThan(0);
    expect(viewer.capacityFrom).toBeLessThanOrEqual(NOW + 300_000);
  } finally {
    viewer.dispose();
  }
});

test("a refused Work read holds Work and feed reads until its wait ends", async () => {
  const waitMs = 400;
  const poll = Promise.withResolvers<void>();
  const sent: { kind: string; at: number }[] = [];
  let refusedAt: number | undefined;
  const viewer = new LiveViewer(
    fixture(async (message, signal) => {
      sent.push({ kind: message.kind, at: performance.now() });
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot")
        return respond(message, "viewer.snapshot", snapshot);
      if (message.kind === "work.list") {
        refusedAt = performance.now();
        return respond(
          message,
          "error",
          { code: "rate-limited", reason: "Too many reads", retryMs: waitMs },
          429,
        );
      }
      if (message.kind === "viewer.changes" && message.payload.waitMs) {
        if (refusedAt !== undefined) return pending(signal);
        await poll.promise;
      }
      return respond(message, "viewer.batch", heartbeat);
    }),
  );
  const list = () => viewer.list({}, new AbortController().signal);
  try {
    viewer.setActive(true);
    await until(viewer, (state) => state.phase === "live");
    await expect(list()).rejects.toMatchObject({ code: "rate-limited" });
    const before = sent.length;
    await expect(list()).rejects.toMatchObject({ code: "rate-limited" });
    expect(sent.length).toBe(before);
    // The held poll answers inside the wait. The next one is due at once.
    poll.resolve();
    const held = await until(viewer, (state) => state.phase === "busy");
    expect(held.problem).toContain("rate-limited");
    expect(held.view?.rows.size).toBeGreaterThan(0);
    await until(viewer, (state) => state.phase === "live");
    const resumed = sent[before];
    expect(resumed?.kind).toBe("viewer.hello");
    // Timers may fire a little early.
    expect(resumed?.at).toBeGreaterThanOrEqual((refusedAt ?? 0) + waitMs - 5);
  } finally {
    viewer.dispose();
  }
});

test("a health refresh never replaces a newer feed summary", async () => {
  const poll = Promise.withResolvers<Message>();
  const feedAnswer = Promise.withResolvers<Response>();
  const health = Promise.withResolvers<Message>();
  const healthAnswer = Promise.withResolvers<Response>();
  let waits = 0;
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", {
          ...hello,
          capabilities: fleetReader,
        });
      if (message.kind === "viewer.snapshot") {
        if (message.payload.views.length > 1)
          return respond(message, "viewer.snapshot", snapshot);
        health.resolve(message);
        return healthAnswer.promise;
      }
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      if (!message.payload.waitMs)
        return respond(message, "viewer.batch", heartbeat);
      if (waits++) return pending(signal);
      poll.resolve(message);
      return feedAnswer.promise;
    }, fleetReader),
  );
  const degraded = () => viewer.state.view?.health.degradedSources;
  try {
    viewer.setActive(true);
    await until(viewer, (state) => state.phase === "live");
    const refreshing = viewer.refreshHealth(new AbortController().signal);
    const ask = await health.promise;
    feedAnswer.resolve(
      respond(await poll.promise, "viewer.batch", {
        ...heartbeat,
        streamSeq: 21,
        cursor: "feed-next",
        healthDelta: { ...snapshot.health, degradedSources: ["newer"] },
      }),
    );
    await until(viewer, () => degraded()?.includes("newer") ?? false);
    healthAnswer.resolve(
      respond(ask, "viewer.snapshot", {
        ...snapshot,
        health: { ...snapshot.health, degradedSources: ["older"] },
      }),
    );
    await refreshing;
    expect(degraded()).toEqual(["newer"]);
  } finally {
    viewer.dispose();
  }
});

test("a first snapshot loads every page of a large hub", async () => {
  const pages = 25;
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot") {
        const page = Number(message.payload.pageCursor ?? 1);
        const hasMore = page < pages;
        return respond(message, "viewer.snapshot", {
          ...snapshot,
          rows: [{ ...checking, workId: `w${page}` }],
          page: {
            ...snapshot.page,
            hasMore,
            nextCursor: hasMore ? String(page + 1) : null,
          },
        });
      }
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      if (message.payload.waitMs) return pending(signal);
      return respond(message, "viewer.batch", heartbeat);
    }),
  );
  try {
    viewer.setActive(true);
    const state = await until(
      viewer,
      ({ phase }) => phase === "live" || phase === "offline",
    );
    expect(state.phase).toBe("live");
    expect(state.view?.rows.size).toBe(pages);
  } finally {
    viewer.dispose();
  }
});

test("a Hub without feeds shows its plain list until the feeds are there", async () => {
  let serves = false;
  let items = [{ ...ready, title: "First title" }];
  const asked: string[] = [];
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      asked.push(message.kind);
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "work.list") {
        expect(message.payload).toEqual({ limit: 50 });
        return respond(message, "work.list", {
          ...scope,
          items,
          page: { ...snapshot.page, totalEstimate: 70 },
        });
      }
      if (!serves)
        return respond(
          message,
          "error",
          { code: "not-found", message: "Not found.", retryMs: null },
          404,
        );
      return message.kind === "viewer.snapshot"
        ? respond(message, "viewer.snapshot", snapshot)
        : message.kind === "viewer.changes" && message.payload.waitMs
          ? pending(signal)
          : respond(message, "viewer.batch", heartbeat);
    }),
  );
  viewer.setActive(true);
  const listed = await until(viewer, (state) => state.phase === "live");
  expect(listed.view?.listed).toBe(70);
  expect(listed.problem).toBeUndefined();
  expect([...(listed.view?.rows.values() ?? [])]).toEqual(items);
  expect(asked).toEqual(["viewer.hello", "viewer.snapshot", "work.list"]);

  // The page that comes back asks again, and then follows the feed.
  viewer.setActive(false);
  items = [];
  serves = true;
  viewer.setActive(true);
  const followed = await until(
    viewer,
    (state) => state.phase === "live" && state.view?.listed === undefined,
  );
  expect(followed.view?.rows.get(ready.workId)?.title).toBe(ready.title);
  viewer.dispose();
});

test("a load refused in its middle waits and goes on from the refused page", async () => {
  const pages = 6;
  const asked: (string | undefined)[] = [];
  let hellos = 0;
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello") {
        hellos += 1;
        return respond(message, "viewer.hello", hello);
      }
      if (message.kind === "viewer.snapshot") {
        const { pageCursor } = message.payload;
        asked.push(pageCursor);
        // The fourth page is refused once, as by the Hub's minute budget.
        if (pageCursor === "4" && asked.filter((c) => c === "4").length === 1)
          return respond(
            message,
            "error",
            { code: "rate-limited", reason: "Too many reads", retryMs: 20 },
            429,
          );
        const page = Number(pageCursor ?? 1);
        const hasMore = page < pages;
        return respond(message, "viewer.snapshot", {
          ...snapshot,
          rows: [{ ...checking, workId: `w${page}` }],
          page: {
            ...snapshot.page,
            hasMore,
            nextCursor: hasMore ? String(page + 1) : null,
          },
        });
      }
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      if (message.payload.waitMs) return pending(signal);
      return respond(message, "viewer.batch", heartbeat);
    }),
  );
  const phases: string[] = [];
  viewer.subscribe(({ phase }) => phases.push(phase));
  try {
    viewer.setActive(true);
    const state = await until(viewer, ({ phase }) => phase === "live");
    expect(state.view?.rows.size).toBe(pages);
    expect(asked).toEqual([undefined, "2", "3", "4", "4", "5", "6"]);
    expect(hellos).toBe(1);
    expect(phases).toContain("busy");
  } finally {
    viewer.dispose();
  }
});

test("a page too large or too slow for the link is asked for again in smaller parts", async () => {
  const asked: [string | undefined, number | undefined][] = [];
  const total = 7;
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot") {
        const { pageCursor, limit = 50 } = message.payload;
        asked.push([pageCursor, limit]);
        const from = Number(pageCursor ?? 0);
        // More than six rows are over the page's byte limit, and more than
        // three on a later page are slower than its deadline.
        if (limit > 6)
          return respond(message, "viewer.snapshot", {
            ...snapshot,
            rows: [{ ...checking, title: "x".repeat(4_194_304) }],
          });
        if (from > 0 && limit > 3) return pending(signal);
        const to = Math.min(total, from + limit);
        return respond(message, "viewer.snapshot", {
          ...snapshot,
          rows: Array.from({ length: to - from }, (_, i) => ({
            ...checking,
            workId: `w${from + i}`,
          })),
          page: {
            ...snapshot.page,
            hasMore: to < total,
            nextCursor: to < total ? String(to) : null,
          },
        });
      }
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      if (message.payload.waitMs) return pending(signal);
      return respond(message, "viewer.batch", heartbeat);
    }),
  );
  try {
    viewer.setActive(true);
    const state = await until(viewer, ({ phase }) => phase === "live", 12_000);
    expect(state.view?.rows.size).toBe(total);
    // Each smaller ask goes on from the same page, never from the start.
    expect(asked).toEqual([
      [undefined, 200],
      [undefined, 100],
      [undefined, 50],
      [undefined, 25],
      [undefined, 12],
      [undefined, 6],
      ["6", 6],
      ["6", 3],
    ]);
  } finally {
    viewer.dispose();
  }
}, 20_000);

test("a page the Hub keeps refusing without a wait is asked for less and less often", async () => {
  const asked: number[] = [];
  const started = performance.now();
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot") {
        if (message.payload.pageCursor === undefined)
          return respond(message, "viewer.snapshot", {
            ...snapshot,
            page: { ...snapshot.page, hasMore: true, nextCursor: "page-two" },
          });
        asked.push(performance.now() - started);
        return respond(
          message,
          "error",
          { code: "hub-busy", reason: "The lane is full" },
          503,
        );
      }
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      return message.payload.waitMs
        ? pending(signal)
        : respond(message, "viewer.batch", heartbeat);
    }),
  );
  try {
    viewer.setActive(true);
    await until(viewer, ({ phase }) => phase === "busy");
    await Bun.sleep(2_000);
    // At 500 ms, then 1 s, then 2 s: not four times a second.
    expect(asked.length).toBeGreaterThanOrEqual(2);
    expect(asked.length).toBeLessThanOrEqual(3);
  } finally {
    viewer.dispose();
  }
});
