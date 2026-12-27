// Scope: a page open on kept data empties at once when the person signs out in
// another tab of the same browser, before the Hub has answered it.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import type { ViewerInboxItem } from "@jig/protocol/contract";
import { CREDENTIALS_KEY } from "../credential-vault.ts";
import { endKeeping } from "../device-keep.ts";
import type { ViewKeep } from "../kept-start.ts";
import { LiveViewer } from "../live-viewer.ts";
import { mountRelay } from "../relay.ts";
import type { KeptView } from "../view-store.ts";
import { until, useDocument } from "./dom.ts";
import { hello, NOW, ready, snapshot } from "./fixtures.ts";
import { shared } from "./health-case.ts";
import { fixture, pending, respond } from "./live-viewer-fixture.ts";
import { newCredential, vaultFixture } from "./personal-fixtures.ts";

useDocument();

// What the whole page asks of the browser beside the document.
const extra = ["history", "localStorage", "navigator", "reportError"] as const;
const originals = extra.map(
  (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
);
let reported: unknown[] = [];
beforeEach(() => {
  reported = [];
  const values = {
    history: window.history,
    localStorage: window.localStorage,
    navigator: window.navigator,
    reportError: (error: unknown) => reported.push(error),
  };
  for (const name of extra)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value: values[name],
    });
});
afterEach(() => {
  for (const [name, original] of originals) {
    if (original) Object.defineProperty(globalThis, name, original);
    else Reflect.deleteProperty(globalThis, name);
  }
});

const question: ViewerInboxItem = {
  inboxId: "exhausted:issue:github.com:1001:23:1",
  workId: "issue:github.com:1001:23",
  repoId: ready.repoId,
  category: "budget-exhausted",
  summary: "No attempts remain: #23 · Retry billing job",
  createdAtMs: NOW - 120_000,
};

const kept = (): KeptView => ({
  scope: {
    instanceId: hello.instanceId,
    principalId: hello.principalId,
    grantRevision: hello.grantRevision,
    scopeDigest: hello.scopeDigest,
    grantExpiresAtMs: hello.grantExpiresAtMs,
  },
  view: {
    cursor: "feed-kept",
    streamSeq: 15,
    rows: new Map([[ready.workId, ready]]),
    inbox: new Map([[question.inboxId, question]]),
    health: { ...snapshot.health, hosts: [shared] },
  },
  work: {
    identified: true,
    pages: [
      {
        group: "pulls",
        scope: "mine",
        readAtMs: Date.now() - 60_000,
        page: {
          items: [ready],
          page: snapshot.page,
          groupCounts: { active: 0, pulls: 1, queue: 0, outsideProgress: 0 },
          grantRevision: hello.grantRevision,
          grantExpiresAtMs: hello.grantExpiresAtMs,
          scopeDigest: hello.scopeDigest,
          serverTimeMs: NOW - 60_000,
        },
      },
    ],
  },
  confirmedAtMs: Date.now() - 60_000,
  serverTimeMs: NOW - 60_000,
});

/** Signs out as another tab does: its mark, then the browser's word of it. */
function signOutInAnotherTab(): void {
  const before = new Map(Object.entries(localStorage));
  endKeeping(localStorage);
  const key = Object.keys(localStorage).find(
    (name) => localStorage.getItem(name) !== before.get(name),
  );
  if (!key) throw new Error("A sign-out left no mark");
  const event = new Event("storage");
  Object.defineProperties(event, {
    key: { value: key },
    storageArea: { value: localStorage },
  });
  window.dispatchEvent(event);
}

for (const [page, address, secret] of [
  ["Work", "#work?work=pulls", ready.title ?? ""],
  ["an open item", `#work/${encodeURIComponent(ready.workId)}`, "#7"],
  ["Inbox", "#inbox", "Retry billing job"],
  ["Health", "#health", shared.displayName],
] as const)
  test(`${page} drops what the device kept when another tab signs out`, async () => {
    location.hash = address;
    const root = document.createElement("div");
    document.body.append(root);
    let cleared = 0;
    let asked = 0;
    const keep: ViewKeep = {
      load: () => Promise.resolve(kept()),
      keep: () => undefined,
      flush: () => Promise.resolve(),
      clear: () => {
        cleared += 1;
        return Promise.resolve();
      },
    };
    const viewer = new LiveViewer(
      fixture((_message, signal) => {
        asked += 1;
        return pending(signal);
      }),
      undefined,
      keep,
    );
    const unmount = mountRelay(root, viewer);
    const text = () => root.textContent ?? "";
    try {
      viewer.setActive(false, { offline: true });
      await until(() => text().includes(secret));
      expect(text()).toMatch(/as of/i);
      const before = asked;
      signOutInAnotherTab();
      // At once: no wait stands between the sign-out and these lines.
      expect(viewer.state.view).toBeUndefined();
      expect(viewer.state.keptWork).toBeUndefined();
      expect(viewer.state.confirmedAtMs).toBeUndefined();
      expect(text()).not.toContain(secret);
      expect(text()).not.toMatch(/as of \w/i);
      expect(cleared).toBeGreaterThan(0);
      // The gateway may still take the old session, so the page does not read
      // that person's work again before somebody comes back to it.
      await Bun.sleep(50);
      expect(asked).toBe(before);
      document.dispatchEvent(new Event("visibilitychange"));
      await until(() => asked === before + 1);
      expect(reported).toEqual([]);
    } finally {
      unmount();
    }
  });

test("a device that wakes does not bring back a page signed out elsewhere", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  let asked = 0;
  const viewer = new LiveViewer(
    fixture((_message, signal) => {
      asked += 1;
      return pending(signal);
    }),
  );
  const unmount = mountRelay(root, viewer);
  try {
    await until(() => asked === 1);
    signOutInAnotherTab();
    // The page's next look at the clock, a second later, sees a sleep.
    setSystemTime(Date.now() + 60_000);
    await Bun.sleep(1_200);
    expect(asked).toBe(1);
    window.dispatchEvent(new Event("online"));
    await Bun.sleep(50);
    expect(asked).toBe(1);
    document.dispatchEvent(new Event("visibilitychange"));
    await until(() => asked === 2);
    // Somebody is back, so a sleep counts as any other again.
    setSystemTime(Date.now() + 60_000);
    await until(() => asked === 3, 1_500);
  } finally {
    setSystemTime();
    unmount();
  }
});

test("signing out in another tab clears the previous GitHub account from Account", async () => {
  const saved = vaultFixture({ phone: () => false });
  saved.vault.bind(hello);
  expect(await saved.vault.add(newCredential)).toBe(true);
  localStorage.setItem(
    CREDENTIALS_KEY,
    saved.storage.getItem(CREDENTIALS_KEY) ?? "",
  );
  location.hash = "#account";
  const root = document.createElement("div");
  document.body.append(root);
  const viewer = new LiveViewer(
    fixture((message, signal) =>
      message.kind === "viewer.hello"
        ? respond(message, "viewer.hello", hello)
        : pending(signal),
    ),
  );
  const unmount = mountRelay(root, viewer);
  try {
    await until(() => !!root.querySelector('[data-focus="Remove Person"]'));
    signOutInAnotherTab();
    expect(root.querySelector('[data-focus="Remove Person"]')).toBeNull();
  } finally {
    unmount();
    saved.vault.close();
  }
});
