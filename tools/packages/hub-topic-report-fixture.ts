// Scope: what the tests of reported answers share: a session that reports what
// its person said in the chat, and the pages that show it.
import { strict as assert } from "node:assert";
import {
  type DecisionCard,
  REPORTED_ANSWERS_HEADER,
} from "../../packages/protocol/src/decision-calls.ts";
import type {
  AskedQuestion,
  ReportLeft,
} from "../../packages/protocol/src/topic-calls.ts";
import { askedAlice, cardOf } from "./hub-decision-fixture.ts";
import type { TestHub } from "./hub-enrollment-fixture.ts";
import {
  asked,
  type Lead,
  reportOf,
  send,
  type TopicHub,
} from "./hub-topic-write-fixture.ts";

type Headers = Record<string, string>;
/** No word of it stands in any question, so a test finds it wherever it goes. */
export const SAID = "D1 right, but ask my neighbour Zebulon first.";
export const SAID_WORDS = /Zebulon|neighbour/;

/** A page that knows what a reported answer is. */
export const knowing = (page: Headers): Headers => ({
  ...page,
  [REPORTED_ANSWERS_HEADER]: "1",
});

export interface Reported {
  readonly revision: number;
  readonly reported: readonly { number: number; answerNo: number }[];
  readonly left: readonly { number: number; why: ReportLeft }[];
  readonly code?: string;
  readonly reason?: string;
}
export const report = (
  hub: TestHub,
  agent: Headers,
  lead: Lead,
  changed: object = {},
  key?: string,
) =>
  send<Reported>(
    hub,
    agent,
    "topic.write",
    reportOf(lead, { quote: SAID, ...changed }, key),
  );
/** The question of this number, answered with its second option. */
export const right = (number: number, changed: object = {}) => ({
  number,
  version: 1,
  option: "b",
  ...changed,
});

/** As many questions as one call asks. */
const BATCH = 5;
/** Alice's session with more questions than one call asks. */
export async function askedMany(
  opened: TopicHub,
  list: readonly AskedQuestion[],
) {
  const { hub } = opened;
  const found = await askedAlice(opened, list.slice(0, BATCH));
  const lead = await asked(hub, found.agent, found.lead, list.slice(BATCH));
  const more = await Promise.all(
    lead.asked.map(({ askId }) => cardOf(hub, found.page, askId)),
  );
  return { ...found, lead, cards: [...found.cards, ...more] };
}

/** Alice's session, whose report of her first question counts. */
export async function reportedAlice(
  opened: TopicHub,
  list?: readonly AskedQuestion[],
  changed: object = {},
) {
  const { hub } = opened;
  const found = await askedAlice(opened, list);
  const { status, payload } = await report(
    hub,
    found.agent,
    found.lead,
    changed,
  );
  assert.equal(status, 200, JSON.stringify(payload));
  const [first] = found.cards;
  assert(first);
  const page = knowing(found.page);
  return {
    ...found,
    page,
    lead: { ...found.lead, revision: payload.revision },
    receipt: payload,
    /** The card before the report, and as it is now. */
    before: first,
    card: (await cardOf(hub, page, first.askId)) satisfies DecisionCard,
  };
}
