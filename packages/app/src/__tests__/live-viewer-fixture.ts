// Scope: a Relay viewer before a Hub that a test plays, and a wait for what the
// viewer then shows.
import { expect } from "bun:test";
import type { BrowserCalls } from "@jig/protocol/bindings/browser";
import { readRequest, writeReply } from "@jig/protocol/binding-runtime";
import type { LiveState, LiveViewer } from "../live-viewer.ts";
import { ViewerProtocol, type ViewerTransport } from "../protocol.ts";
import { browser } from "./binding.ts";
import { hello } from "./fixtures.ts";

export type Message = Extract<
  NonNullable<BrowserCalls[keyof BrowserCalls]["request"]>,
  {
    kind:
      | "viewer.hello"
      | "viewer.snapshot"
      | "viewer.changes"
      | "work.list"
      | "host.capacity";
  }
>;

export function fixture(
  handle: (
    message: Message,
    signal: AbortSignal,
  ) => Promise<Response> | Response,
  capabilities = hello.capabilities,
): ViewerProtocol {
  const transport: ViewerTransport = (wire, headers, signal) => {
    expect(headers.get("traceparent")).toMatch(
      /^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/,
    );
    const read = readRequest(browser, wire, {
      versions: [1],
      capabilities,
    });
    if (!read.ok) throw new Error(read.reason);
    return Promise.resolve(handle(read.message as Message, signal));
  };
  return new ViewerProtocol(browser, transport);
}

export function respond(
  request: Message,
  kind: string,
  payload: unknown,
  status = 200,
): Response {
  const reply = writeReply(browser, request.kind, {
    kind,
    payload,
    v: 1,
    id: "reply",
    replyTo: request.id,
  });
  if (!reply.ok) throw new Error(reply.reason);
  return new Response(reply.body, {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function pending(signal: AbortSignal): Promise<Response> {
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });
}

export function until(
  viewer: LiveViewer,
  condition: (state: LiveState) => boolean,
  deadlineMs = 3_000,
): Promise<LiveState> {
  const initial = viewer.state;
  if (condition(initial)) return Promise.resolve(initial);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stop();
      reject(new Error("Relay state did not arrive before the test deadline"));
    }, deadlineMs);
    const stop = viewer.subscribe((state) => {
      if (!condition(state)) return;
      clearTimeout(timer);
      stop();
      resolve(state);
    });
  });
}
