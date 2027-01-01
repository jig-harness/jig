// Scope: what the tests of `jig topic wait` share: the wait itself against a
// whole Hub, the way to a Hub that can be cut or frozen, and what the Hub reads.
import { strict as assert } from "node:assert";
import { connect as dial, createServer, type Socket } from "node:net";
import { once } from "node:events";
import {
  waitForAnswers,
  type WaitOptions,
  type WaitOutcome,
} from "../../packages/harness/src/topic/wait.ts";
import { connectHub } from "../../packages/harness/src/hub/client.ts";
import type {
  TopicAnswers,
  TopicWaited,
} from "../../packages/protocol/src/topic-calls.ts";
import { answerTo, pressAnswer } from "./hub-decision-fixture.ts";
import type { TestHub } from "./hub-enrollment-fixture.ts";
import {
  type Lead,
  send,
  type TopicHub,
  waitOf,
} from "./hub-topic-write-fixture.ts";

export const QUIET = 180_000;
export const portOf = (hub: TestHub) =>
  Number(new URL(hub.listeners.feed.origin).port);

/** Counts what the Hub reads for waits, and lets a test act after a read. */
export function watchReads({ hub }: TopicHub) {
  const storage = hub.hub;
  const read = storage.readTopicWait;
  const seen: { reads: number; after?: (() => Promise<unknown>) | undefined } =
    { reads: 0 };
  Object.assign(storage, {
    async readTopicWait(...asked: Parameters<typeof read>) {
      const found = await read(...asked);
      seen.reads += 1;
      const { after } = seen;
      seen.after = undefined;
      await after?.();
      return found;
    },
  });
  return seen;
}

export async function until(met: () => boolean, ms = 10_000) {
  const end = performance.now() + ms;
  while (!met()) {
    assert(performance.now() < end, "it did not come to that in time");
    await Bun.sleep(5);
  }
}

export interface Shown {
  readonly end: string;
  readonly say: string;
  readonly topicId?: string;
  readonly revision: number;
  readonly entries: TopicAnswers["entries"];
  readonly more: boolean;
  readonly open: readonly number[];
}

/** The wait of one session, as the command runs it, with short requests. */
export function waiting(
  origin: string,
  headers: Readonly<Record<string, string>>,
  { topicId, term, leadKey }: Lead,
  options: WaitOptions & { readonly holdMs?: number } = {},
) {
  const { holdMs = 100, ...asked } = options;
  const cancel = new AbortController();
  let done = false;
  const began = performance.now();
  const ended = waitForAnswers({ topicId, term, leadKey }, asked, {
    connect(signal) {
      const token = headers.Authorization?.replace("Bearer ", "") ?? "";
      const connection = connectHub(
        { JIG_HUB_URL: origin, JIG_HUB_TOKEN: token },
        signal,
      );
      assert("client" in connection);
      return connection.client;
    },
    cancelled: cancel.signal,
    holdMs,
  }).finally(() => {
    done = true;
  });
  // A test that fails before it awaits this reports its own reason.
  ended.catch(() => undefined);
  return {
    cancel: () => cancel.abort(),
    isDone: () => done,
    async end() {
      const outcome = (await ended) as WaitOutcome | undefined;
      return {
        shown: outcome?.shown as Shown,
        through: outcome?.through,
        tookMs: performance.now() - began,
      };
    },
  };
}

/** One held call, as the Hub answers it. */
export const held = (
  hub: TestHub,
  headers: Record<string, string>,
  lead: Lead,
  changed: Parameters<typeof waitOf>[1] = {},
) => send<TopicWaited>(hub, headers, "topic.wait", waitOf(lead, changed));

/** Answers one question on the person's page. */
export async function answer(
  hub: TestHub,
  page: Record<string, string>,
  card: Parameters<typeof answerTo>[0],
  option = "o1",
) {
  const { status, payload } = await pressAnswer(
    hub,
    page,
    answerTo(card, option),
  );
  assert.equal(status, 200, JSON.stringify(payload));
}

/** The way to a Hub. Cut, nobody is there. Frozen, it takes a connection and
 * says nothing, as a Hub whose process stands still. */
export async function wayTo(portNow: () => number) {
  let state: "open" | "cut" | "frozen" = "open";
  const open = new Set<Socket>();
  const track = (socket: Socket) => {
    open.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => open.delete(socket));
    return socket;
  };
  const server = createServer((socket) => {
    track(socket);
    if (state === "cut") return void socket.destroy();
    if (state === "frozen") return;
    const onward = track(dial(portNow(), "127.0.0.1"));
    socket.on("data", (bytes) => state === "frozen" || onward.write(bytes));
    onward.on("data", (bytes) => state === "frozen" || socket.write(bytes));
    socket.on("close", () => onward.destroy());
    onward.on("close", () => state === "frozen" || socket.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const dropAll = () => {
    for (const socket of open) socket.destroy();
  };
  return {
    origin: `http://127.0.0.1:${address.port}`,
    turn(next: typeof state) {
      state = next;
      if (next !== "frozen") dropAll();
    },
    [Symbol.dispose]() {
      dropAll();
      server.close();
    },
  };
}
