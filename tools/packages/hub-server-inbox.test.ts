import { expect, test } from "bun:test";
import { HubInbox } from "./hub-server-inbox.ts";

const running = () => new Promise<never>(() => undefined);
const cancelled = (id: string) => ({
  sentAtMs: Temporal.Now.instant().epochMilliseconds,
  message: { type: "cancelled", id, deadlineAtMs: 1 } as const,
});

test("takes the matching message, whether it came before or during the wait", async () => {
  const inbox = new HubInbox();
  inbox.deliver(cancelled("other"));
  inbox.deliver(cancelled("early"));
  const take = (id: string) =>
    inbox.receive("cancelled", running, (message) => message.id === id);
  expect((await take("early")).id).toBe("early");
  const waiting = take("awaited");
  inbox.deliver(cancelled("awaited"));
  expect((await waiting).id).toBe("awaited");
  expect((await take("other")).id).toBe("other");
});

test("a message that misses its wait still fails it, saying when it came and when the Hub sent it", async () => {
  const inbox = new HubInbox({ messageMs: 20, lateMs: 20_000 });
  const waiting = inbox.receive("cancelled", running);
  // fixed-delay: the message comes after its 20 ms wait
  setTimeout(() => inbox.deliver(cancelled("late")), 60);
  await expect(waiting).rejects.toThrow(
    /^timed out waiting 20 ms for installed Hub cancelled: it arrived late, \d+ ms after the wait began; the Hub sent it at \d+ ms$/,
  );
});

test("a message that never comes is reported as not arrived", async () => {
  const inbox = new HubInbox({ messageMs: 10, lateMs: 20 });
  inbox.deliver(cancelled("other"));
  await expect(
    inbox.receive("cancelled", running, (message) => message.id === "lost"),
  ).rejects.toThrow(
    /^timed out waiting 10 ms for installed Hub cancelled: it had not arrived \d+ ms after the wait began$/,
  );
});

test("a Hub that ends while a message is late reports its exit", async () => {
  const inbox = new HubInbox({ messageMs: 10, lateMs: 20_000 });
  const ended = (awaited: string) =>
    new Promise<never>((_, reject) =>
      // fixed-delay: the Hub exits after the 10 ms wait
      setTimeout(() => reject(new Error(`exited before ${awaited}`)), 40),
    );
  await expect(inbox.receive("cancelled", ended)).rejects.toThrow(
    "exited before cancelled",
  );
});
