// Scope: what the tests of a person's answers do on a whole Hub: the calls of a
// signed-in page with everything it is told, a topic with questions, and the
// stored rows that no operation writes yet.
import { strict as assert } from "node:assert";
import {
  type AnswerReceipt,
  DECISION_ROUTES,
  type DecisionCall,
  type DecisionCard,
  type DecisionListed,
} from "../../packages/protocol/src/decision-calls.ts";
import {
  TASK_ROUTES,
  type TaskCall,
} from "../../packages/protocol/src/task-calls.ts";
import type { AskedQuestion } from "../../packages/protocol/src/topic-calls.ts";
import {
  TOPIC_PAGE_ROUTES,
  type TopicPageCall,
} from "../../packages/protocol/src/topic-page.ts";
import type { TestHub } from "./hub-enrollment-fixture.ts";
import {
  AGENT,
  asBob,
  asked,
  newTopic,
  questions,
  tokenOf,
  type TopicHub,
} from "./hub-topic-write-fixture.ts";
import {
  ALICE,
  browser,
  frame,
  principalOfAlice,
} from "./hub-viewer-requests.ts";

export { ALICE };

/** One call of a page, with everything that the page is told. */
export async function press<Payload = Readonly<Record<string, unknown>>>(
  hub: TestHub,
  headers: Record<string, string>,
  kind: DecisionCall | TaskCall | TopicPageCall,
  payload: object,
  listener: "feed" | "auth" = "feed",
) {
  const path = {
    ...DECISION_ROUTES,
    ...TASK_ROUTES,
    ...TOPIC_PAGE_ROUTES,
  }[kind].endpoints[0]?.path;
  const response = await fetch(`${hub.listeners[listener]?.origin}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(frame(kind, payload)),
  });
  const body = (await response.json()) as { payload: Payload };
  return { status: response.status, payload: body.payload };
}

let pressed = 0;
/** What the page sends for this card when a person presses an option. */
export const answerTo = (
  { askId, revision, digest, answerNo }: DecisionCard,
  option = "o1",
  changed: object = {},
) => {
  pressed += 1;
  return {
    askId,
    revision,
    digest,
    answerSeen: answerNo,
    option,
    idempotencyKey: `press-${pressed}`,
    ...changed,
  };
};
export const wordsTo = (
  { askId, revision, digest, answerNo }: DecisionCard,
  changed: object = {},
) => {
  pressed += 1;
  return {
    act: "words",
    text: "Neither of them. Draw it once more.",
    askId,
    revision,
    digest,
    answerSeen: answerNo,
    idempotencyKey: `press-${pressed}`,
    ...changed,
  };
};

export async function cardsOf(
  hub: TestHub,
  headers: Record<string, string>,
  askId?: string,
): Promise<DecisionListed> {
  const { status, payload } = await press<DecisionListed>(
    hub,
    headers,
    "decision.list",
    askId ? { askId } : {},
  );
  assert.equal(status, 200, JSON.stringify(payload));
  return payload;
}
export async function cardOf(
  hub: TestHub,
  headers: Record<string, string>,
  askId: string,
): Promise<DecisionCard> {
  const { settled } = await cardsOf(hub, headers, askId);
  const [card] = settled;
  assert(card, "no card");
  return card;
}
export const pressAnswer = (
  hub: TestHub,
  headers: Record<string, string>,
  payload: object,
  listener?: "feed" | "auth",
) => press<AnswerReceipt>(hub, headers, "decision.answer", payload, listener);

/** Alice's agent with a topic of hers and its questions, and her own page. */
export async function askedAlice(
  { hub }: TopicHub,
  list: readonly AskedQuestion[] = questions(2),
) {
  const agent = await tokenOf(hub, AGENT);
  const topic = await newTopic(hub, agent.headers);
  const lead = await asked(hub, agent.headers, topic, list);
  const cards = await Promise.all(
    lead.asked.map(({ askId }) => cardOf(hub, agent.page, askId)),
  );
  return { agent: agent.headers, page: agent.page, token: agent, lead, cards };
}

/** Bob's page, once he has a number of his own. */
export async function bobsPage({ hub }: TopicHub) {
  const agent = await tokenOf(hub, AGENT, asBob);
  await newTopic(hub, agent.headers);
  return agent.page;
}
/** Pages after a restart, which ends no session of the front. */
export const pageOf = (
  { hub }: TopicHub,
  who?: Record<string, string>,
): Promise<Record<string, string>> => browser(hub, who);

export async function numberOf({ hub }: TopicHub, principalId: string) {
  const found = await hub.hub.findTopicPerson(principalId);
  assert(found.ok && found.value, "no number");
  return found.value;
}
export { principalOfAlice };
export const principalOfBob = "front:bob:40example.com";

/** Lets Bob answer one question of a topic of Alice, as sharing will. */
export const askBobToo = async (
  opened: TopicHub,
  topicId: string,
  askId: string,
) => {
  const bob = await numberOf(opened, principalOfBob);
  await opened.change(
    `INSERT INTO topic_member (p,principal,topic_id,role) VALUES ('work','${bob}','${topicId}','asked')`,
  );
  await opened.change(
    `UPDATE ask SET assignee='${bob}' WHERE ask_id='${askId}'`,
  );
};
