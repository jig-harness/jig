import { expect, test } from "bun:test";
import { attachServiceWorker, type WorkerGlobalLike } from "../sw.ts";
import { resolvePushClickUrl } from "../sw-policy.ts";
import { useDocument } from "./dom.ts";
import { NOW } from "./fixtures.ts";
import { minute, setup } from "./health-case.ts";

useDocument();

test("Health shows GitHub token renewal status per owner and alerts on failure or dead timer", async () => {
  const view = setup({
    health: {
      tokenRenewals: [
        {
          ownerId: "10",
          owner: "example-org",
          state: "failed",
          checkedAtMs: NOW - 5 * minute,
          endsAtMs: NOW + 45 * minute,
          reason: "GitHub answered 403",
        },
        {
          ownerId: "20",
          owner: "other-org",
          state: "ok",
          checkedAtMs: NOW - 2 * minute,
          endsAtMs: NOW + 58 * minute,
          reason: null,
        },
      ],
    },
  });
  try {
    await view.settled();
    const text = view.text();
    expect(text).toContain("GitHub token renewal");
    expect(text).toContain("example-org");
    expect(text).toContain("Renewal failed");
    expect(text).toContain("GitHub answered 403");
    expect(text).toContain(new Date(NOW + 45 * minute).toISOString());
    expect(text).toContain("other-org");
    expect(text).toContain("Healthy");
    expect(
      view.fleet.root.querySelector(".health-alerts")?.textContent,
    ).toContain("example-org");

    view.change(
      {},
      {
        tokenRenewals: [
          {
            ownerId: "10",
            owner: "example-org",
            state: "stale",
            checkedAtMs: NOW - 36 * minute,
            endsAtMs: NOW + 24 * minute,
            reason: "Renewal timer has not run",
          },
        ],
      },
    );
    expect(view.text()).toContain("Timer silent");
    expect(view.text()).toContain("Renewal timer has not run");

    view.change(
      {},
      {
        tokenRenewals: [
          {
            ownerId: "10",
            owner: "example-org",
            state: "ok",
            checkedAtMs: NOW,
            endsAtMs: NOW + 60 * minute,
            reason: null,
          },
        ],
      },
    );
    expect(
      view.fleet.root.querySelector(".health-alerts")?.textContent ?? "",
    ).not.toContain("example-org");
  } finally {
    view.fleet.dispose();
  }
});

test("service worker renders lock-screen-safe token renewal alarm and all-clear notices to Health", async () => {
  expect(resolvePushClickUrl("/#health", "https://relay.example")).toBe(
    "https://relay.example/#health",
  );
  const listeners = new Map<string, (event: unknown) => void>();
  const shown: Array<{ title: string; options?: Record<string, unknown> }> = [];
  const worker: WorkerGlobalLike = {
    location: { origin: "https://relay.example" },
    caches: {
      open: async () => ({ put: async () => undefined }),
      match: async () => undefined,
      has: async () => false,
      keys: async () => [],
      delete: async () => false,
    },
    clients: { claim: async () => undefined },
    registration: {
      showNotification: async (title, options) => {
        shown.push({ title, options: options as Record<string, unknown> });
      },
    },
    skipWaiting: async () => undefined,
    fetch: async () => new Response(""),
    addEventListener: ((type: string, listener: (event: unknown) => void) => {
      listeners.set(type, listener);
    }) as WorkerGlobalLike["addEventListener"],
  };
  attachServiceWorker(worker, "jig-relay-test");
  const push = listeners.get("push");
  expect(push).toBeDefined();

  const waitPromises: Promise<unknown>[] = [];
  const fire = (payload: Record<string, unknown>) => {
    push?.({
      data: { json: () => payload },
      waitUntil: (promise: Promise<unknown>) => waitPromises.push(promise),
    });
  };

  fire({
    v: 1,
    kind: "token-renewal",
    alert: "alarm",
    title: "ignored",
    body: "ignored",
    tag: "token-alarm-1",
    path: "/#health",
  });
  fire({
    v: 1,
    kind: "token-renewal",
    alert: "clear",
    title: "ignored",
    body: "ignored",
    tag: "token-clear-1",
    path: "/#health",
  });
  await Promise.all(waitPromises);
  expect(shown).toEqual([
    {
      title: "GitHub token renewal alarm",
      options: {
        body: "Open Relay Health to check token renewal.",
        tag: "token-alarm-1",
        icon: "/icon-192.png",
        badge: "/icon-192.png",
        data: { path: "/#health" },
      },
    },
    {
      title: "GitHub token renewal recovered",
      options: {
        body: "GitHub token renewal is working again.",
        tag: "token-clear-1",
        icon: "/icon-192.png",
        badge: "/icon-192.png",
        data: { path: "/#health" },
      },
    },
  ]);
});
