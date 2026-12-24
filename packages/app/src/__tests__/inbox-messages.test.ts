import { expect, test } from "bun:test";
import type { InboxMessage } from "@jig/protocol/inbox-post";
import { InboxMessages, type MessageReader } from "../inbox-messages.ts";
import type { LiveState } from "../live-viewer.ts";
import { ViewerError } from "../protocol.ts";
import { until, useDocument } from "./dom.ts";

useDocument();

const NOW = Date.UTC(2026, 11, 23, 12);

const question: InboxMessage = {
  messageId: `msg_${"a".repeat(32)}`,
  repoId: "example/app",
  workId: "issue:example:1:7",
  kind: "question",
  text: "Ship the cache change before the freeze?",
  dueAtMs: Date.UTC(2026, 11, 23, 18),
  frees: "the cache rollout",
  device: "phone",
  answerWhere: "in the chat on the build machine",
  sender: "front:alice:40example.com",
  postedAtMs: NOW - 60_000,
  untrusted: true,
};

const message: InboxMessage = {
  ...question,
  messageId: `msg_${"b".repeat(32)}`,
  workId: null,
  kind: "message",
  text: "<b>The nightly build moved.</b>",
  dueAtMs: null,
  frees: null,
  device: null,
  answerWhere: null,
};

function reader(
  answer: () => Promise<{ messages: InboxMessage[]; more: number }>,
): MessageReader {
  const state = { scopeEpoch: 1, phase: "live", now: NOW } as LiveState;
  const status = ((kind: string) => {
    expect(kind).toBe("inbox.list");
    return answer().then((reply) => ({ serverTimeMs: NOW, ...reply }));
  }) as MessageReader["status"];
  return { state, capacityFrom: 0, status };
}

const facts = (item: Element) =>
  [...item.querySelectorAll(".inbox-fact")].map((node) => [
    node.querySelector("dt")?.textContent,
    node.querySelector("dd")?.textContent,
  ]);

test("the Inbox lists messages in the Hub's order with the due date, what an answer frees and the device, or that none was stated", async () => {
  const viewer = reader(() =>
    Promise.resolve({ messages: [question, message], more: 2 }),
  );
  const section = new InboxMessages(viewer);
  section.update(viewer.state);
  await until(() => !section.root.hidden);

  expect(section.root.querySelector("h2")?.textContent).toBe(
    "Messages and questions · 4",
  );
  const items = [...section.root.querySelectorAll("li.inbox-message")];
  expect(
    items.map((item) => item.querySelector(".inbox-message-text")?.textContent),
  ).toEqual([question.text, message.text]);
  expect(facts(items[0] as Element)).toEqual([
    ["Due", "Dec 23, 18:00 UTC"],
    ["Frees", "the cache rollout"],
    ["Answer on", "a phone is enough"],
    ["Answer", "in the chat on the build machine"],
  ]);
  expect(facts(items[1] as Element)).toEqual([
    ["Due", "not stated"],
    ["Frees", "not stated"],
    ["Answer on", "not stated"],
    ["Answer", "not stated"],
  ]);
  // The sender's words stay text.
  expect(items[1]?.querySelector("b")).toBeNull();
  expect(section.root.textContent).toContain("2 more are not shown here.");
  expect(section.root.textContent).toContain(
    "This page takes no answer to them.",
  );
  expect(section.root.querySelector("button, form, textarea")).toBeNull();
  section.dispose();
});

test("a Hub that does not serve messages leaves the Inbox without the section", async () => {
  let asked = false;
  const viewer = reader(() => {
    asked = true;
    return Promise.reject(new ViewerError("not-found"));
  });
  const section = new InboxMessages(viewer);
  section.update(viewer.state);
  await until(() => asked);
  await Promise.resolve();
  expect(section.root.hidden).toBe(true);
  expect(section.root.childElementCount).toBe(0);
  section.dispose();
});

test("another grant shows nothing of what the previous grant read, even when its first read fails", async () => {
  let reads = 0;
  const viewer = reader(() => {
    reads += 1;
    return reads === 1
      ? Promise.resolve({ messages: [question], more: 3 })
      : Promise.reject(new ViewerError("hub-busy"));
  });
  const section = new InboxMessages(viewer);
  section.update(viewer.state);
  await until(() => !section.root.hidden);
  expect(section.root.textContent).toContain("3 more are not shown here.");

  const next = { ...viewer.state, scopeEpoch: 2 } as LiveState;
  (viewer as { state: LiveState }).state = next;
  section.update(next);
  await until(() => reads === 2);
  await until(() => section.root.querySelector(".notice") !== null);
  expect(section.root.querySelector("h2")?.textContent).toBe(
    "Messages and questions · 0",
  );
  expect(section.root.textContent).not.toContain("more are not shown");
  section.dispose();
});
