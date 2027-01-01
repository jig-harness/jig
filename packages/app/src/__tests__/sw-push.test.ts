// Scope: adversarial unit tests for the service worker's `push` and
// `notificationclick` handlers — verifying strict payload parsing, app-badge
// updates, read-only same-origin click navigation, and rejection of external
// or malformed click targets.
import { describe, expect, test } from "bun:test";
import { resolvePushClickUrl } from "../sw-policy.ts";
import { attachServiceWorker, type WorkerGlobalLike } from "../sw.ts";

const ORIGIN = "https://hub.example.ts.net";

function makePushWorker(
  options: {
    clients?: {
      url: string;
      focus(): Promise<unknown>;
      navigate?(url: string): Promise<unknown>;
    }[];
  } = {},
) {
  const listeners = new Map<string, ((event: unknown) => void)[]>();
  const shown: { title: string; options: unknown }[] = [];
  const badgeCalls: (number | "clear")[] = [];
  const openedUrls: string[] = [];
  const fetchCalls: string[] = [];
  const existingClients = options.clients ?? [];

  const worker: WorkerGlobalLike = {
    location: { origin: ORIGIN },
    caches: {
      open: async () => ({ put: async () => undefined }),
      match: async () => undefined,
      has: async () => false,
      keys: async () => [],
      delete: async () => true,
    },
    clients: {
      claim: async () => undefined,
      matchAll: async () => existingClients,
      openWindow: async (url: string) => {
        openedUrls.push(url);
        return null;
      },
    },
    registration: {
      showNotification: async (title, opts) => {
        shown.push({ title, options: opts });
      },
    },
    navigator: {
      setAppBadge: async (count) => {
        badgeCalls.push(count ?? 0);
      },
      clearAppBadge: async () => {
        badgeCalls.push("clear");
      },
    },
    skipWaiting: async () => undefined,
    fetch: async (request) => {
      fetchCalls.push(request.url);
      return new Response("unexpected", { status: 500 });
    },
    addEventListener(type: string, listener: (event: never) => void) {
      const list = listeners.get(type) ?? [];
      list.push(listener as (event: unknown) => void);
      listeners.set(type, list);
    },
  };

  attachServiceWorker(worker, "jig-relay-test");

  return {
    shown,
    badgeCalls,
    openedUrls,
    fetchCalls,
    async dispatch(type: string, event: Record<string, unknown>) {
      const pending: Promise<unknown>[] = [];
      const full = {
        ...event,
        waitUntil(promise: Promise<unknown>) {
          pending.push(promise);
        },
      };
      for (const listener of listeners.get(type) ?? []) listener(full);
      await Promise.all(pending);
    },
  };
}

describe("service worker push handler", () => {
  test("displays validated notice, keeps path safe, and updates app badge", async () => {
    const sw = makePushWorker();
    await sw.dispatch("push", {
      data: {
        json: () => ({
          v: 1,
          kind: "pr-ready",
          title: "Private repository title",
          body: "Private pull request comment",
          tag: "pr-ready:abc123",
          path: "/#merge/work_1",
          readyCount: 4,
        }),
      },
    });
    expect(sw.shown).toEqual([
      {
        title: "Ready to merge",
        options: {
          body: "Open Jig to review.",
          tag: "pr-ready:abc123",
          icon: "/icon-192.png",
          badge: "/icon-192.png",
          data: { path: "/#merge/work_1" },
        },
      },
    ]);
    expect(sw.badgeCalls).toEqual([4]);
    expect(sw.fetchCalls).toEqual([]);

    // readyCount 0 clears the app badge
    await sw.dispatch("push", {
      data: {
        text: () =>
          JSON.stringify({
            v: 1,
            kind: "need-parked",
            title: "Decision waiting",
            body: "A decision waits for you.",
            tag: "need-parked:def456",
            path: "/#inbox",
            readyCount: 0,
          }),
      },
    });
    expect(sw.badgeCalls).toEqual([4, "clear"]);
  });

  test("says how many questions wait in its own words, and nothing that the notice brings", async () => {
    for (const [questions, title, body] of [
      [{ count: 3, late: false }, "3 questions wait", "Open Jig to read them."],
      [{ count: 1, late: false }, "1 question waits", "Open Jig to read it."],
      [
        { count: 1, late: true },
        "1 question waits past its time",
        "Nothing was chosen for you. Open Jig to read it.",
      ],
      [undefined, "Questions wait for you", "Open Jig to read them."],
    ] as const) {
      const sw = makePushWorker();
      await sw.dispatch("push", {
        data: {
          json: () => ({
            v: 1,
            kind: "topic-questions",
            title: "A topic's secret title",
            body: "Which way?",
            tag: "questions:1",
            path: "/#inbox?tab=decisions",
            ...(questions ? { questions } : {}),
          }),
        },
      });
      expect(sw.shown).toMatchObject([
        { title, options: { body, data: { path: "/#inbox?tab=decisions" } } },
      ]);
      await sw.dispatch("notificationclick", {
        notification: {
          data: { path: "/#inbox?tab=decisions" },
          close: () => undefined,
        },
      });
      expect(sw.openedUrls).toEqual([`${ORIGIN}/#inbox?tab=decisions`]);
      expect(sw.fetchCalls).toEqual([]);
    }
  });

  test("says how many tasks wait, and leads to the tasks", async () => {
    for (const [questions, title, body] of [
      [
        { count: 2, late: false },
        "2 tasks wait for you",
        "Open Jig to read them.",
      ],
      [
        { count: 1, late: true },
        "1 task waits for you past its time",
        "Open Jig to read it.",
      ],
    ] as const) {
      const sw = makePushWorker();
      const path = "/#inbox?tab=tasks";
      await sw.dispatch("push", {
        data: {
          json: () => ({
            v: 1,
            kind: "topic-questions",
            title: "A task's secret title",
            body: "Its first step",
            tag: "questions:1",
            path,
            questions,
          }),
        },
      });
      expect(sw.shown).toMatchObject([
        { title, options: { body, data: { path } } },
      ]);
      await sw.dispatch("notificationclick", {
        notification: { data: { path }, close: () => undefined },
      });
      expect(sw.openedUrls).toEqual([`${ORIGIN}${path}`]);
    }
  });

  test("passes the same replacement tag to the browser on a replay", async () => {
    const sw = makePushWorker();
    const payload = {
      v: 1,
      kind: "pr-ready",
      title: "Ready to merge",
      body: "Open Jig to review.",
      tag: "pr-ready:abc123",
      path: "/#merge/work_1",
    };

    for (const tag of [payload.tag, payload.tag, "pr-ready:def456"]) {
      await sw.dispatch("push", {
        data: { json: () => ({ ...payload, tag }) },
      });
    }

    expect(sw.shown.map(({ options }) => options)).toEqual([
      expect.objectContaining({ tag: payload.tag }),
      expect.objectContaining({ tag: payload.tag }),
      expect.objectContaining({ tag: "pr-ready:def456" }),
    ]);
  });

  test("ignores malformed, non-JSON, or unsafe push payloads without throwing", async () => {
    const sw = makePushWorker();
    await sw.dispatch("push", { data: null });
    await sw.dispatch("push", {
      data: {
        json: () => {
          throw new SyntaxError("bad json");
        },
      },
    });
    await sw.dispatch("push", {
      data: {
        json: () => ({
          v: 1,
          kind: "pr-ready",
          title: "Evil",
          body: "Redirect",
          tag: "t1",
          path: "https://evil.example/phish",
        }),
      },
    });
    await sw.dispatch("push", {
      data: {
        json: () => ({
          v: 1,
          kind: "pr-ready",
          title: "Evil",
          body: "Protocol-relative",
          tag: "t2",
          path: "//evil.example/phish",
        }),
      },
    });
    expect(sw.shown).toEqual([]);
    expect(sw.badgeCalls).toEqual([]);
    expect(sw.fetchCalls).toEqual([]);
  });
});

describe("service worker notificationclick handler", () => {
  test("opens only a validated same-origin path and never triggers any fetch or write", async () => {
    const sw = makePushWorker();
    let closed = false;
    await sw.dispatch("notificationclick", {
      notification: {
        data: { path: "/#merge/work_42" },
        close() {
          closed = true;
        },
      },
    });
    expect(closed).toBe(true);
    expect(sw.openedUrls).toEqual([`${ORIGIN}/#merge/work_42`]);
    expect(sw.fetchCalls).toEqual([]);
  });

  test("focuses and navigates an existing same-origin window instead of opening a duplicate", async () => {
    const navigated: string[] = [];
    let focused = false;
    const sw = makePushWorker({
      clients: [
        {
          url: "https://other.example.test/#work",
          focus: async () => {
            throw new Error("must not focus cross-origin client");
          },
        },
        {
          url: `${ORIGIN}/#work`,
          navigate: async (url: string) => {
            navigated.push(url);
          },
          focus: async () => {
            focused = true;
          },
        },
      ],
    });
    await sw.dispatch("notificationclick", {
      notification: {
        data: { path: "/#inbox" },
        close: () => undefined,
      },
    });
    expect(navigated).toEqual([`${ORIGIN}/#inbox`]);
    expect(focused).toBe(true);
    expect(sw.openedUrls).toEqual([]);
    expect(sw.fetchCalls).toEqual([]);
  });

  test("falls back to another navigable client or openWindow when an existing client cannot navigate or rejects", async () => {
    const sw1 = makePushWorker({
      clients: [
        {
          url: `${ORIGIN}/#work`,
          focus: async () => undefined,
          // no navigate() method on this client
        },
        {
          url: `${ORIGIN}/#merge`,
          navigate: async () => {
            throw new Error("navigate rejected");
          },
          focus: async () => undefined,
        },
      ],
    });
    await sw1.dispatch("notificationclick", {
      notification: {
        data: { path: "/#inbox" },
        close: () => undefined,
      },
    });
    expect(sw1.openedUrls).toEqual([`${ORIGIN}/#inbox`]);

    const navigated: string[] = [];
    let focused = false;
    const sw2 = makePushWorker({
      clients: [
        {
          url: `${ORIGIN}/#work`,
          navigate: async () => {
            throw new Error("stale client");
          },
          focus: async () => undefined,
        },
        {
          url: `${ORIGIN}/#merge`,
          navigate: async (url: string) => {
            navigated.push(url);
          },
          focus: async () => {
            focused = true;
          },
        },
      ],
    });
    await sw2.dispatch("notificationclick", {
      notification: {
        data: { path: "/#merge/work_9" },
        close: () => undefined,
      },
    });
    expect(navigated).toEqual([`${ORIGIN}/#merge/work_9`]);
    expect(focused).toBe(true);
    expect(sw2.openedUrls).toEqual([]);
  });

  test("rejects external origins, protocol-relative URLs, backslashes, scripts, and control characters", async () => {
    const hostileTargets = [
      "https://evil.example/steal",
      `${ORIGIN}/#work`,
      "/%2fother.example",
      "/%5cother.example",
      "/./#work",
      "/?token=untrusted",
      "/feed/work",
      "/#inbox?tab=decisions&then=other",
      "/#inbox?tab=tasks&then=other",
      "/#inbox?tab=other",
      {},
      "http://127.0.0.1/admin",
      "//evil.example/steal",
      "/\\evil.example/steal",
      "/#work/1\\..\\evil",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "/#work/1\r\nSet-Cookie: a=1",
      "",
      null,
      undefined,
      42,
    ];
    for (const target of hostileTargets) {
      expect(resolvePushClickUrl(target, ORIGIN)).toBe(`${ORIGIN}/`);
      const sw = makePushWorker();
      await sw.dispatch("notificationclick", {
        notification: {
          data: { path: target },
          close: () => undefined,
        },
      });
      expect(sw.openedUrls).toEqual([`${ORIGIN}/`]);
      expect(sw.fetchCalls).toEqual([]);
    }
  });
});
