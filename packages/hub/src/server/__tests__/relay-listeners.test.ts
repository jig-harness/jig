// Scope: which listener serves the page in each authentication mode. A front's
// viewers and people with a session open the same page on two listeners.
import { expect, test } from "bun:test";
import type { IncomingMessage } from "node:http";
import type { DispatchContext } from "../dispatch.ts";
import { relayFrame } from "../relay.ts";

const relay = new Map([["/relay.html", new Uint8Array(Buffer.from("page"))]]);

async function serves(authMode: string, listener: "feed" | "auth") {
  const frame = await relayFrame(
    {
      authMode,
      accepting: () => true,
      dashboardOrigin: "https://hub.example.test",
      serviceWorker: true,
    } as unknown as DispatchContext,
    listener,
    {
      method: "GET",
      url: "/",
      rawHeaders: ["Host", "hub.example.test"],
      headers: { host: "hub.example.test" },
      socket: {},
    } as unknown as IncomingMessage,
    relay,
  );
  return frame?.status === 200;
}

test("the page is served where each mode's viewers come in", async () => {
  const served: Record<string, boolean[]> = {};
  for (const mode of ["front", "hub", "both"])
    served[mode] = [await serves(mode, "feed"), await serves(mode, "auth")];
  expect(served).toEqual({
    front: [true, false],
    hub: [false, true],
    both: [true, true],
  });
});
