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

  test("ignores stale local repaints and older peer sequence numbers after a newer peer update", () => {
    const hub = makeBadgeHub();
    const winA = hub.open("inst_1\0alice\0digest_1");
    const winB = hub.open("inst_1\0alice\0digest_1");

    // Both windows start at streamSeq 10 with 0 ready.
    winA.badge.update(0, 10);
    winB.badge.update(0, 10);

    // Window A advances to streamSeq 11 with 1 ready and broadcasts to Window B.
    winA.badge.update(1, 11);
    expect(winA.doc.title).toBe("(1) Relay · Jig");
    expect(winB.doc.title).toBe("(1) Relay · Jig");

    // Window B repaints from its unchanged stale view (streamSeq 10, ready 0)
    // before its own feed catches up: neither window may revert to 0.
    winB.badge.update(0, 10);
    expect(winA.doc.title).toBe("(1) Relay · Jig");
    expect(winB.doc.title).toBe("(1) Relay · Jig");
    expect(winA.calls.at(-1)).toBe(1);
    expect(winB.calls.at(-1)).toBe(1);

    // A third window with an older snapshot (streamSeq 10) also cannot clobber.
    const winC = hub.open("inst_1\0alice\0digest_1");
    winC.badge.update(0, 10);
    expect(winA.doc.title).toBe("(1) Relay · Jig");
    expect(winB.doc.title).toBe("(1) Relay · Jig");

    // Once Window B catches up to streamSeq 11 (ready 1), and Window A's
    // readiness expires at the same streamSeq 11 (ready 0), Window B clears and
    // an unchanged repaint of (1, 11) on Window B does not restore 1.
    winB.badge.update(1, 11);
    winA.badge.update(0, 11);
    expect(winA.doc.title).toBe("Relay · Jig");
    expect(winB.doc.title).toBe("Relay · Jig");
    winB.badge.update(1, 11);
    expect(winA.doc.title).toBe("Relay · Jig");
    expect(winB.doc.title).toBe("Relay · Jig");
    expect(winA.calls.at(-1)).toBe("clear");
    expect(winB.calls.at(-1)).toBe("clear");

    // A newer feed update (streamSeq 12, ready 2) updates every window again.
    winA.badge.update(2, 12);
    expect(winA.doc.title).toBe("(2) Relay · Jig");
    expect(winB.doc.title).toBe("(2) Relay · Jig");
    expect(winC.doc.title).toBe("(2) Relay · Jig");

    winA.badge.dispose();
    winB.badge.dispose();
    winC.badge.dispose();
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
