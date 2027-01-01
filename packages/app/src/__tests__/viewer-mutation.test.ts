import { afterEach, expect, test } from "bun:test";
import type { BrowserCalls } from "@jig/protocol/bindings/browser";
import { readRequest, writeReply } from "@jig/protocol/binding-runtime";
import { TOPIC_OWN_PATH } from "@jig/protocol/topic-own";
import { LiveViewer } from "../live-viewer.ts";
import { ViewerError, ViewerProtocol, ViewerRefusal } from "../protocol.ts";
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
const recorded = {
  requestId: "req-1",
  requestRevision: 1,
  state: "recorded",
  recordedAtMs: NOW,
  grantRevision: scope.grantRevision,
  grantExpiresAtMs: scope.grantExpiresAtMs,
  serverTimeMs: NOW,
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
      // The route is no part of the contract that `browser` is made from.
      if (wire.path === TOPIC_OWN_PATH) {
        const { kind, id } = JSON.parse(wire.body ?? "{}") as Message;
        seen.push([kind, headers.get("x-jig-csrf")]);
        const payload = { topics: [], more: false };
        return Response.json({ kind, payload, v: 1, id: "reply", replyTo: id });
      }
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
      if (kind === "cut") return new Response("{", { status: 200 });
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
/** Whether a failure proves that the Hub recorded nothing. */
const refused = (work: Promise<unknown>) =>
  work.then(
    () => false,
    (error: unknown) => error instanceof ViewerRefusal,
  );

test("a change carries the session's CSRF token and a read does not", async () => {
  const { viewer, seen } = await live(() => ["request.recorded", recorded]);
  const reply = await viewer.change("work.hold", hold, signal);
  expect(reply.requestId).toBe("req-1");
  for (const [kind, csrf] of seen)
    expect([kind, csrf]).toEqual([
      kind,
      kind === "work.hold" ? csrfToken : null,
    ]);
});

test("the list of a person's own topics carries the CSRF token", async () => {
  const { viewer, seen } = await live(() => ["error", {}]);
  expect(await viewer.ownTopics(signal)).toEqual({ topics: [], more: false });
  expect(seen).toContainEqual(["topic.own", csrfToken]);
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
    { code: "outside-scope", reason: "refused" },
    403,
  ]);
  expect(await codeOf(viewer.change("work.hold", hold, signal))).toBe(
    "outside-scope",
  );
  expect(viewer.state.phase).toBe("live");
  expect(viewer.state.view).toBeDefined();
});

test("only the Hub's no, or never asking it, counts as a refusal", async () => {
  const no = { code: "outside-scope", reason: "refused" };
  const refusing = await live(() => ["error", no, 403]);
  const hub = refusing.viewer;
  expect(await refused(hub.change("work.hold", hold, signal))).toBe(true);
  hub.setActive(false);
  expect(await refused(hub.change("work.hold", hold, signal))).toBe(true);
  hub.dispose();

  const reader = await live(() => ["error", no], {
    csrfToken,
    capabilities: ["work.read"],
  });
  const unasked = reader.viewer.change("work.hold", hold, signal);
  expect(await refused(unasked)).toBe(true);
  expect(reader.seen.map(([kind]) => kind)).not.toContain("work.hold");
  reader.viewer.dispose();

  for (const code of [
    "internal-defect",
    "deadline-passed",
    "recovery-paused",
  ]) {
    const unsure = await live(() => ["error", { ...no, code }, 500]);
    const asked = unsure.viewer.change("work.hold", hold, signal);
    expect([code, await refused(asked)]).toEqual([code, false]);
    unsure.viewer.dispose();
  }

  const garbled = await live(() => [
    "request.recorded",
    { ...recorded, grantRevision: scope.grantRevision + 1 },
  ]);
  expect(await refused(garbled.viewer.change("work.hold", hold, signal))).toBe(
    false,
  );
  garbled.viewer.dispose();

  const cut = await live(() => ["cut", {}]);
  expect(await refused(cut.viewer.change("work.hold", hold, signal))).toBe(
    false,
  );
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
