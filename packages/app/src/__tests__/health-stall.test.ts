import { expect, test } from "bun:test";
import type { HealthStallRequest } from "@jig/protocol/health-stall";
import { LiveViewer } from "../live-viewer.ts";
import { ViewerProtocol } from "../protocol.ts";
import { browser } from "./binding.ts";
import { until, useDocument } from "./dom.ts";
import { heartbeat, hello, scope, snapshot } from "./fixtures.ts";
import { setup } from "./health-case.ts";
import {
  type Message,
  pending,
  respond,
  until as untilViewer,
} from "./live-viewer-fixture.ts";

useDocument();

test("Health shows the worst pause to an operator and clears it when their grant narrows", async () => {
  using page = setup({
    fleetScope: "all",
    capabilities: ["work.read", "health.read", "work.operate"],
    healthStall: async () => ({
      ...scope,
      worst: { name: "round-offers", milliseconds: 712, rows: 87, bytes: 42 },
    }),
  });
  await until(() => page.text().includes("round-offers"));
  const card = page.fleet.root.querySelector<HTMLElement>(".health-stall");
  expect(card?.textContent).toContain("last hour");
  expect(card?.textContent).toContain("712 ms");
  expect(card?.textContent).toContain("87 rows");
  expect(card?.textContent).toContain("42 bytes");
  const { authority, scopeEpoch } = page.state();
  if (!authority) throw new Error("Missing test authority");
  page.change({
    authority: { ...authority, capabilities: ["work.read", "health.read"] },
    scopeEpoch: scopeEpoch + 1,
  });
  expect(card?.hidden).toBe(true);
  expect(card?.textContent).not.toContain("round-offers");
});

test("Health omits hub pauses for an older hub or a non-operator", async () => {
  using older = setup({
    fleetScope: "all",
    capabilities: ["work.read", "fleet.read", "fleet.admin"],
  });
  let requested = false;
  using reader = setup({
    fleetScope: "all",
    capabilities: ["work.read", "fleet.read"],
    healthStall: async () => {
      requested = true;
      return { ...scope, worst: null };
    },
  });
  await Promise.resolve();
  expect(older.text()).not.toContain("last hour");
  expect(reader.text()).not.toContain("last hour");
  expect(requested).toBe(false);
});

test("the pause read carries CSRF and observes a retry delay set by another read", async () => {
  const csrfToken = "viewer-csrf-token";
  const asked: (string | null)[] = [];
  const protocol = new ViewerProtocol(
    browser,
    async (wire, headers, signal) => {
      const message = JSON.parse(wire.body ?? "{}") as
        | Message
        | HealthStallRequest;
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", {
          ...hello,
          csrfToken,
          capabilities: [...hello.capabilities, "health.read"],
          fleetScope: "all",
        });
      if (message.kind === "viewer.snapshot") {
        if (message.payload.views.length > 1)
          return respond(message, "viewer.snapshot", snapshot);
        return respond(
          message,
          "error",
          {
            code: "rate-limited",
            reason: "Too many reads",
            retryMs: 60_000,
          },
          429,
        );
      }
      if (message.kind === "viewer.changes")
        return message.payload.waitMs
          ? pending(signal)
          : respond(message, "viewer.batch", heartbeat);
      if (message.kind !== "health.stall") throw new Error("Unexpected read");
      asked.push(headers.get("x-jig-csrf"));
      return Response.json({
        kind: "health.stall",
        v: 1,
        id: "reply",
        replyTo: message.id,
        payload: { ...scope, worst: null },
      });
    },
  );
  const viewer = new LiveViewer(protocol);
  const signal = new AbortController().signal;
  try {
    viewer.setActive(true);
    await untilViewer(viewer, (state) => state.phase === "live");
    await expect(viewer.healthStall(signal)).resolves.toMatchObject({
      worst: null,
    });
    await expect(viewer.refreshHealth(signal)).rejects.toMatchObject({
      code: "rate-limited",
    });
    await expect(viewer.healthStall(signal)).rejects.toMatchObject({
      code: "rate-limited",
    });
    expect(asked).toEqual([csrfToken]);
  } finally {
    viewer.dispose();
  }
});
