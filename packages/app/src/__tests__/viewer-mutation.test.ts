import { afterEach, expect, test } from "bun:test";
import type { BrowserCalls } from "@jig/protocol/bindings/browser";
import { readRequest, writeReply } from "@jig/protocol/binding-runtime";
import { LiveViewer } from "../live-viewer.ts";
import { ViewerError, ViewerProtocol } from "../protocol.ts";
import { browser } from "./binding.ts";
import { heartbeat, hello, NOW, scope, snapshot } from "./fixtures.ts";
import { question } from "./personal-fixtures.ts";

type Message = { id: string; kind: string; payload: Record<string, unknown> };
const csrfToken = "c".repeat(32);
const capabilities = hello.capabilities;
const hold = {
  workId: "w5",
  expectedEvidenceRevision: 12,
  idempotencyKey: "intent-1",
  reason: "Waiting for the release",
};
let opened: LiveViewer | undefined;
afterEach(() => opened?.dispose());

/** A live viewer whose Hub answers `handle`'s payload, with each call's CSRF header. */
async function live(
  handle: (
    message: Message,
  ) => [kind: string, payload: unknown, status?: number],
  greeting: object = { csrfToken },
) {
  const seen: [kind: string, csrf: string | null][] = [];
  const protocol = new ViewerProtocol(
    browser,
    async (wire, headers, signal) => {
      const read = readRequest(browser, wire, { versions: [1], capabilities });
      if (!read.ok) throw new Error(read.reason);
      const message = read.message as Message;
      seen.push([message.kind, headers.get("x-jig-csrf")]);
      if (message.payload.waitMs)
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        });
      const feed: Record<string, [string, unknown]> = {
        "viewer.hello": ["viewer.hello", { ...hello, ...greeting }],
        "viewer.changes": ["viewer.batch", heartbeat],
      };
      const first =
        message.kind === "viewer.snapshot" && !message.payload.repoFilter;
      const [kind, payload, status = 200] =
        feed[message.kind] ??
        (first ? ["viewer.snapshot", snapshot] : handle(message));
      const reply = writeReply(browser, message.kind as keyof BrowserCalls, {
        kind,
        payload,
        v: 1,
        id: "reply",
        replyTo: message.id,
      });
      if (!reply.ok) throw new Error(reply.reason);
      return new Response(reply.body, { status });
    },
  );
  const viewer = new LiveViewer(protocol);
  opened = viewer;
  viewer.setActive(true);
  const deadline = performance.now() + 2_000;
  while (viewer.state.phase !== "live" && performance.now() < deadline)
    await Bun.sleep(1);
  expect(viewer.state.phase).toBe("live");
  return { viewer, seen };
}

const { signal } = new AbortController();
const codeOf = (work: Promise<unknown>) =>
  work.then(
    () => "accepted",
    (error: unknown) => (error instanceof ViewerError ? error.code : "other"),
  );

test("a change carries the session's CSRF token and a read does not", async () => {
  const { viewer, seen } = await live(() => [
    "request.recorded",
    {
      requestId: "req-1",
      requestRevision: 1,
      state: "recorded",
      recordedAtMs: NOW,
      grantRevision: scope.grantRevision,
      grantExpiresAtMs: scope.grantExpiresAtMs,
      serverTimeMs: NOW,
    },
  ]);
  const reply = await viewer.change("work.hold", hold, signal);
  expect(reply.requestId).toBe("req-1");
  for (const [kind, csrf] of seen)
    expect([kind, csrf]).toEqual([
      kind,
      kind === "work.hold" ? csrfToken : null,
    ]);
});

test("a session without a CSRF token sends no change", async () => {
  const { viewer, seen } = await live(() => ["error", {}], {});
  expect(await codeOf(viewer.change("work.hold", hold, signal))).toBe(
    "csrf-failed",
  );
  expect(seen.map(([kind]) => kind)).not.toContain("work.hold");
});

test("a refused change names its reason and keeps the session", async () => {
  const { viewer } = await live(() => [
    "error",
    { code: "outside-scope", message: "refused", retryable: false },
    403,
  ]);
  expect(await codeOf(viewer.change("work.hold", hold, signal))).toBe(
    "outside-scope",
  );
  expect(viewer.state.phase).toBe("live");
  expect(viewer.state.view).toBeDefined();
});

test("a fresh question read follows pages of its own repository", async () => {
  const pages: unknown[] = [];
  const { viewer } = await live(({ payload }) => {
    pages.push([payload.views, payload.repoFilter, payload.pageCursor]);
    const last = payload.pageCursor !== undefined;
    return [
      "viewer.snapshot",
      {
        ...snapshot,
        rows: [],
        inbox: last ? [question] : [],
        page: {
          ...snapshot.page,
          hasMore: !last,
          nextCursor: last ? null : "more",
        },
      },
    ];
  });
  const { inboxId, repoId } = question;
  expect(await viewer.inboxItem(inboxId, repoId, signal)).toEqual(question);
  expect(pages).toEqual([
    [["inbox"], repoId, undefined],
    [["inbox"], repoId, "more"],
  ]);
  expect(await viewer.inboxItem("absent", repoId, signal)).toBeUndefined();
});
