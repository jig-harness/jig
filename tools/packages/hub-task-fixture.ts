// Scope: what the tests of tasks do on a whole Hub: Alice's agent hands her a
// task, and her own page reads it, says that it is done and writes about it.
import { strict as assert } from "node:assert";
import type {
  DoneReceipt,
  TaskCard,
  TasksListed,
} from "../../packages/protocol/src/task-calls.ts";
import type { AskedTask } from "../../packages/protocol/src/topic-calls.ts";
import { press } from "./hub-decision-fixture.ts";
import type { TestHub } from "./hub-enrollment-fixture.ts";
import {
  added,
  AGENT,
  newTopic,
  tokenOf,
  type TopicHub,
} from "./hub-topic-write-fixture.ts";

type Headers = Record<string, string>;

export async function tasksOf(
  hub: TestHub,
  headers: Headers,
  askId?: string,
): Promise<TasksListed> {
  const { status, payload } = await press<TasksListed>(
    hub,
    headers,
    "task.list",
    askId ? { askId } : {},
  );
  assert.equal(status, 200, JSON.stringify(payload));
  return payload;
}
export async function taskCard(
  hub: TestHub,
  headers: Headers,
  askId: string,
): Promise<TaskCard> {
  const { settled } = await tasksOf(hub, headers, askId);
  const [card] = settled;
  assert(card, "no card");
  return card;
}

let pressed = 0;
/** What the page sends when a person says that this card is done. */
export const doneOf = (
  { askId, revision, digest, doneNo }: TaskCard,
  changed: object = {},
) => {
  pressed += 1;
  return {
    askId,
    revision,
    digest,
    doneSeen: doneNo,
    idempotencyKey: `done-${pressed}`,
    ...changed,
  };
};
export const wordsOn = (card: TaskCard, text = "The vault is down.") =>
  doneOf(card, { text });

export const pressDone = (
  hub: TestHub,
  headers: Headers,
  payload: object,
  listener?: "feed" | "auth",
) => press<DoneReceipt>(hub, headers, "task.done", payload, listener);

/** Alice says on her page that the task is done as it stands now. */
export async function finish(hub: TestHub, page: Headers, askId: string) {
  const { status, payload } = await pressDone(
    hub,
    page,
    doneOf(await taskCard(hub, page, askId)),
  );
  assert.equal(status, 200, JSON.stringify(payload));
  return payload;
}

/** Alice's agent with a topic of hers and one task, and her own page. */
export async function handedAlice({ hub }: TopicHub, task?: AskedTask) {
  const agent = await tokenOf(hub, AGENT);
  const topic = await newTopic(hub, agent.headers);
  const lead = await added(hub, agent.headers, topic, task);
  const card = await taskCard(hub, agent.page, lead.askId);
  return { agent: agent.headers, page: agent.page, token: agent, lead, card };
}
