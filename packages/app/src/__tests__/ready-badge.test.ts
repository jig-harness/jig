// Scope: unit tests for ReadyBadge tab-title and app-icon badge updates,
// cross-window BroadcastChannel synchronization, and stale-peer protection.
import { describe, expect, test } from "bun:test";
import { ReadyBadge } from "../ready-badge.ts";

function makeBadgeHub() {
  const channels: {
    listeners: ((event: { data: unknown }) => void)[];
    closed: boolean;
  }[] = [];
  const createChannel = () => {
    const entry = {
      listeners: [] as ((event: { data: unknown }) => void)[],
      closed: false,
    };
    channels.push(entry);
    return {
      postMessage(data: unknown) {
        for (const peer of channels) {
          if (peer === entry || peer.closed) continue;
          for (const listener of peer.listeners) listener({ data });
        }
      },
      addEventListener(
        _type: "message",
        listener: (event: { data: unknown }) => void,
      ) {
        entry.listeners.push(listener);
      },
      close() {
        entry.closed = true;
      },
    };
  };
  return {
    open(scope?: string) {
      const doc = { title: "Relay · Jig" };
      const calls: (number | "clear")[] = [];
      const badge = new ReadyBadge({
        doc,
        badgeHost: {
          async setAppBadge(n) {
            calls.push(n ?? 0);
          },
          async clearAppBadge() {
            calls.push("clear");
          },
        },
        createChannel,
      });
      if (scope !== undefined) badge.setScope(scope);
      return { doc, calls, badge };
    },
  };
}

describe("ReadyBadge", () => {
  test("updates page title and app icon badge, clears at zero, and stays consistent across two windows", () => {
    const hub = makeBadgeHub();
    const winA = hub.open("inst_1\0alice\0digest_1");
    const winB = hub.open("inst_1\0alice\0digest_1");

    winA.badge.update(3);
    expect(winA.doc.title).toBe("(3) Relay · Jig");
    expect(winB.doc.title).toBe("(3) Relay · Jig");
    expect(winA.calls).toEqual([3]);
    expect(winB.calls).toEqual([3]);

    // Clearing at zero in window B clears both windows.
    winB.badge.update(0);
    expect(winA.doc.title).toBe("Relay · Jig");
    expect(winB.doc.title).toBe("Relay · Jig");
    expect(winA.calls).toEqual([3, "clear"]);
    expect(winB.calls).toEqual([3, "clear"]);

    // Repeated explicit clear still forwards clearAppBadge so background SW
    // push counts are overwritten by live dashboard state.
    winA.badge.clear(false);
    expect(winA.calls).toEqual([3, "clear", "clear"]);

    // Peer messages from a different grant scope or after scope loss are ignored.
    winB.badge.setScope("inst_1\0bob\0digest_2");
    winA.badge.update(5);
    expect(winA.doc.title).toBe("(5) Relay · Jig");
    expect(winB.doc.title).toBe("Relay · Jig");

    winA.badge.setScope(undefined);
    expect(winA.doc.title).toBe("Relay · Jig");
    winB.badge.update(7);
    expect(winA.doc.title).toBe("Relay · Jig");

    winA.badge.dispose();
    winB.badge.dispose();
  });

  test("ignores unchanged local repaints, delayed transitions, and unversioned peer messages", () => {
    const hub = makeBadgeHub();
    const winA = hub.open("inst_1\0alice\0digest_1");
    const winB = hub.open("inst_1\0alice\0digest_1");

    // Both windows start at 0 ready as of Hub time 1000.
    winA.badge.update(0, 1_000);
    winB.badge.update(0, 1_000);

    // Window A advances 0 -> 1 at 2000, then 1 -> 2 at 3000.
    winA.badge.update(1, 2_000);
    winA.badge.update(2, 3_000);
    expect(winA.doc.title).toBe("(2) Relay · Jig");
    expect(winB.doc.title).toBe("(2) Relay · Jig");

    // Window B repaints from its unchanged view (0, 1000) and then processes a
    // delayed 0 -> 1 feed response from 2000: neither may overwrite 2.
    winB.badge.update(0, 1_000);
    winB.badge.update(1, 2_000);
    expect(winA.doc.title).toBe("(2) Relay · Jig");
    expect(winB.doc.title).toBe("(2) Relay · Jig");
    expect(winA.calls.at(-1)).toBe(2);
    expect(winB.calls.at(-1)).toBe(2);

    // A fresh window that receives a peer update before its own initial stale
    // snapshot finishes cannot clobber the peer either.
    const winC = hub.open("inst_1\0alice\0digest_1");
    winA.badge.update(3, 4_000);
    winC.badge.update(0, 1_000);
    expect(winA.doc.title).toBe("(3) Relay · Jig");
    expect(winC.doc.title).toBe("(3) Relay · Jig");

    // An older-bundle window broadcasting without asOfMs cannot overwrite a
    // Hub-timestamped count.
    const legacy = hub.open("inst_1\0alice\0digest_1");
    legacy.badge.update(0);
    expect(winA.doc.title).toBe("(3) Relay · Jig");
    expect(winB.doc.title).toBe("(3) Relay · Jig");

    // Once Window B advances at 4500 with count still 3, and Window A's
    // readiness expires at 5000 (0 ready), Window B clears and an unchanged
    // repaint on Window B does not restore 3.
    winB.badge.update(3, 4_500);
    winA.badge.update(0, 5_000);
    expect(winA.doc.title).toBe("Relay · Jig");
    expect(winB.doc.title).toBe("Relay · Jig");
    winB.badge.update(3, 4_500);
    expect(winA.doc.title).toBe("Relay · Jig");
    expect(winB.doc.title).toBe("Relay · Jig");
    expect(winA.calls.at(-1)).toBe("clear");
    expect(winB.calls.at(-1)).toBe("clear");

    winA.badge.dispose();
    winB.badge.dispose();
    winC.badge.dispose();
    legacy.badge.dispose();
  });

  test("ignores unsupported or rejecting Badging APIs without throwing", () => {
    const doc = { title: "Relay · Jig" };
    const badge = new ReadyBadge({
      doc,
      badgeHost: {
        setAppBadge: () => Promise.reject(new Error("unsupported")),
        clearAppBadge: () => Promise.reject(new Error("unsupported")),
      },
      createChannel: () => undefined,
    });
    badge.setScope("inst_1\0alice\0digest_1");
    badge.update(2);
    expect(doc.title).toBe("(2) Relay · Jig");
    badge.update(0);
    expect(doc.title).toBe("Relay · Jig");
    badge.dispose();
  });
});
