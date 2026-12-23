import { expect, setSystemTime, spyOn, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { ViewKeep } from "../kept-start.ts";
import { LiveViewer } from "../live-viewer.ts";
import { mergeStatus } from "../merge-evidence.ts";
import { ViewerProtocol } from "../protocol.ts";
import type { KeptView } from "../view-store.ts";
import { browser } from "./binding.ts";
import { heartbeat, hello, NOW, ready, scope, snapshot } from "./fixtures.ts";
import { mine, peer, shared } from "./health-case.ts";
import {
  fixture,
  type Message,
  pending,
  respond,
  until,
} from "./live-viewer-fixture.ts";

const other: ViewerRowUpdate = {
  ...ready,
  workId: "w8",
  prNumber: 8,
  title: "Another pull request",
  updatedAtMs: NOW - 1,
};

function keptList(principalId = hello.principalId): KeptView {
  return {
    scope: {
      instanceId: hello.instanceId,
      principalId,
      grantRevision: hello.grantRevision,
      scopeDigest: hello.scopeDigest,
      grantExpiresAtMs: hello.grantExpiresAtMs,
    },
    view: {
      cursor: "feed-kept",
      streamSeq: 15,
      rows: new Map([
        [ready.workId, ready],
        [other.workId, other],
      ]),
      inbox: new Map(),
      health: snapshot.health,
    },
    work: {
      identified: true,
      pages: (["mine", "everyone"] as const).map((whose) => ({
        group: "pulls",
        scope: whose,
        readAtMs: Date.now() - 60_000,
        page: {
          ...scope,
          items: whose === "mine" ? [ready] : [ready, other],
          page: snapshot.page,
          groupCounts: { active: 0, pulls: 2, queue: 0 },
        },
      })),
    },
    confirmedAtMs: Date.now() - 60_000,
    serverTimeMs: NOW - 60_000,
  };
}

function device(kept: KeptView | undefined) {
  const calls: string[] = [];
  const keptViews: KeptView[] = [];
  const keep: ViewKeep = {
    load: () => {
      calls.push("load");
      return Promise.resolve(kept);
    },
    keep: (view) => {
      calls.push("keep");
      keptViews.push(view);
    },
    flush: () => Promise.resolve(),
    clear: () => {
      calls.push("clear");
      return Promise.resolve();
    },
  };
  return { keep, calls, keptViews };
}

type Handle = (
  message: Message,
  signal: AbortSignal,
) => Promise<Response> | Response;

function viewerWith(kept: KeptView | undefined, handle: Handle) {
  const store = device(kept);
  const reads: Message[] = [];
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      reads.push(message);
      return handle(message, signal);
    }),
    undefined,
    store.keep,
  );
  return { viewer, reads, ...store };
}

test("a connected start waits for matching hello before showing saved work", async () => {
  const helloReply = Promise.withResolvers<void>();
  const { viewer, reads, keptViews } = viewerWith(
    keptList(),
    async (message, signal) => {
      if (message.kind === "viewer.hello") {
        await helloReply.promise;
        return respond(message, "viewer.hello", hello);
      }
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      if (message.payload.waitMs) return pending(signal);
      expect(message.payload.cursor).toBe("feed-kept");
      return respond(message, "viewer.batch", heartbeat);
    },
  );
  try {
    viewer.setActive(true);
    const restored = await until(viewer, (state) => state.dataVersion > 0);
    expect(restored.phase).toBe("connecting");
    expect(restored.view).toBeUndefined();
    expect(restored.keptWork).toBeUndefined();
    expect(restored.confirmedAtMs).toBeUndefined();
    expect(restored.kept).toBe(false);
    helloReply.resolve();
    const shown = await until(viewer, (state) => state.view !== undefined);
    expect(shown.phase).toBe("catching-up");
    expect(shown.kept).toBe(true);
    expect(shown.current).toBe(false);
    expect(shown.authority?.principalId).toBe(hello.principalId);
    expect(shown.view?.rows.size).toBe(2);
    expect(shown.keptWork?.pages.map(({ scope }) => scope)).toEqual([
      "mine",
      "everyone",
    ]);
    // Kept evidence never says a pull request may merge now.
    for (const row of shown.view?.rows.values() ?? [])
      expect(mergeStatus(row, shown.now)).not.toBe("ready");
    const live = await until(viewer, (state) => state.phase === "live");
    expect(reads.some((read) => read.kind === "viewer.snapshot")).toBe(false);
    expect(live.kept).toBe(false);
    expect(live.view?.rows.get(ready.workId)).toEqual(ready);
    expect(mergeStatus(live.view?.rows.get(ready.workId) ?? ready, NOW)).toBe(
      "ready",
    );
    expect(keptViews.at(-1)?.view.cursor).toBe(heartbeat.cursor ?? "");
    expect(keptViews.at(-1)?.scope.principalId).toBe(hello.principalId);
  } finally {
    viewer.dispose();
  }
});

for (const supported of [true, false]) {
  test(`a saved roster is replaced when active-feed support changes to ${supported}`, async () => {
    const saved = keptList();
    const { viewer, reads, keptViews } = viewerWith(
      { ...saved, view: { ...saved.view, activeWork: !supported } } as KeptView,
      (message, signal) => {
        if (message.kind === "viewer.hello") {
          const reply = respond(message, "viewer.hello", hello);
          if (supported) reply.headers.set("x-jig-active-work", "1");
          return reply;
        }
        if (message.kind === "viewer.snapshot") {
          const reply = respond(message, "viewer.snapshot", snapshot);
          if (supported) reply.headers.set("x-jig-active-work", "1");
          return reply;
        }
        if (message.kind !== "viewer.changes")
          throw new Error("Unexpected read");
        return message.payload.waitMs
          ? pending(signal)
          : respond(message, "viewer.batch", heartbeat);
      },
    );
    try {
      viewer.setActive(true);
      await until(viewer, (state) => state.phase === "live");
      expect(reads.slice(0, 3).map(({ kind }) => kind)).toEqual([
        "viewer.hello",
        "viewer.snapshot",
        "viewer.changes",
      ]);
      expect(keptViews.at(-1)?.view.rows.size).toBe(1);
      expect(Boolean(keptViews.at(-1)?.view.activeWork)).toBe(supported);
    } finally {
      viewer.dispose();
    }
  });
}

test("a hub reply without an active-work acknowledgement stays in the full-roster mode", async () => {
  const { viewer, keptViews } = viewerWith(undefined, (message, signal) => {
    if (message.kind === "viewer.hello") {
      const reply = respond(message, "viewer.hello", hello);
      reply.headers.set("x-jig-active-work", "1");
      return reply;
    }
    if (message.kind === "viewer.snapshot")
      return respond(message, "viewer.snapshot", snapshot);
    if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
    return message.payload.waitMs
      ? pending(signal)
      : respond(message, "viewer.batch", heartbeat);
  });
  try {
    viewer.setActive(true);
    await until(viewer, (state) => state.phase === "live");
    expect(keptViews.at(-1)?.view.activeWork).toBeUndefined();
  } finally {
    viewer.dispose();
  }
});

test("a current single-page active snapshot becomes live while the watch is waiting", async () => {
  const { viewer } = viewerWith(undefined, (message, signal) => {
    if (message.kind === "viewer.changes") return pending(signal);
    if (message.kind !== "viewer.hello" && message.kind !== "viewer.snapshot")
      throw new Error("Unexpected read");
    const reply = respond(
      message,
      message.kind,
      message.kind === "viewer.hello" ? hello : snapshot,
    );
    reply.headers.set(
      "x-jig-active-work",
      message.kind === "viewer.hello" ? "1" : "current",
    );
    return reply;
  });
  try {
    viewer.setActive(true);
    const live = await until(viewer, (state) => state.phase === "live");
    expect(live.current).toBe(true);
    expect(live.view?.rows.has(ready.workId)).toBe(true);
  } finally {
    viewer.dispose();
  }
});

test("the offline start restores rows but cannot send an action", async () => {
  const { viewer, reads } = viewerWith(keptList(), () => {
    throw new Error("Offline startup must not call the Hub");
  });
  try {
    viewer.setActive(false, { offline: true });
    const state = await until(viewer, (next) => next.kept === true);
    expect(state.phase).toBe("offline");
    expect(state.confirmedAtMs).toBeDefined();
    await expect(
      viewer.pushUnsubscribe({}, new AbortController().signal),
    ).rejects.toMatchObject({ code: "csrf-failed" });
    expect(reads).toEqual([]);
  } finally {
    viewer.dispose();
  }
});

test("going online again hides the saved list until the new hello", async () => {
  let hellos = 0;
  const { viewer } = viewerWith(keptList(), (message, signal) => {
    if (message.kind === "viewer.hello" && ++hellos === 1)
      return respond(message, "viewer.hello", hello);
    return pending(signal);
  });
  try {
    viewer.setActive(true);
    await until(viewer, (state) => state.kept === true);
    viewer.setActive(false, { offline: true });
    expect(viewer.state.view?.rows.size).toBe(2);
    expect(viewer.state.keptWork?.pages.length).toBe(2);

    viewer.setActive(true);
    expect(hellos).toBe(2);
    expect(viewer.state.phase).toBe("connecting");
    expect(viewer.state.view).toBeUndefined();
    expect(viewer.state.keptWork).toBeUndefined();
    expect(viewer.state.confirmedAtMs).toBeUndefined();
  } finally {
    viewer.dispose();
  }
});

test("a feed that fails hides the saved list again until the next hello", async () => {
  let hellos = 0;
  const { viewer } = viewerWith(keptList(), (message, signal) => {
    if (message.kind !== "viewer.hello")
      return Promise.reject(new TypeError("Feed cut off"));
    hellos += 1;
    return hellos === 1
      ? respond(message, "viewer.hello", hello)
      : pending(signal);
  });
  try {
    viewer.setActive(true);
    const failed = await until(viewer, (state) => state.phase === "offline");
    expect(failed.view?.rows.size).toBe(2);
    expect(failed.keptWork?.pages.length).toBe(2);

    const asking = await until(viewer, (state) => state.withheld === true);
    expect(asking.phase).toBe("offline");
    expect(asking.view).toBeUndefined();
    expect(asking.keptWork).toBeUndefined();
    expect(asking.kept).toBe(false);
    expect(asking.confirmedAtMs).toBeUndefined();
    expect(hellos).toBe(2);
  } finally {
    viewer.dispose();
  }
});

test("a hello that reaches nothing shows the saved list until the next try", async () => {
  let hellos = 0;
  const { viewer } = viewerWith(keptList(), (message, signal) => {
    if (message.kind !== "viewer.hello") throw new Error("Unexpected read");
    hellos += 1;
    return hellos === 2
      ? pending(signal)
      : Promise.reject(new TypeError("Failed to fetch"));
  });
  try {
    viewer.setActive(true);
    const shown = await until(viewer, (state) => state.view !== undefined);
    expect(shown.phase).toBe("offline");
    expect(shown.kept).toBe(true);
    expect(shown.current).toBe(false);
    expect(shown.confirmedAtMs).toBeDefined();
    expect(shown.view?.rows.size).toBe(2);
    expect(shown.keptWork?.pages.length).toBe(2);

    // Someone may answer this one, for whoever is signed in now.
    const asking = await until(viewer, (state) => state.withheld === true);
    expect(hellos).toBe(2);
    expect(asking.view).toBeUndefined();
    expect(asking.keptWork).toBeUndefined();
    expect(asking.confirmedAtMs).toBeUndefined();

    viewer.setActive(false);
    viewer.setActive(true);
    expect(viewer.state.view).toBeUndefined();
    await until(viewer, (state) => state.view !== undefined);
    expect(hellos).toBe(3);
  } finally {
    viewer.dispose();
  }
});

for (const [what, answer] of [
  ["a gateway error", () => new Response("Bad gateway", { status: 502 })],
  [
    "a Hub that is busy",
    (message: Message) =>
      respond(message, "error", { code: "hub-busy", reason: "Busy" }, 503),
  ],
  [
    "an answer cut off after it began",
    () =>
      new Response(
        new ReadableStream({
          pull: (body) => body.error(new TypeError("Connection lost")),
        }),
      ),
  ],
  [
    "no answer in time",
    () => Promise.reject(new DOMException("Too slow", "TimeoutError")),
  ],
] as const)
  test(`${what} to hello keeps the saved list hidden`, async () => {
    const { viewer } = viewerWith(keptList(), (message) => answer(message));
    const shown: boolean[] = [];
    try {
      viewer.subscribe(({ view, keptWork }) =>
        shown.push(view !== undefined || keptWork !== undefined),
      );
      viewer.setActive(true);
      const failed = await until(
        viewer,
        ({ problem, dataVersion }) => problem !== undefined && dataVersion > 0,
      );
      expect(["offline", "busy"]).toContain(failed.phase);
      expect(failed.withheld).toBe(true);
      expect(shown).not.toContain(true);
    } finally {
      viewer.dispose();
    }
  });

test("a gateway that redirects hello to its sign-in keeps the saved list hidden", async () => {
  // As a browser does it: "error" fails like no network, "manual" says so.
  using fetched = spyOn(globalThis, "fetch").mockImplementation(((
    _path: string,
    init?: RequestInit,
  ) => {
    if (init?.redirect !== "manual")
      return Promise.reject(new TypeError("Failed to fetch"));
    const redirect = new Response(null);
    Object.defineProperty(redirect, "type", { value: "opaqueredirect" });
    return Promise.resolve(redirect);
  }) as typeof fetch);
  const { keep } = device(keptList());
  const viewer = new LiveViewer(new ViewerProtocol(browser), undefined, keep);
  try {
    viewer.setActive(true);
    const failed = await until(
      viewer,
      ({ problem, dataVersion }) => problem !== undefined && dataVersion > 0,
    );
    expect(fetched).toHaveBeenCalled();
    expect(failed.phase).toBe("offline");
    expect(failed.withheld).toBe(true);
    expect(failed.view).toBeUndefined();
  } finally {
    viewer.dispose();
  }
});

test("another person's kept list is dropped before anything is read", async () => {
  const { viewer, calls } = viewerWith(
    keptList("someone-else"),
    (message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot")
        return respond(message, "viewer.snapshot", snapshot);
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      if (message.payload.waitMs) return pending(signal);
      expect(message.payload.cursor).toBe(snapshot.cursor);
      return respond(message, "viewer.batch", heartbeat);
    },
  );
  const shown: number[] = [];
  try {
    viewer.subscribe(({ view, keptWork }) => {
      shown.push(
        Number(view?.rows.has(other.workId) === true),
        keptWork?.pages.length ?? 0,
      );
    });
    const epoch = viewer.state.scopeEpoch;
    viewer.setActive(true);
    const live = await until(viewer, (state) => state.phase === "live");
    expect(live.scopeEpoch).toBeGreaterThan(epoch);
    expect(live.view?.rows.has(other.workId)).toBe(false);
    expect(Math.max(...shown)).toBe(0);
    expect(calls).toContain("clear");
  } finally {
    viewer.dispose();
  }
});

test("an expired cursor keeps the old rows as old until the new snapshot is whole", async () => {
  const held: ViewerRowUpdate = {
    ...ready,
    evidenceRevision: 12,
    updatedAtMs: NOW + 5,
    blockerKinds: ["hold"],
  };
  const snapshotReply = Promise.withResolvers<void>();
  const { viewer } = viewerWith(keptList(), async (message, signal) => {
    if (message.kind === "viewer.hello")
      return respond(message, "viewer.hello", hello);
    if (message.kind === "viewer.snapshot") {
      await snapshotReply.promise;
      return respond(message, "viewer.snapshot", { ...snapshot, rows: [held] });
    }
    if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
    if (message.payload.cursor === "feed-kept")
      return respond(message, "viewer.batch", {
        ...heartbeat,
        cursor: null,
        streamSeq: NOW,
        reset: true,
        scopeInvalidation: { reason: "cursor-expired" },
      });
    if (message.payload.waitMs) return pending(signal);
    return respond(message, "viewer.batch", heartbeat);
  });
  try {
    viewer.setActive(true);
    const waiting = await until(
      viewer,
      (state) => state.authority !== undefined && state.phase === "catching-up",
    );
    expect(waiting.view?.rows.size).toBe(2);
    expect(waiting.current).toBe(false);
    expect(waiting.confirmedAtMs).toBeDefined();
    for (const row of waiting.view?.rows.values() ?? [])
      expect(mergeStatus(row, waiting.now)).not.toBe("ready");
    snapshotReply.resolve();
    const live = await until(viewer, (state) => state.phase === "live");
    // Deleted while away, and held while away.
    expect(live.view?.rows.has(other.workId)).toBe(false);
    expect(
      mergeStatus(live.view?.rows.get(ready.workId) ?? ready, live.now),
    ).toBe("blocked");
  } finally {
    viewer.dispose();
  }
});

test("a row removed while away is gone once the Hub says what changed", async () => {
  const { viewer } = viewerWith(keptList(), (message, signal) => {
    if (message.kind === "viewer.hello")
      return respond(message, "viewer.hello", hello);
    if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
    if (message.payload.cursor === "feed-kept")
      return respond(message, "viewer.batch", {
        ...heartbeat,
        streamSeq: 21,
        cursor: "feed-next",
        removals: [other.workId],
      });
    if (message.payload.waitMs) return pending(signal);
    return respond(message, "viewer.batch", {
      ...heartbeat,
      streamSeq: 21,
      cursor: "feed-next",
    });
  });
  try {
    viewer.setActive(true);
    const live = await until(viewer, (state) => state.phase === "live");
    expect([...(live.view?.rows.keys() ?? [])]).toEqual([ready.workId]);
  } finally {
    viewer.dispose();
  }
});

test("a snapshot stopped in the middle goes on from the page it reached, and shows the first page meanwhile", async () => {
  const pagesAsked: (string | undefined)[] = [];
  let failed = false;
  const firstPage = {
    ...snapshot,
    rows: [other],
    page: {
      ...snapshot.page,
      hasMore: true,
      nextCursor: "page-2",
      totalEstimate: 2,
    },
  };
  const { viewer } = viewerWith(undefined, (message, signal) => {
    if (message.kind === "viewer.hello")
      return respond(message, "viewer.hello", hello);
    if (message.kind === "viewer.snapshot") {
      pagesAsked.push(message.payload.pageCursor);
      if (message.payload.pageCursor === undefined)
        return respond(message, "viewer.snapshot", firstPage);
      if (!failed) {
        failed = true;
        return Promise.reject(new TypeError("The phone slept"));
      }
      return respond(message, "viewer.snapshot", {
        ...snapshot,
        page: { ...snapshot.page, totalEstimate: 2 },
      });
    }
    if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
    if (message.payload.waitMs) return pending(signal);
    return respond(message, "viewer.batch", heartbeat);
  });
  try {
    viewer.setActive(true);
    const partial = await until(viewer, (state) => state.view !== undefined);
    expect([...(partial.view?.rows.keys() ?? [])]).toEqual([other.workId]);
    expect(partial.phase).toBe("catching-up");
    expect(partial.progress).toEqual({ received: 1, total: 2 });
    const live = await until(viewer, (state) => state.phase === "live");
    expect(pagesAsked).toEqual([undefined, "page-2", "page-2"]);
    expect(live.view?.rows.size).toBe(2);
    expect(live.progress).toBeUndefined();
  } finally {
    viewer.dispose();
  }
});

test("lost authority removes the kept list from the device", async () => {
  const { viewer, calls } = viewerWith(keptList(), (message) => {
    if (message.kind === "viewer.hello")
      return respond(message, "viewer.hello", hello);
    return respond(
      message,
      "error",
      { code: "unauthorized", reason: "The browser session has ended." },
      401,
    );
  });
  try {
    viewer.setActive(true);
    const signedOut = await until(
      viewer,
      (state) => calls.includes("clear") && !state.view,
    );
    expect(signedOut.problem).toContain("Sign in at your access gateway.");
  } finally {
    viewer.dispose();
  }
});

test("after a sign-out the page keeps nothing more on the device", async () => {
  const { viewer, calls } = viewerWith(undefined, (message, signal) => {
    if (message.kind === "viewer.hello")
      return respond(message, "viewer.hello", hello);
    if (message.kind === "viewer.snapshot")
      return respond(message, "viewer.snapshot", snapshot);
    if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
    if (message.payload.waitMs) return pending(signal);
    return respond(message, "viewer.batch", heartbeat);
  });
  try {
    await viewer.forgetDevice(true);
    viewer.setActive(true);
    await until(viewer, (state) => state.phase === "live");
    expect(calls).toEqual(["clear"]);
  } finally {
    viewer.dispose();
  }
});

test("a kept list still being read at a sign-out never shows", async () => {
  let read: (kept: KeptView) => void = () => undefined;
  const keep: ViewKeep = {
    load: () => new Promise<KeptView>((resolve) => (read = resolve)),
    keep: () => undefined,
    flush: () => Promise.resolve(),
    clear: () => Promise.resolve(),
  };
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello") return pending(signal);
      throw new Error("Unexpected read");
    }),
    undefined,
    keep,
  );
  const shown: number[] = [];
  viewer.subscribe(({ view }) => shown.push(view?.rows.size ?? 0));
  try {
    viewer.setActive(true);
    await viewer.forgetDevice(true);
    read(keptList());
    await Bun.sleep(0);
    expect(Math.max(...shown)).toBe(0);
  } finally {
    viewer.dispose();
  }
});

test("a page hidden while a refused page waits stays offline", async () => {
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot") {
        if (message.payload.pageCursor === "2")
          return respond(
            message,
            "error",
            { code: "rate-limited", reason: "Too many reads", retryMs: 60_000 },
            429,
          );
        return respond(message, "viewer.snapshot", {
          ...snapshot,
          page: { ...snapshot.page, hasMore: true, nextCursor: "2" },
        });
      }
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      if (message.payload.waitMs) return pending(signal);
      return respond(message, "viewer.batch", heartbeat);
    }),
  );
  try {
    viewer.setActive(true);
    await until(viewer, ({ phase }) => phase === "busy");
    const after: string[] = [];
    viewer.subscribe(({ phase }) => after.push(phase));
    viewer.setActive(false);
    // The aborted wait ends at once; one turn of the event loop lets it go on.
    await Bun.sleep(0);
    expect(after.at(-1)).toBe("offline");
    expect(after).not.toContain("catching-up");
  } finally {
    viewer.dispose();
  }
});

test("a kept list whose grant ends while offline goes", async () => {
  const kept = keptList();
  const ending = {
    ...kept,
    scope: { ...kept.scope, grantExpiresAtMs: NOW + 50 },
  };
  const { viewer } = viewerWith(ending, (message, signal) => {
    if (message.kind === "viewer.hello") return pending(signal);
    throw new Error("Unexpected read");
  });
  try {
    viewer.setActive(false, { offline: true });
    await until(viewer, (state) => state.kept === true);
    const gone = await until(viewer, (state) => state.view === undefined);
    expect(gone.kept).toBeFalsy();
    expect(gone.problem).toContain("Sign in at your access gateway.");
  } finally {
    viewer.dispose();
  }
});

test("a clock set back does not keep a kept list past its grant", async () => {
  const kept = keptList();
  const ending = {
    ...kept,
    scope: { ...kept.scope, grantExpiresAtMs: NOW + 50 },
  };
  const { viewer } = viewerWith(ending, (message, signal) => {
    if (message.kind === "viewer.hello") return pending(signal);
    throw new Error("Unexpected read");
  });
  try {
    viewer.setActive(false, { offline: true });
    await until(viewer, (state) => state.kept === true);
    setSystemTime(new Date(Date.now() - 3_600_000));
    await until(viewer, (state) => state.view === undefined);
  } finally {
    setSystemTime();
    viewer.dispose();
  }
});

test("a phone that slept past the grant does not show the kept list on waking", async () => {
  const kept = keptList();
  const later = {
    ...kept,
    scope: { ...kept.scope, grantExpiresAtMs: NOW + 3_600_000 },
  };
  const { viewer } = viewerWith(later, (message, signal) => {
    if (message.kind === "viewer.hello") return pending(signal);
    throw new Error("Unexpected read");
  });
  try {
    viewer.setActive(false, { offline: true });
    await until(viewer, (state) => state.kept === true);
    // Its own clock went on through the sleep; the page's paused.
    setSystemTime(new Date(Date.now() + 2 * 3_600_000));
    await until(viewer, (state) => state.view === undefined);
  } finally {
    setSystemTime();
    viewer.dispose();
  }
});

test("forgetting the device takes a kept list off the screen offline", async () => {
  const { viewer } = viewerWith(keptList(), (message, signal) => {
    if (message.kind === "viewer.hello") return pending(signal);
    throw new Error("Unexpected read");
  });
  try {
    viewer.setActive(false, { offline: true });
    await until(viewer, (state) => state.kept === true);
    await viewer.forgetDevice();
    expect(viewer.state.view).toBeUndefined();
    expect(viewer.state.kept).toBeFalsy();
  } finally {
    viewer.dispose();
  }
});

test("an unreadable answer to the kept cursor ends it for a new snapshot", async () => {
  const { viewer, reads } = viewerWith(keptList(), (message, signal) => {
    if (message.kind === "viewer.hello")
      return respond(message, "viewer.hello", hello);
    if (message.kind === "viewer.snapshot")
      return respond(message, "viewer.snapshot", snapshot);
    if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
    if (message.payload.cursor === "feed-kept") return new Response("{}");
    if (message.payload.waitMs) return pending(signal);
    return respond(message, "viewer.batch", heartbeat);
  });
  try {
    viewer.setActive(true);
    const live = await until(viewer, (state) => state.phase === "live");
    expect(live.kept).toBe(false);
    expect([...(live.view?.rows.keys() ?? [])]).toEqual([ready.workId]);
    expect(reads.filter((read) => read.kind === "viewer.snapshot").length).toBe(
      1,
    );
  } finally {
    viewer.dispose();
  }
});

test("the device keeps of Health what the person may see now, and no right", async () => {
  const keptHosts = async (grant: Partial<typeof hello>) => {
    const { viewer, keptViews } = viewerWith(undefined, (message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", { ...hello, ...grant });
      if (message.kind === "viewer.snapshot")
        return respond(message, "viewer.snapshot", {
          ...snapshot,
          health: { ...snapshot.health, hosts: [mine, shared, peer] },
        });
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      if (message.payload.waitMs) return pending(signal);
      return respond(message, "viewer.batch", heartbeat);
    });
    try {
      viewer.setActive(true);
      await until(viewer, (state) => state.phase === "live");
      const last = keptViews.at(-1);
      if (!last) throw new Error("Nothing was kept");
      expect(JSON.stringify(last.scope)).not.toMatch(/capabilit|fleet/i);
      return last.view.health.hosts?.map(({ displayName }) => displayName);
    } finally {
      viewer.dispose();
    }
  };
  const health: typeof hello.capabilities = ["work.read", "health.read"];
  expect(await keptHosts({ capabilities: health, fleetScope: "all" })).toEqual([
    mine.displayName,
    shared.displayName,
    peer.displayName,
  ]);
  expect(
    await keptHosts({ capabilities: health, fleetScope: "owned" }),
  ).toEqual([mine.displayName, shared.displayName]);
  expect(await keptHosts({ capabilities: health, fleetScope: "none" })).toEqual(
    [],
  );
  expect(
    await keptHosts({ capabilities: ["work.read"], fleetScope: "all" }),
  ).toBeUndefined();
});
